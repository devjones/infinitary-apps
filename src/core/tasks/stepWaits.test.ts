// INF-11057 finding 2: a step for the captain reuses the waits a task already has
// (docs/required-actions.md, "A step's waits"). This bounded check runs every case below
// on the real task record and asks when the step's card may show.
//
// The rule, from the finding and that page: a step's card may show only when no outside event
// holds it and every task it waits on has closed. Without a tag wait it shows once all of them
// closed done. With a tag wait it shows once a matching tag holds exactly their merged work, or
// at once when one of them was dropped or none merged, since no tag will ever hold that work.
import { describe, expect, it } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { seedTask } from "./seedTask";
import { TaskGraph } from "./taskGraph";

type Wait = "open" | "merged" | "done-unmerged" | "dropped";
type Look = "none" | "holds" | "stale";
const WAITS: readonly Wait[] = ["open", "merged", "done-unmerged", "dropped"];
const LOOKS: readonly Look[] = ["none", "holds", "stale"];

/** Every list of up to two waits, in order. */
function waitLists(): Wait[][] {
  const lists: Wait[][] = [[]];
  for (const a of WAITS) {
    lists.push([a]);
    for (const b of WAITS) lists.push([a, b]);
  }
  return lists;
}

/** The rule above, worked out from the case alone. */
function expected(waits: Wait[], tagWait: boolean, look: Look, event: boolean): boolean {
  if (event) return false;
  if (waits.includes("open")) return false;
  if (!tagWait) return waits.every((wait) => wait === "merged" || wait === "done-unmerged");
  if (waits.includes("dropped") || !waits.includes("merged")) return true;
  return look === "holds";
}

describe("when a step's card may show (bounded check, INF-11057 finding 2)", () => {
  it("matches the rule for every list of up to two waits, with or without a tag wait, every watcher look and an event hold", () => {
    const h = setup(fakeCrewmate());
    let n = 0;
    const misses: string[] = [];
    for (const waits of waitLists())
      for (const tagWait of [false, true])
        for (const look of LOOKS)
          for (const event of [false, true]) {
            n += 1;
            const waitIds = waits.map((wait, i) => {
              const id = `w${n}-${i}`;
              seedTask(h.tasks, { id, title: id, status: "queued", startPolicy: "on-request" });
              if (wait === "merged") {
                seedDelivery(h.tasks, id, { mergedSha: "a".repeat(40) });
                h.tasks.close(id, { status: "done", reason: "merged", actor: "host" });
              } else if (wait === "done-unmerged")
                h.tasks.close(id, { status: "done", reason: "answered", actor: "host" });
              else if (wait === "dropped")
                h.tasks.close(id, { status: "dropped", reason: "cancelled", actor: "host" });
              return id;
            });
            const source = seedTask(h.tasks, { id: `s${n}`, title: `s${n}`, status: "completed" });
            h.tasks.delivery.declareRequiredActions(
              source.id,
              {
                cardId: `card-${n}`,
                offerId: `offer-${n}`,
                actions: [
                  {
                    id: `step-${n}`,
                    target: "the community chat",
                    title: `Step ${n}`,
                    consequence: "The reporter does not hear.",
                    instructions: ["Reply in the thread."],
                    criterion: "The reporter heard.",
                    prerequisites: waitIds,
                    completion: { kind: "manual", label: "Done" },
                  },
                ],
              },
              true,
            );
            const step = h.tasks
              .listOpen()
              .find((row) =>
                row.delivery?.captainAction?.requirements.some((r) => r.action.id === `step-${n}`),
              );
            if (!step) throw new Error(`case ${n} filed no step`);
            if (tagWait)
              h.tasks.updateFields(step.id, { sideEffect: true, moment: "tag" }, "firstmate");
            if (event)
              h.tasks.placement.setGate(step.id, { kind: "at-time", reason: "the release" });
            const row = h.tasks.get(step.id);
            if (!row) throw new Error(`case ${n} lost its step`);
            const merged = h.tasks.graph.mergedWaits(row);
            const inputs =
              look === "holds"
                ? TaskGraph.tagInputs(row.shape?.side_effect_tag, merged)
                : TaskGraph.tagInputs(row.shape?.side_effect_tag, [...merged, { id: "other" }]);
            h.tasks.graph.holdTagged(
              look === "none" ? new Map() : new Map([[step.id, { inputs, tag: "v1.0.0" }]]),
            );
            const ready = h.tasks.delivery.captainActionReady(step.id);
            if (ready !== expected(waits, tagWait, look, event))
              misses.push(`${JSON.stringify({ waits, tagWait, look, event })} gave ${ready}`);
          }
    expect(n).toBe(21 * 2 * 3 * 2);
    expect(misses).toEqual([]);
  });
});
