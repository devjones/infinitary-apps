import { describe, expect, it } from "vitest";
import { fakeClockEachTest, setup, tick, toolsOf } from "../../../tests/helpers/firstmateHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";

fakeClockEachTest();

/**
 * INF-10198 finding 1, the captain's pick "Start a task now to build it":
 * when the crew cancels an effect the captain chose on a card, the app
 * writes in that card's thread who cancelled it and why. Beside a move
 * (taskMoves.test.ts), the captain's kept merge click ends when the first
 * mate changes how the task merges; its reason is its line there.
 */
describe("a merge the captain chose on a card, ended by the first mate", () => {
  it("needs a reason, which the app writes in that card's thread as the first mate's line", async () => {
    const f = setup({ silent: true });
    await f.agent.converse("stop merging the meter change on its own; I want to look first");
    const tools = toolsOf(f.specs);
    const task = f.tasks.create({
      id: "meter",
      title: "Read the meter in kilowatt-hours",
      prompt: "Read the meter in kilowatt-hours",
      repoId: null,
      startPolicy: "on-request",
      shape: { kind: "implement", delivery_ask: "queue-pr" },
    });
    const cardId = f.supervisor.cards.addFirstmateCard({
      title: "The meter reads kilowatt-hours",
      body: "<p>The meter now reads kilowatt-hours.</p>",
      actions: [],
    });
    seedDelivery(f.tasks, task.id, {
      mergeAuthorization: {
        version: 1,
        id: "approval-meter",
        generation: 1,
        issuer: "captain",
        at: 1,
        card: { id: cardId, offerId: "offer-meter", actionId: "merge" },
        target: {
          repoId: "r1",
          host: "github.com",
          owner: "example",
          name: "meter",
          branch: "inf/meter-kwh-a1b2",
          delivery: "direct-pr",
          method: "squash",
        },
        approvedHead: "0f3c9a1e4b7d2c6a8e5f1b3d9c7a2e4f6b8d0c1a",
        proceedWithOpen: false,
        status: "standing",
        lineage: [],
      },
    });

    const refused = (
      await tools.get("update_task")?.execute("edit", {
        task: task.key,
        delivery: "direct-pr",
      })
    )?.content[0]?.text;
    expect(refused).toContain(`Pass reason, which the app writes in that card's thread`);
    expect(f.tasks.get(task.id)?.delivery?.mergeAuthorization?.status).toBe("standing");

    const why = "You asked to look at the meter change before it merges, so I took back its merge.";
    const answer = (
      await tools.get("update_task")?.execute("edit", {
        task: task.key,
        delivery: "direct-pr",
        reason: why,
      })
    )?.content[0]?.text;
    await tick();

    expect(f.tasks.get(task.id)?.delivery?.mergeAuthorization?.status).toBe("invalidated");
    expect(answer).toContain(`The app wrote your reason as your line under card ${cardId}`);
    expect(f.supervisor.cards.thread(cardId).messages.at(-1)).toMatchObject({
      who: "firstmate",
      text: why,
    });
  });
});
