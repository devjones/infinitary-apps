import type { ServedWakeOrigin } from "@shared/servedFrame";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase as openInMemoryDatabase } from "../../../tests/helpers/database";
import { fakeClockEachTest, setup, tick } from "../../../tests/helpers/firstmateHarness";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { ScheduleStore } from "../storage/scheduleStore";
import { Scheduler } from "./scheduler";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeClockEachTest();

/*
 * The captain's ask (INF-11307, finding 3 of the Dec 9 session audit): a
 * message that is not the captain's is never treated as theirs, and the
 * captain's own words never lose their authority for sharing a turn.
 *
 * Rule: a first mate action takes the captain's authority exactly when it
 * names a captain message the turn holds; one that names none beside
 * another source is refused, whatever else shares the turn.
 *
 * Bounded check over every case: how the captain's words joined the turn
 * (idle, steered, parked) x the wake beside them (an automation run, a
 * crewmate report, a notice) x how the action names its source (omitted,
 * empty, the captain's message) x, for a steer, whether the session marked
 * it read before the action (read) or only accepted it (accepted, as
 * Antigravity reads a steer at the turn's end). Each case runs two consent
 * checks on the real agent: schedule_prompt (enabled or draft) and
 * update_task cost_limit (set only on the captain's words).
 */

type Start = "idle" | "steered" | "parked";
type Wake = Extract<ServedWakeOrigin, "scheduled" | "crewmate-report" | "agent">;
type Naming = "omitted" | "empty" | "captain";
type ReadOrder = "read" | "accepted";

const STARTS: Start[] = ["idle", "steered", "parked"];
const WAKES: Wake[] = ["scheduled", "crewmate-report", "agent"];
const NAMINGS: Naming[] = ["omitted", "empty", "captain"];
const WORDS = "watch the stable tag every day";

/** What the rule says each case does: worked out from the naming alone. */
const EXPECTED: Record<Naming, { schedule: string; costLimit: string }> = {
  captain: { schedule: "enabled", costLimit: "set" },
  empty: { schedule: "draft", costLimit: "not the captain's" },
  omitted: { schedule: "refused", costLimit: "refused" },
};

function fixture() {
  const store = new ScheduleStore(openInMemoryDatabase());
  const scheduler = new Scheduler({ store, notify: () => {}, broadcastEvent: () => {} });
  const f = setup({ scheduler, seedTasks: [{ id: "t1", title: "Ship the tag", status: "idle" }] });
  const tool = (name: string) => {
    const found = f.specs.at(-1)?.tools.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing ${name}`);
    return found;
  };
  return { ...f, store, tool };
}

async function outcome(run: () => Promise<{ text: string }>): Promise<string> {
  try {
    return (await run()).text;
  } catch (caught) {
    return `refused: ${(caught as Error).message}`;
  }
}

const cases: [Start, Wake, Naming, ReadOrder][] = [];
for (const start of STARTS)
  for (const wake of WAKES)
    for (const naming of NAMINGS)
      for (const read of start === "steered"
        ? (["read", "accepted"] as const)
        : (["read"] as const))
        cases.push([start, wake, naming, read]);

describe("a first mate action takes the captain's authority only from the message it names", () => {
  it("covers every start, wake, naming and read order", () => {
    expect(cases).toHaveLength(36);
  });

  it.each(cases)("%s / %s / %s / %s", async (start, wake, naming, read) => {
    const f = fixture();
    const inbox = new InboxStore(f.db);
    const ref = wake === "crewmate-report" ? "t1" : undefined;
    const body = `[fm-op] a ${wake} wake about stale branches`;
    inbox.enqueueWake(FIRSTMATE_RECIPIENT, body, wake, ref);
    if (start === "idle") {
      await f.agent.converse(WORDS);
      await tick();
    } else {
      f.agent.pokeInbox();
      await vi.advanceTimersByTimeAsync(3_100);
      await tick();
      f.session.holdSteers();
      await f.agent.converse(WORDS);
      await tick();
      if (start === "steered") {
        if (read === "read") f.session.readSteers();
        await tick();
      } else {
        // The steer goes unread and the turn ends: the words are parked and
        // drain beside the next wake.
        inbox.enqueueWake(FIRSTMATE_RECIPIENT, `${body} (second)`, wake, ref);
        f.session.emitTurnEnd("Done.");
        f.session.resolveNextPrompt();
        await tick();
        await vi.advanceTimersByTimeAsync(3_100);
        await tick();
        expect(f.session.prompts.at(-1)).toContain(WORDS);
      }
    }
    const ask = f.tasks.capture.listAsks().find((entry) => entry.text === WORDS);
    expect(ask).toBeDefined();
    const named =
      naming === "omitted" ? {} : naming === "empty" ? { ask_id: "" } : { ask_id: ask?.id };
    const scheduled = await outcome(() =>
      f.tool("schedule_prompt").run({
        prompt: "check for a stable tag",
        every_minutes: 1440,
        ...named,
      }),
    );
    const saved = f.store.list().at(-1);
    const schedule = scheduled.startsWith("refused") ? "refused" : (saved?.state ?? "none");
    const limited = await outcome(() =>
      f.tool("update_task").run({ task: "t1", cost_limit: "none", ...named }),
    );
    const costLimit = limited.startsWith("refused")
      ? "refused"
      : limited.includes("has no cost limit")
        ? "set"
        : limited.includes("only on the captain's words")
          ? "not the captain's"
          : limited;
    expect({ schedule, costLimit }).toEqual(EXPECTED[naming]);
    if (naming === "omitted") {
      // The refusal lists what the turn holds, so the retry can name one.
      expect(scheduled).toContain(ask?.id ?? "");
      expect(f.store.list()).toHaveLength(0);
    }
  });
});
