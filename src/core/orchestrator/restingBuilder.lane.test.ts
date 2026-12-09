/**
 * A resting builder's lane through its real paths (INF-10951's approved
 * plan, part 1): once the captain's approved change waits in a line and its
 * builder's conversation ended, the host's notices that ask nothing of it -
 * a job's end, a closed dependency - each become one timeline line and open
 * no conversation; a failed check and the first mate's words open the saved
 * conversation again; and once the task's version moves past the approved
 * one every notice is delivered as before. The bounded check beside this
 * file (restingBuilder.test.ts) owns which kind is quiet in which state;
 * these cases own the wiring of each path that delivers a row. Each drives a
 * real CrewSupervisor over a real project folder (tests/helpers/crewHarnessGit.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { fakeCrewTimersEachTest, tick } from "../../../tests/helpers/crewHarness";
import { APPROVED, approved } from "../../../tests/helpers/crewHarnessGit";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { TaskService } from "../tasks/taskService";
import { SUPERVISOR_STEER } from "./crewRuntime";
import { Ticker } from "./ticker";
import type { WakeFacts } from "./wakes";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

const notes = (tasks: TaskService, taskId: string, key: "restingEnded" | "restingKept") =>
  tasks
    .timeline(taskId)
    .filter((event) => event.kind === "note" && event.data?.[key] !== undefined)
    .map((event) => event.data?.[key]);

const JOB_EXIT: WakeFacts = {
  kind: "job-exit",
  to: "crewmate",
  jobId: "j1",
  command: "pnpm vitest run src/meter.test.ts",
  exitCode: 0,
  durationMs: 4000,
};

const DEPENDENCY_CLOSED: WakeFacts = {
  kind: "dependency-closed",
  dependency: { key: "INF-2763", title: "Repair main", pullRequest: 1062 },
  closed: "done",
  wait: "blocks",
};

/** The approved change in the host's merge queue, its builder's conversation ended at the idle boundary. */
async function resting(on: "host-queue" | "checks" = "host-queue") {
  const harness = await approved();
  if (on === "host-queue") harness.forge.hostQueue = true;
  else harness.forge.states = ["pending"];
  harness.supervisor.cardActions.act(harness.card.id, "merge");
  await vi.waitFor(() =>
    expect(harness.authorization()).toMatchObject({
      status: "standing",
      waiting: { on, head: APPROVED },
    }),
  );
  const idleSince = harness.tasks.get(harness.taskId)?.idleSince ?? Date.now();
  harness.supervisor.watch.reconcileIdle(idleSince + 1);
  await vi.waitFor(() =>
    expect(notes(harness.tasks, harness.taskId, "restingEnded")).toHaveLength(1),
  );
  expect(harness.supervisor.sessions.conversationHeld(harness.taskId)).toBe(false);
  return { ...harness, prompts: harness.crewmate.promptCalls.length };
}

describe("a resting builder's lane (INF-10951)", () => {
  it("keeps a job's end and a closed dependency to the timeline, opening no conversation", async () => {
    const h = await resting();
    expect(h.supervisor.watch.deliverJobResult(h.taskId, { facts: JOB_EXIT })).toBe("kept");
    await expect(
      h.supervisor.steer.steerInternal(h.taskId, { facts: DEPENDENCY_CLOSED }, SUPERVISOR_STEER),
    ).resolves.toBe("recorded-held");
    await tick();
    expect(notes(h.tasks, h.taskId, "restingKept")).toEqual(["job-exit", "dependency-closed"]);
    expect(h.sessions.open).toHaveBeenCalledTimes(1);
    expect(h.crewmate.promptCalls).toHaveLength(h.prompts);
    expect(h.supervisor.sessions.conversationHeld(h.taskId)).toBe(false);
    // Both rows left the lane: nothing waits to open the builder later.
    expect(h.supervisor.facts.deliverableRows(h.taskId, Date.now())).toEqual([]);
    h.supervisor.disposeAll();
  });

  it("keeps a batch's notices its owner puts on the lane to the timeline when the lane is swept", async () => {
    const h = await resting();
    // What the batch owner enqueues (ownBatches.ts `trialNotStarted`, batchRebuilds' cancel),
    // which reaches the builder only through the lane's sweep.
    h.inbox.enqueue(h.taskId, {
      facts: {
        kind: "batch-trial-not-started",
        head: APPROVED,
        held: "batch000001",
        reason: "the batch's checks never started",
        change: "PR #31",
      },
    });
    h.inbox.enqueue(h.taskId, {
      facts: {
        kind: "batch-rebuild",
        cancelled: true,
        head: APPROVED,
        reason: "it clashed with the open batch",
        branch: "batch/main",
        on: "batch000002",
        members: [{ task: "INF-31", title: "Count presses" }],
        approval: "The captain's merge approval is kept.",
      },
    });
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await tick();
    expect(notes(h.tasks, h.taskId, "restingKept")).toEqual([
      "batch-trial-not-started",
      "batch-rebuild",
    ]);
    expect(h.sessions.open).toHaveBeenCalledTimes(1);
    expect(h.crewmate.promptCalls).toHaveLength(h.prompts);
    expect(h.inbox.allFor(h.taskId).filter((row) => row.deliveredAt === null)).toEqual([]);
    h.supervisor.disposeAll();
  });

  it("opens the saved conversation for a failed check at the approved version", async () => {
    const h = await resting();
    const failed: WakeFacts = {
      kind: "checks-settled",
      outcome: "failed",
      head: APPROVED,
      checks: [{ name: "linux-checks", state: "failure" }],
    };
    await h.supervisor.steer.steerInternal(h.taskId, { facts: failed }, SUPERVISOR_STEER);
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(h.prompts + 1));
    expect(h.sessions.open).toHaveBeenCalledTimes(2);
    expect(h.crewmate.promptCalls.at(-1)).toContain("linux-checks");
    expect(notes(h.tasks, h.taskId, "restingKept")).toEqual([]);
    h.supervisor.disposeAll();
  });

  it("opens the saved conversation for the first mate's words", async () => {
    const h = await resting();
    await h.supervisor.steer.steerCrewmate(h.taskId, "Add the meter's unit to the label.");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(h.prompts + 1));
    expect(h.sessions.open).toHaveBeenCalledTimes(2);
    expect(h.crewmate.promptCalls.at(-1)).toContain("Add the meter's unit to the label.");
    h.supervisor.disposeAll();
  });

  it("delivers a closed dependency as before once the task's version moved past the approved one", async () => {
    const h = await resting();
    const newer = "newer000004";
    seedDelivery(h.tasks, h.taskId, {
      unpushed: { pushed: APPROVED, head: newer, commits: [newer] },
    });
    await h.supervisor.steer.steerInternal(
      h.taskId,
      { facts: DEPENDENCY_CLOSED },
      SUPERVISOR_STEER,
    );
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(h.prompts + 1));
    expect(h.crewmate.promptCalls.at(-1)).toContain("INF-2763");
    expect(notes(h.tasks, h.taskId, "restingKept")).toEqual([]);
    h.supervisor.disposeAll();
  });

  // The captain's choice on this change's review ("App re-reads; first mate hears once if checks
  // run past two hours"): the check watch's end at its bound opens no conversation, the first
  // mate hears once for that version, and the kept merge reads the checks again on its own timer
  // and merges once they pass.
  it("reads long checks again on its own and tells the first mate once, opening no conversation", async () => {
    const h = await resting("checks");
    const ticker = new Ticker({
      now: () => Date.now(),
      timers: { repeat: () => 0, cancel: () => {} },
    });
    h.supervisor.watch.startWatchdog(ticker);
    const timedOut: WakeFacts = {
      kind: "checks-settled",
      outcome: "timed-out",
      change: "PR #7",
      head: APPROVED,
      checks: [{ name: "linux-checks", state: "pending" }],
      waitedMs: 2 * 60 * 60_000,
    };
    for (let told = 0; told < 2; told++)
      await h.supervisor.steer.steerInternal(
        h.taskId,
        { facts: timedOut, once: `checks-settled:${APPROVED}:${told}` },
        SUPERVISOR_STEER,
      );
    await tick();
    expect(notes(h.tasks, h.taskId, "restingKept")).toEqual(["checks-settled", "checks-settled"]);
    const long = h.opWakes.filter(
      (wake) => wake.wake.once === `kept-checks-long:${h.taskId}:${APPROVED}`,
    );
    // Every kept row asks under the one once-name, which the first mate's inbox hears once.
    expect(long.length).toBeGreaterThan(0);
    expect(new Set(long.map((wake) => wake.wake.once)).size).toBe(1);
    expect(long[0]?.line).toContain("linux-checks");
    expect(h.sessions.open).toHaveBeenCalledTimes(1);
    expect(h.crewmate.promptCalls).toHaveLength(h.prompts);
    // The checks pass: the kept merge's own timed read merges with no model turn.
    expect(h.authorization()?.retryAt).toBeGreaterThan(0);
    h.forge.states = ["success"];
    vi.setSystemTime((h.authorization()?.retryAt ?? 0) + 1);
    ticker.tick();
    await vi.waitFor(() => expect(h.forge.merges).toEqual([APPROVED]));
    expect(h.crewmate.promptCalls).toHaveLength(h.prompts);
    h.supervisor.disposeAll();
  });
});
