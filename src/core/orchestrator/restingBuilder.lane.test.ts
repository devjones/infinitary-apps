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
async function resting() {
  const harness = await approved();
  harness.forge.hostQueue = true;
  harness.supervisor.cardActions.act(harness.card.id, "merge");
  await vi.waitFor(() =>
    expect(harness.authorization()).toMatchObject({
      status: "standing",
      waiting: { on: "host-queue", head: APPROVED },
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
});
