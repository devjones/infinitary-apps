/**
 * Where the parts a program part combines stand (`merge_from`,
 * docs/programs.md, "Parts that combine"): what files, what starts, what
 * waits and what the brief names, read from the real task record. The
 * approved plan's part combine-parts (INF-10622, the captain's Approve and
 * build) states the rule its bounded check holds.
 */
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { TaskRecord } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { RepoRegistry } from "../workspace/repoRegistry";
import { mergeFromShape, mergeFromSources } from "./workShape";

function record() {
  const db = freshDatabase();
  return new TaskService({ db, repos: new RepoRegistry(db, scratchDir("merge-from-")) });
}

/** Every state a listed part's record can hold when the combining part starts. */
const STATES = [
  "queued",
  "running-here",
  "running-elsewhere",
  "done-branch-here",
  "done-saved",
  "done-coming-home",
  "done-nothing-saved",
  "dropped-saved",
  "dropped-nothing-saved",
  "dropped-coming-home",
] as const;
type State = (typeof STATES)[number];

/** A part in `state`, seeded and closed through the record's own writers. */
function seedPart(tasks: TaskService, id: string, state: State): TaskRecord {
  const elsewhere = state === "running-elsewhere" || state.endsWith("coming-home");
  seedTask(tasks, {
    id,
    title: `Part ${state}`,
    status: state === "queued" ? "queued" : "idle",
    repoId: "repo-1",
    ...(state === "queued" ? {} : { worktreeDir: `/work/${id}`, branch: `inf/${id}` }),
    ...(elsewhere ? { deviceId: "mini-1" } : {}),
  });
  if (state.endsWith("-saved") && !state.endsWith("nothing-saved"))
    tasks.note(id, "working copy removed - work saved first", {
      news: false,
      data: { saved: { ref: `refs/infinitary/kept/${id}`, sha: "a".repeat(40) } },
    });
  if (state.startsWith("done"))
    tasks.close(id, { status: "done", reason: "answered", actor: "host" });
  if (state.startsWith("dropped"))
    tasks.close(id, { status: "dropped", reason: "cancelled", actor: "host" });
  // Saved home, or closed with nothing kept: its working copy is gone.
  if (state.endsWith("saved")) tasks.placement.markWorkspaceRemoved(id);
  return tasks.get(id) as TaskRecord;
}

describe("a program part that combines others", () => {
  /**
   * The formal-verification rule: a combining part starts only after every
   * listed part closed with its work home, and its brief names exactly the
   * listed parts closed done with saved work, in the order listed. Bounded
   * check: every ordered list of one to three distinct parts over every
   * state above (10 + 90 + 720 lists), on the real record and the real
   * start decision (`mergeFromSources`), its answer worked out from the
   * states alone.
   */
  it("starts only once each listed part closed with its work home, naming exactly those done with saved work, in order", () => {
    const tasks = record();
    const parts = STATES.map((state) => ({ state, part: seedPart(tasks, `p-${state}`, state) }));
    const lists: (typeof parts)[] = [];
    const extend = (list: typeof parts) => {
      if (list.length > 0) lists.push(list);
      if (list.length === 3) return;
      for (const next of parts) if (!list.includes(next)) extend([...list, next]);
    };
    extend([]);
    expect(lists).toHaveLength(10 + 90 + 720);
    for (const list of lists) {
      const where = list.map((entry) => entry.state).join(", ");
      const read = mergeFromSources(
        tasks,
        list.map((entry) => entry.part.key),
        "repo-1",
        "combine",
      );
      // The first listed part that holds the start decides how: still open
      // refuses (its blocks link was removed), work not home yet waits.
      const holding = list.find(
        (entry) =>
          entry.state === "queued" ||
          entry.state.startsWith("running") ||
          entry.state === "done-coming-home",
      );
      if (holding) {
        expect("sources" in read, where).toBe(false);
        expect(Object.keys(read), where).toEqual([
          holding.state === "done-coming-home" ? "coming" : "refused",
        ]);
        if ("coming" in read) expect(read.coming.task.id, where).toBe(holding.part.id);
        continue;
      }
      if (!("sources" in read)) throw new Error(`${where}: did not start`);
      expect(
        read.sources.map((source) => [source.task.id, source.ref]),
        where,
      ).toEqual(
        list
          .filter((entry) => entry.state === "done-branch-here" || entry.state === "done-saved")
          .map((entry) => [
            entry.part.id,
            entry.state === "done-saved"
              ? `refs/infinitary/kept/${entry.part.id}`
              : `inf/${entry.part.id}`,
          ]),
      );
      expect(
        read.leftOut.map((part) => [part.task.id, part.why]),
        where,
      ).toEqual(
        list
          .filter(
            (entry) => entry.state.startsWith("dropped") || entry.state === "done-nothing-saved",
          )
          .map((entry) => [
            entry.part.id,
            entry.state.startsWith("dropped") ? "dropped" : "nothing-saved",
          ]),
      );
    }
  });

  it("files the parts it combines by key in the order listed, and refuses one unknown, repeated, its own or in another repository", () => {
    const tasks = record();
    const meter = seedPart(tasks, "meter", "running-here");
    const gauge = seedPart(tasks, "gauge", "queued");
    const other = seedTask(tasks, {
      id: "other",
      title: "Elsewhere",
      status: "queued",
      repoId: "repo-2",
    });
    const self = seedTask(tasks, {
      id: "self",
      title: "Combine",
      status: "queued",
      repoId: "repo-1",
    });
    expect(mergeFromShape(tasks, [gauge.id, meter.id], "repo-1", self.id)).toEqual({
      merge_from: [gauge.key, meter.key],
    });
    expect(mergeFromShape(tasks, [meter.id, "nope"], "repo-1", self.id)).toEqual({
      refused: 'Unknown merge_from "nope": name a task by its key.',
    });
    expect(mergeFromShape(tasks, [meter.id, meter.key], "repo-1", self.id)).toEqual({
      refused: `merge_from names ${meter.key} twice.`,
    });
    expect(mergeFromShape(tasks, [meter.id, self.id], "repo-1", self.id)).toEqual({
      refused: "A task cannot combine its own work.",
    });
    expect(mergeFromShape(tasks, [meter.id, other.id], "repo-1", self.id)).toEqual({
      refused: `merge_from ${other.key} is in another project; a task branches only from work in its own project.`,
    });
    expect(mergeFromShape(tasks, [meter.id], "repo-1", self.id)).toEqual({
      refused: "merge_from names two or more parts.",
    });
  });
});
