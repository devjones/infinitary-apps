/**
 * The quiet look under a real supervisor (docs/report-sort.md, "The quiet
 * look"), from the approved plan's build part and the try-quiet-look
 * check's three musts: a look keeps the check-back and the gate that times
 * it, it neither ends the idle episode nor starts the stall clock again,
 * and its one-line reply reaches neither the record nor the first mate. A
 * report in a look makes it an ordinary turn.
 */

import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { describe, expect, it } from "vitest";
import {
  endTurn,
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
} from "../../../tests/helpers/crewHarness";
import {
  failTurn,
  idleLadderHarness,
  minutes,
  settle,
  wakesThroughInbox,
} from "../../../tests/helpers/idleLadderHarness";
import { UsageStore } from "../storage/usageStore";

fakeCrewTimersEachTest();

const LOOK_WORDS = "Nothing new has arrived; this message only keeps your conversation ready.";
const WAITING_FOR = "the release run";

describe("the quiet look (docs/report-sort.md)", () => {
  const { clock, hostClock, clockedSetup } = idleLadderHarness();

  /** One Claude request: it begins now and reads or writes the cache as given. */
  function request(
    crewmate: FakeCrewmate,
    taskId: string,
    counts: { cacheRead: number; cacheWrite: number },
  ) {
    crewmate.emit({ type: "request_started", taskId });
    return () =>
      crewmate.emit({
        type: "turn_end",
        taskId,
        usage: { input: 6, output: 38, ...counts, cacheLifetime: "1h" },
      });
  }

  /** A Claude crewmate that reported a check-back 90 minutes out, its turn's request begun at `start`. */
  async function waiting() {
    const crewmate = fakeCrewmate({
      model: { provider: CLAUDE_PROVIDER_ID, id: "claude-opus-5-5" },
    });
    const h = wakesThroughInbox(clockedSetup(crewmate, { usageLedger: { at: hostClock } }));
    const { taskId } = await h.supervisor.intake.commission({
      title: "Release",
      intent: intentOf("Publish the release once its run passes"),
    });
    await settle();
    const start = clock.now;
    const ended = request(crewmate, taskId, { cacheRead: 0, cacheWrite: 41_200 });
    h.specs[0]?.onReport?.("The release run is still going.", undefined, {
      checkBack: { minutes: 90, waitingFor: WAITING_FOR },
    });
    ended();
    await endTurn(crewmate, taskId);
    const record = () => h.tasks.get(taskId);
    const kept = () => ({
      checkBack: record()?.delivery?.checkBack,
      gate: record()?.gate,
      idleSince: record()?.idleSince,
      recoveryRung: record()?.recoveryRung,
      recoveryAt: record()?.recoveryAt,
    });
    const looks = () => crewmate.promptCalls.filter((text) => text.includes(LOOK_WORDS));
    const tick = async (at: number) => {
      clock.now = start + at;
      h.supervisor.watch.reconcileIdle(clock.now);
      h.supervisor.watch.sendQuietLooks();
      await settle();
    };
    return { ...h, crewmate, taskId, start, record, kept, looks, tick };
  }

  it("goes once inside the window and leaves the check-back, its gate and the idle episode as they were", async () => {
    const h = await waiting();
    const before = h.kept();
    expect(before.checkBack?.waitingFor).toBe(WAITING_FOR);
    expect(before.gate?.kind).toBe("at-time");
    const reports = h.tasks.timeline(h.taskId).filter((event) => event.kind === "report").length;
    const sorts = h.sorts.length;
    const ops = h.ops.length;

    await h.tick(minutes(49));
    expect(h.looks()).toHaveLength(0);
    await h.tick(minutes(54));
    expect(h.looks()).toHaveLength(1);
    expect(h.looks()[0]).toContain(`You still wait for your check-back: "${WAITING_FOR}"`);
    expect(h.looks()[0]).toContain("in about 36 minutes");
    // The look's turn runs: a second tick in the same window sends nothing.
    await h.tick(minutes(55));
    expect(h.looks()).toHaveLength(1);

    const ended = request(h.crewmate, h.taskId, { cacheRead: 41_200, cacheWrite: 30 });
    ended();
    await endTurn(h.crewmate, h.taskId, "Waiting.");

    expect(h.kept()).toEqual(before);
    expect(h.tasks.timeline(h.taskId).filter((event) => event.kind === "report")).toHaveLength(
      reports,
    );
    expect(h.sorts).toHaveLength(sorts);
    expect(h.ops).toHaveLength(ops);
    expect(h.record()?.activity).toBe("idle");

    // Its ledger row names the look; the next look would come 50 minutes on,
    // past the check-back's own time, so none goes before the check-back wakes it.
    const [newest] = new UsageStore(h.db).cacheReadings(h.taskId, 5);
    expect(newest?.quietLook).not.toBeNull();
    expect(newest?.requestStartedAt).toBe(h.start + minutes(55));
    await h.tick(minutes(64));
    await h.tick(minutes(89) + 59_000);
    expect(h.looks()).toHaveLength(1);
    expect(h.crewmate.promptCalls).toHaveLength(2);
    expect(h.ops).toHaveLength(ops);

    clock.now = h.start + minutes(91);
    await h.supervisor.watch.sweepGates(clock.now);
    await settle();
    expect(h.crewmate.promptCalls).toHaveLength(3);
    expect(h.crewmate.promptCalls.at(-1)).toContain(WAITING_FOR);
  });

  it("becomes an ordinary turn when the crewmate reports in it", async () => {
    const h = await waiting();
    const sorts = h.sorts.length;
    await h.tick(minutes(54));
    expect(h.looks()).toHaveLength(1);
    const ended = request(h.crewmate, h.taskId, { cacheRead: 41_200, cacheWrite: 30 });
    h.specs[0]?.onReport?.("The release run failed; I am looking at its log.");
    ended();
    await endTurn(h.crewmate, h.taskId);

    expect(h.record()?.delivery?.checkBack).toBeUndefined();
    expect(h.record()?.gate ?? null).toBeNull();
    expect(h.sorts.length).toBeGreaterThan(sorts);
  });

  it("drops a look its provider failed, waking nobody and keeping the wait", async () => {
    const h = await waiting();
    const before = h.kept();
    const ops = h.ops.length;
    await h.tick(minutes(54));
    expect(h.looks()).toHaveLength(1);
    await failTurn(h.crewmate, h.taskId, "upstream 529");

    expect(h.inbox.allFor(h.taskId)).toEqual([]);
    expect(h.kept()).toEqual(before);
    expect(h.ops).toHaveLength(ops);
  });
});
