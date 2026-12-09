import { type ForgeCheckState, isRedCheckState } from "@shared/checkSnapshot";
import { type Said, said, saidLine } from "@shared/i18n/said";
import type { TaskRecord } from "../storage/taskRecords";
import { TaskService } from "../tasks/taskService";
import type { CrewCore } from "./crewCore";
import {
  coveringApproval,
  keptMergeRestsNow,
  restsOn,
  standingAuthorization,
} from "./mergeAuthorization";
import { renderWake, type WakeEnvelope, type WakeFacts } from "./wakes";

/**
 * An approved change's builder rests (INF-10951; docs/forge.md, "A requested
 * merge"): while every standing approval on the task waits at its current
 * version on something that moves without it (`keptMergeRestsNow`), its
 * conversation ends at the idle boundary, and while no conversation is open
 * the host's notices that ask nothing of it go to the task's timeline instead
 * of opening one. Every other row - work, a kind not listed here, and the
 * words of the captain or the first mate - opens the builder as before.
 */

/**
 * The kinds a resting builder is not woken for, each read further by
 * `quietWhileResting`. A kind this list does not name is delivered, so a new
 * wake never stalls an approved change in silence.
 */
export const QUIET_WHILE_RESTING: ReadonlySet<WakeFacts["kind"]> = new Set<WakeFacts["kind"]>([
  "merge-line",
  "checks-settled",
  "merge-continued",
  "batch-trial-not-started",
  "base-approval-ended",
  "dependency-closed",
  "run-watch",
  "job-exit",
  "job-bound",
  "batch-rebuild",
]);

/**
 * Whether a row with `facts` asks nothing of the builder of `record`, whose
 * kept merge rests: checks still running at a version an approval covers, a
 * refused merge still waiting on a resting wait, a passed run, a cancelled
 * rebuild, and the listed notices. A red or manual check, a timed-out watch
 * where no check started, or an unknown outcome is work.
 */
export function quietWhileResting(facts: WakeFacts | undefined, record: TaskRecord): boolean {
  if (!facts || !QUIET_WHILE_RESTING.has(facts.kind)) return false;
  switch (facts.kind) {
    case "checks-settled": {
      if (!coveringApproval(record, facts.head ?? record.delivery?.headSha)) return false;
      const checks = facts.checks ?? [];
      const clean = checks.every(
        (check) => check.manual !== true && !isRedCheckState(check.state as ForgeCheckState),
      );
      if (!clean) return false;
      if (facts.outcome === "timed-out") return facts.noneStarted !== true;
      return (
        (facts.outcome === "observed" || facts.outcome === "finished") &&
        checks.some((check) => check.state === "pending")
      );
    }
    case "merge-continued": {
      const wait = standingAuthorization(record.delivery)?.waiting?.on;
      return !facts.ok && facts.unknown !== true && wait !== undefined && restsOn(wait);
    }
    case "run-watch":
      return facts.outcome === "passed";
    case "batch-rebuild":
      return facts.cancelled === true;
    default:
      return true;
  }
}

/** Where the task's lane stands for the gate: its kept merge rests, and whether a conversation is open. */
export type LaneRest = { rests: boolean; open: boolean };

/**
 * The lane filter: a row is kept to the timeline only while the kept merge
 * rests with no conversation open and its kind asks nothing; otherwise it
 * goes as before. Once the version moves or the approval ends, `rests` is
 * false and everything goes.
 */
export function quietRow(
  row: Pick<WakeEnvelope, "facts">,
  record: TaskRecord,
  rest: LaneRest,
): boolean {
  return rest.rests && !rest.open && quietWhileResting(row.facts, record);
}

/** The timeline line when a resting builder's conversation ends. */
export function restingEndedLine(): { text: string; said: Said } {
  return saidLine(said("keptRestingEnded"));
}

/** The timeline line for a row kept from a resting builder: the first line of what it said. */
export function restingNotedLine(row: Pick<WakeEnvelope, "facts" | "text" | "ways">): {
  text: string;
  said: Said;
} {
  const first = renderWake(row).trim().split("\n")[0] ?? "";
  return saidLine(said("keptRestingNoted", { news: first }));
}

/**
 * Ends the builder's conversation (`CrewSessions.releaseConversation`) at an
 * idle boundary where every standing approval waits at the task's current
 * version on something that moves without it (`keptMergeRestsNow`), and says
 * so once on the task's timeline. The task stays open and idle with its
 * branch, working copy, saved conversation, approval, story and reviews; a
 * work wake or anyone's words open the conversation again
 * (`CrewFacts.keepRestingQuiet`). Nothing ends while a turn runs, a row is due
 * or in flight, a settle or hand-over holds the task, the lane is held, the
 * captain stopped it or it waits in the backlog: each of those has its own
 * way on. Answers whether the conversation ended.
 */
export async function restBuilder(core: CrewCore, taskId: string): Promise<boolean> {
  const runtime = core.tasks.get(taskId);
  if (!runtime?.session || runtime.turn.busy || runtime.turn.closing) return false;
  if (runtime.turn.stage === "stopped") return false;
  const record = core.options.tasks.get(taskId);
  if (!record?.sessionFile || record.kind !== "work" || TaskService.isClosed(record)) return false;
  if (record.pendingSettle || core.settling.locks.holder(taskId)) return false;
  if (core.facts.inBacklog(taskId) || core.facts.laneHeld(taskId)) return false;
  if (core.steer.handingOver(taskId) || core.moves.isMoving(taskId)) return false;
  if (core.options.inbox.inFlight(taskId).length > 0) return false;
  if (core.facts.deliverableRows(taskId, core.now()).length > 0) return false;
  if (!keptMergeRestsNow(record, core.options.tasks.graph)) return false;
  if (!(await core.sessions.releaseConversation(taskId))) return false;
  const line = restingEndedLine();
  core.options.tasks.note(taskId, line.text, {
    news: false,
    data: { said: line.said, restingEnded: true },
  });
  return true;
}
