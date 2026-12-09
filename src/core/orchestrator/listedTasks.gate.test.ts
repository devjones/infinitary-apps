/**
 * A Secrets use card several tasks share has no task of its own, yet each
 * task it lists waits on the captain while it is up (the shared Secrets
 * card's plan: "each row naming its task"). Drives a real CrewSupervisor
 * through the crew harness and reads the record.
 */

import { describe, expect, it, vi } from "vitest";
import { endTurn, fakeCrewTimersEachTest, intentOf } from "../../../tests/helpers/crewHarness";
import {
  idleLadderHarness,
  idleWakes,
  minutes,
  settle,
} from "../../../tests/helpers/idleLadderHarness";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

describe("a host card that lists several tasks", () => {
  const { clock, stopped } = idleLadderHarness();

  it("holds every task it lists for the captain, files no row of its own, and frees them when it goes", async () => {
    const harness = await stopped();
    const { supervisor, crewmate, ops, taskId, tasks, idleSince } = harness;
    const other = (
      await supervisor.intake.commission({ title: "Deploy", intent: intentOf("Start") })
    ).taskId;
    await settle();
    await endTurn(crewmate, other, "Done with step one.");
    const card = "card-secrets-use-shared";
    supervisor.cards.listedTasks.setReader((id) => (id === card ? [taskId, other] : []));
    supervisor.cards.hostCards.raiseHostCard({
      id: card,
      title: "2 secret uses wait for your yes",
      body: "<p>Two runs wait.</p>",
      meta: "secrets",
      actions: [{ id: "deny", label: "Not now", default: true }],
    });
    await settle();
    for (const task of [taskId, other])
      expect(tasks.get(task)?.gate).toMatchObject({ kind: "captain", ref: card });
    expect(tasks.capture.openCardTaskFor(card)).toBeUndefined();

    const prompts = crewmate.promptCalls.length;
    for (const rung of [10, 20, 50]) {
      clock.now = idleSince + minutes(rung);
      supervisor.watch.reconcileIdle(clock.now);
      await supervisor.watch.sweepGates(clock.now);
      await settle();
    }
    expect(crewmate.promptCalls).toHaveLength(prompts);
    expect(idleWakes(ops)).toEqual([]);

    supervisor.cards.hostCards.withdrawHostCard(card, "no longer waiting");
    await settle();
    for (const task of [taskId, other]) expect(tasks.get(task)?.gate).toBeNull();
  });
});
