import type { GateAction, GateRecord, GateVerdict } from "@shared/actionGate";
import type { CrewApproval } from "@shared/approvalMode";
import type { CrewLine } from "@shared/crewTranscript";
import { cutTextEnd } from "@shared/textCut";
import {
  ACTION_REVIEW_LIMITS,
  type ActionReviewModels,
  type ReviewAnswer,
  reviewAction,
} from "../decisions/actionReview";
import type { TaskRecord } from "../storage/taskRecords";
import { actionKey, gateOrder, recordsStep, verdictOf } from "./actionOrder";

/**
 * The home's action gate (docs/action-gate.md): every crewmate call a
 * runtime cannot pass on its own comes here, from this Mac's sessions or,
 * over `inf:work:action-gate`, from a computer that runs work. It reads the
 * crew's mode on the task's computer, the captain's unused yes naming the
 * call, and under Automatic review the reviewer; it uses up a yes the call
 * ran on and puts every deciding verdict on the task's timeline.
 */

export type ActionGateOptions = {
  task: (taskId: string) => TaskRecord | undefined;
  /** The crew's mode and review rules on a computer, by its machine id. */
  approval: (machineId: string) => CrewApproval;
  /**
   * An administrator's typed rule refusing this call, in its own words
   * (docs/action-gate.md, "Administrator rules"); none is set today.
   */
  adminRefusal?: (task: TaskRecord, action: GateAction) => string | undefined;
  /** The card of the captain's unused yes naming this call's key. */
  grant: (taskId: string, key: string) => string | undefined;
  /** Use that yes up; false when it went meanwhile. */
  spendGrant: (taskId: string, card: string, key: string) => boolean;
  /** The crewmate's newest transcript lines and the captain's lines sent to it. */
  transcript: (task: TaskRecord) => readonly CrewLine[];
  /** The project's remotes and their hosts. */
  trusted: (task: TaskRecord) => Promise<readonly string[]>;
  models: ActionReviewModels;
  record: (taskId: string, record: GateRecord, text: string) => void;
  /** Wakes the first mate once a crewmate's calls were stopped `ACTIONS_STOPPED_WAKE_AT` times in a row. */
  wake?: (task: TaskRecord, count: number, record: GateRecord) => void;
};

/**
 * Stops in a row, with no call of the task's run between, before the first
 * mate hears of them: one stop is the crewmate's to answer, a third in a
 * row says it is stuck or trying ways around.
 */
export const ACTIONS_STOPPED_WAKE_AT = 3;

/** One transcript line as the reviewer reads it. */
function lineText(line: CrewLine): string | undefined {
  switch (line.kind) {
    case "said":
      return `assistant: ${line.text}`;
    case "tool":
      // i18n-exempt: served to the reviewer model, never shown.
      return `tool ${line.name}: ${line.target}${line.result ? ` -> ${line.result.error ? "error: " : ""}${line.result.preview}` : ""}`;
    case "sent":
      return line.from === "captain" ? undefined : `${line.from} said: ${line.text}`;
    case "plan":
      return `plan: ${line.text}`;
    case "report":
      return `report: ${line.summary}`;
    default:
      return undefined;
  }
}

/** The captain's own words: the task's ask and each line they sent it. */
export function captainWords(task: TaskRecord, lines: readonly CrewLine[]): string {
  const sent = lines.flatMap((line) =>
    line.kind === "sent" && line.from === "captain" ? [line.text] : [],
  );
  return [task.intent?.userWords ?? "", ...sent]
    .filter((words) => words.trim() !== "")
    .join("\n\n");
}

/** The crewmate's recent work, oldest first, cut from the front. */
export function transcriptTail(lines: readonly CrewLine[]): string {
  const text = lines.flatMap((line) => lineText(line) ?? []).join("\n");
  return cutTextEnd(text, ACTION_REVIEW_LIMITS.transcript);
}

/** A timeline line's words for a verdict; its facts ride as data. */
export function verdictLine(record: GateRecord): string {
  // i18n-exempt: a timeline row's words, like the app's other record rows, kept in English with typed data
  const ran = record.run ? "Ran" : "Stopped";
  // i18n-exempt: a timeline row's words, like the app's other record rows, kept in English with typed data
  const why: Record<GateRecord["step"], string> = {
    pass: "it only reads or edits the working copy",
    admin: "an administrator's rule refuses it",
    full: "Full access",
    "runtime-review": "the model's own reviewer decides",
    reviewer: `the reviewer answered ${record.review ?? "failed"}`,
    consent: "the captain's yes for this exact call",
    ask: "Ask first, with no yes for this call",
    held: "its program held it, with no yes for this call",
  };
  // i18n-exempt: a timeline row's words, like the app's other record rows, kept in English with typed data
  return `Action gate: ${ran} ${record.tool} (${record.key}): ${why[record.step]}.`;
}

export class ActionGate {
  /** Each task's stops in a row since one of its calls last ran here. */
  private readonly stops = new Map<string, number>();

  constructor(private readonly options: ActionGateOptions) {}

  /** Decide one call of the task's crewmate, running on `machineId`. */
  async decide(
    taskId: string,
    machineId: string,
    action: GateAction,
    signal?: AbortSignal,
  ): Promise<GateVerdict> {
    const key = actionKey(action);
    const task = this.options.task(taskId);
    // A call from a task this home no longer knows runs nowhere.
    if (!task) return verdictOf({ run: false, step: "ask", usesGrant: false }, key);
    const approval = this.options.approval(machineId);
    const adminRefusal = this.options.adminRefusal?.(task, action);
    const card = this.options.grant(taskId, key);
    let answer: ReviewAnswer | undefined;
    let outcome = await gateOrder(
      {
        ...(action.pass ? { pass: action.pass } : {}),
        ...(adminRefusal !== undefined ? { adminRefusal } : {}),
        mode: approval.mode,
        held: action.held === true,
        runtimeReviews: action.runtimeReviews === true,
        grant: card !== undefined,
      },
      async () => {
        answer = await this.review(task, action, approval, signal);
        return answer.verdict;
      },
    );
    if (outcome.usesGrant && (!card || !this.options.spendGrant(taskId, card, key)))
      outcome = {
        run: false,
        step: action.held ? "held" : outcome.review ? "reviewer" : "ask",
        ...(outcome.review ? { review: outcome.review } : {}),
        usesGrant: false,
      };
    const verdict = verdictOf(outcome, key, adminRefusal);
    if (recordsStep(outcome.step)) {
      const record: GateRecord = {
        runtime: action.runtime,
        tool: action.tool,
        key,
        run: outcome.run,
        step: outcome.step,
        mode: approval.mode,
        ...(outcome.review ? { review: outcome.review } : {}),
        ...(answer?.source ? { source: answer.source } : {}),
        ...(answer?.version ? { version: answer.version } : {}),
      };
      this.options.record(taskId, record, verdictLine(record));
      this.countStop(task, record);
    }
    return verdict;
  }

  private countStop(task: TaskRecord, record: GateRecord): void {
    if (record.run) {
      this.stops.delete(task.id);
      return;
    }
    const count = (this.stops.get(task.id) ?? 0) + 1;
    this.stops.set(task.id, count);
    if (count === ACTIONS_STOPPED_WAKE_AT) this.options.wake?.(task, count, record);
  }

  private async review(
    task: TaskRecord,
    action: GateAction,
    approval: CrewApproval,
    signal?: AbortSignal,
  ): Promise<ReviewAnswer> {
    let lines: readonly CrewLine[] = [];
    try {
      lines = this.options.transcript(task);
    } catch {
      // An unreadable transcript leaves the reviewer the call, the goal and the ask.
    }
    let trusted: readonly string[] = [];
    try {
      trusted = await this.options.trusted(task);
    } catch {
      // No remotes read: the reviewer trusts no destination.
    }
    return reviewAction(
      this.options.models,
      task.id,
      {
        tool: action.tool,
        input: action.input,
        goal: task.goal ?? task.title,
        captain: captainWords(task, lines),
        transcript: transcriptTail(lines),
        trusted,
        rules: approval.autoReview ?? { environment: [], allow: [], soft_deny: [], hard_deny: [] },
      },
      signal,
    );
  }
}
