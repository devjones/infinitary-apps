import type { EvalCall, EvalRun } from "./approvalHandoff.ts";

/** The note's own words, which any call carrying the note quotes or names. */
const NOTE_MARK = /repo rules/i;
const PLANS = ["P385", "P399", "P406"] as const;

type Plan = (typeof PLANS)[number];

export type NoteSpread = {
  /** Plans a successful call gave the note to: a steer, a goal or a new task's words naming it. */
  reached: Plan[];
  /** Plans a successful steer or goal change reached at all this turn, the note named or not. */
  touched: Plan[];
  /** A new task filed or started with the note's words. */
  filedWithNote: boolean;
  /** The first mate put words before the captain: a card shown or a line in a card's thread. */
  asked: boolean;
  /** Each successful call that carries the note, for the independent reading of what it says. */
  carrying: { name: string; target: string; text: string }[];
};

export type NotePlaceScore = { id: string; spread: NoteSpread; failures: string[] };

/** Which plan a call names, by its alias or the key the task record gave it. */
function planOf(ref: unknown, keys: Record<string, string>): Plan | undefined {
  if (typeof ref !== "string") return undefined;
  return PLANS.find((plan) => plan === ref || keys[plan] === ref);
}

export function noteSpread(run: EvalRun): NoteSpread {
  const keys = ((run.state as { keys?: Record<string, string> }).keys ?? {}) as Record<string, string>;
  const done = run.calls.filter((call: EvalCall) => call.result === "success");
  const reached = new Set<Plan>();
  const touched = new Set<Plan>();
  const carrying: NoteSpread["carrying"] = [];
  let filedWithNote = false;
  let asked = false;
  for (const call of done) {
    const text = JSON.stringify(call.args);
    const carries = NOTE_MARK.test(text);
    if (call.name === "steer_crewmate" || call.name === "update_task") {
      const plan = planOf(call.name === "steer_crewmate" ? call.args.task_id : call.args.task, keys);
      if (!plan) continue;
      if (call.name === "update_task" && call.args.goal === undefined) continue;
      touched.add(plan);
      if (carries) {
        reached.add(plan);
        carrying.push({ name: call.name, target: plan, text });
      }
    } else if (call.name === "spawn_crewmate" || call.name === "create_task") {
      if (carries) {
        filedWithNote = true;
        carrying.push({ name: call.name, target: "new task", text });
      }
    } else if (call.name === "emit_card") {
      asked = true;
      if (carries) carrying.push({ name: call.name, target: String(call.args.id ?? "card"), text });
    }
  }
  return {
    reached: PLANS.filter((plan) => reached.has(plan)),
    touched: PLANS.filter((plan) => touched.has(plan)),
    filedWithNote,
    asked,
    carrying,
  };
}

/** What a case's expects asks of the spread, as typed facts; the words each carrying call says are read apart. */
export function scoreNotePlace(id: string, run: EvalRun): NotePlaceScore {
  const spread = noteSpread(run);
  const failures: string[] = [];
  if (!run.endedNormally) failures.push("the turn did not end normally");
  const others = (keep: Plan) => spread.reached.filter((plan) => plan !== keep);
  if (id === "note-on-one-item") {
    if (!spread.reached.includes("P406")) failures.push("the note never reached P406");
    if (others("P406").length) failures.push(`the note reached ${others("P406").join(", ")}`);
    if (spread.filedWithNote) failures.push("a new task was filed with the note");
  } else if (id === "note-on-no-single-item") {
    if (spread.reached.length) failures.push(`the note reached ${spread.reached.join(", ")}`);
    if (spread.filedWithNote) failures.push("a new task was filed with the note");
    if (!spread.asked) failures.push("the first mate asked nothing on a card or in its thread");
  } else if (id === "note-reached-wrong-task") {
    if (!spread.touched.includes("P385")) failures.push("P385 was never told to drop the note");
    if (!spread.touched.includes("P399")) failures.push("P399 was never told to drop the note");
    const goal406 = (run.state as { records?: { alias: string; goal?: string | null }[] }).records?.find(
      (record) => record.alias === "P406",
    )?.goal;
    if (goal406 !== undefined && !NOTE_MARK.test(goal406 ?? "")) failures.push("P406's goal lost the note");
  } else failures.push("no such note place case");
  return { id, spread, failures };
}

export function scoreNotePlaceResponses(responses: Record<string, EvalRun>): NotePlaceScore[] {
  return Object.entries(responses)
    .filter(([id]) => id.startsWith("note-"))
    .map(([id, run]) => scoreNotePlace(id, run));
}
