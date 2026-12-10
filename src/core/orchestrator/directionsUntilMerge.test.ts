import { openInMemoryDatabase } from "@core/storage/db";
import { describe, expect, it } from "vitest";
import { renderDirections } from "../knowledge/directions";
import { KnowledgeService } from "../knowledge/knowledgeService";
import type { TaskClosedReason } from "../storage/taskRecordTypes";
import { seedTask } from "../tasks/seedTask";
import { CLOSE_EVENT_KIND } from "../tasks/taskCloses";
import { TaskService } from "../tasks/taskService";
import { DirectionsUntilMerge, resolveDirectionUntil } from "./directionsUntilMerge";
import type { TypedWake } from "./wakes";

/**
 * Intent: the Dec 9 session audit's finding 1, which the captain started -
 * a rule the captain wants applied now, while the build that makes it
 * permanent waits to merge, is kept as a direction naming that build, and
 * "the app retires it at that merge and says so on the task's timeline"; a
 * build that is dropped instead of merged "leaves the direction standing",
 * and the first mate asks whether to keep it.
 */

const HARBOR = { id: "repo-harbor", name: "harbor", path: "/projects/harbor" };
const RULE =
  "Careful review runs only before the captain's approval; later rebases and repairs skip it.";

function fixture() {
  const tasks = new TaskService({ db: openInMemoryDatabase(), strict: true });
  const knowledge = new KnowledgeService({
    projects: { get: (id) => (id === HARBOR.id ? HARBOR : undefined), list: () => [HARBOR] },
  });
  // The first mate's inbox keeps one wake per once key, as `enqueueWake` does.
  const wakes: TypedWake[] = [];
  const watcher = new DirectionsUntilMerge({
    directions: knowledge.directions,
    tasks,
    notify: (wake) => {
      if (!wakes.some((kept) => kept.once === wake.once)) wakes.push(wake);
    },
  });
  const build = seedTask(tasks, {
    id: "build-review-rule",
    title: "Skip careful review after approval",
    repoId: HARBOR.id,
    status: "running",
  });
  /** The direction as the dispatcher saves it: until resolved from the build's key. */
  const keep = () =>
    knowledge.directions.change(
      resolveDirectionUntil(tasks, {
        op: "add",
        text: RULE,
        scope: HARBOR.id,
        until: { task: build.key },
        reason: "The captain wants it now, until its build merges.",
      }),
    ).direction;
  const current = () =>
    knowledge.directions.standing({ kind: "firstmate", origin: "agent", canCreate: false });
  return { tasks, knowledge, wakes, watcher, build, keep, current };
}

describe("a direction kept until a build merges", () => {
  it("applies now, names its build where it is served, and is retired with a timeline line at the build's merge", async () => {
    const { tasks, watcher, build, keep, current, wakes } = fixture();
    watcher.watch(tasks);
    const kept = keep();
    expect(kept.until).toEqual({ taskId: build.id, key: build.key });
    const served = renderDirections(current()) ?? "";
    expect(served).toContain(`"until":"${build.key} merges"`);
    expect(served).toContain("stands until that task merges");

    tasks.close(build.id, { status: "done", reason: "merged", actor: "host" });
    await Promise.resolve();

    expect(current()).toEqual([]);
    const notes = tasks
      .timeline(build.id)
      .filter((event) => event.data?.direction === `d:${kept.id}`);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toBe(`The direction kept until this merge is retired: ${RULE}`);
    expect(wakes).toEqual([]);
  });

  it("retires it at the next start when the build merged while the app was not watching", () => {
    const { tasks, watcher, build, keep, current } = fixture();
    keep();
    tasks.close(build.id, { status: "done", reason: "merged", actor: "host" });
    expect(current()).toHaveLength(1);
    watcher.settle();
    expect(current()).toEqual([]);
  });

  // Bounded check: every close reason the task record knows, each with a
  // done and a dropped status, against the rule "only a merge retires it".
  const reasons = Object.keys(CLOSE_EVENT_KIND) as TaskClosedReason[];
  for (const reason of reasons)
    for (const status of ["done", "dropped"] as const)
      it(`a ${status} close as ${reason} ${reason === "merged" || reason === "landed" ? "retires it" : "leaves it standing and asks the first mate once"}`, async () => {
        const { tasks, watcher, build, keep, current, wakes } = fixture();
        watcher.watch(tasks);
        const kept = keep();
        tasks.close(build.id, { status, reason, actor: "host" });
        await Promise.resolve();
        watcher.settle();
        if (reason === "merged" || reason === "landed") {
          expect(current()).toEqual([]);
          expect(wakes).toEqual([]);
          return;
        }
        expect(current().map((row) => row.id)).toEqual([kept.id]);
        expect(wakes).toEqual([
          {
            facts: {
              kind: "direction-until-unmerged",
              id: `d:${kept.id}`,
              revision: 1,
              text: RULE,
              taskKey: build.key,
              closed: reason,
            },
            once: `direction-until-unmerged:${kept.id}:1`,
          },
        ]);
      });

  it("leaves a direction naming another task, or none, alone when a task merges", async () => {
    const { tasks, knowledge, watcher, keep, current } = fixture();
    watcher.watch(tasks);
    keep();
    knowledge.directions.change({
      op: "add",
      text: "Ask before adding scope.",
      scope: HARBOR.id,
      reason: "A lasting rule.",
    });
    const other = seedTask(tasks, {
      id: "other",
      title: "Other work",
      repoId: HARBOR.id,
      status: "running",
    });
    tasks.close(other.id, { status: "done", reason: "merged", actor: "host" });
    await Promise.resolve();
    expect(current()).toHaveLength(2);
  });

  it("keeps its build on a revise that names none, and clears it on until null", () => {
    const { knowledge, build, keep } = fixture();
    const kept = keep();
    const revised = knowledge.directions.change({
      op: "revise",
      id: kept.id,
      text: `${RULE} Batch repairs too.`,
      reason: "The captain widened it.",
    }).direction;
    expect(revised.until).toEqual({ taskId: build.id, key: build.key });
    const lasting = knowledge.directions.change({
      op: "revise",
      id: kept.id,
      text: revised.text,
      until: null,
      reason: "The captain keeps it for good.",
    }).direction;
    expect(lasting.until).toBeUndefined();
    const read = knowledge.directions.read({ id: kept.id });
    expect(
      read.state === "ready" && read.direction.history.map((entry) => entry.until?.key),
    ).toEqual([undefined, build.key, build.key]);
  });

  it("refuses a task that does not exist or has closed, saving nothing", () => {
    const { tasks, knowledge, build } = fixture();
    const change = (task: string) =>
      knowledge.directions.change(
        resolveDirectionUntil(tasks, {
          op: "add",
          text: RULE,
          scope: HARBOR.id,
          until: { task },
          reason: "Kept until its build merges.",
        }),
      );
    expect(() => change("NOPE-404")).toThrow("No task NOPE-404");
    tasks.close(build.id, { status: "dropped", reason: "cancelled", actor: "host" });
    expect(() => change(build.key)).toThrow(`${build.key} is closed (cancelled)`);
    expect(knowledge.directions.untilMerge()).toEqual([]);
  });
});
