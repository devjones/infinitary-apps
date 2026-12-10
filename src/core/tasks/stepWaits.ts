import type { CaptainAction } from "@shared/requiredActions";
import type { TaskRecord } from "../storage/taskRecords";
import { TaskGraph } from "./taskGraph";

export type StepWaits = { ready: boolean; tag?: string; unmerged?: TaskRecord[] };

/**
 * How a step's waits stand (docs/required-actions.md, "A step's waits"); a
 * closed task or one with no step is never ready. A step waiting for an
 * outside event holds the same gate a plan part's start does, until that
 * event's rule lifts it (`HoldRules.ran`). Without a tag wait it is ready once
 * every task it waits on closed done. With one it waits until every one of
 * them closed, then is ready once a matching tag holds their merged work,
 * naming that tag, or at once when one was dropped or none merged, naming
 * those, since no tag will ever hold their work. A tag the watcher found
 * stays the step's once its card went up (`keptStepTag`), as long as the
 * waits and expression it answered for stand, so a restart before the next
 * look keeps the card up.
 */
export function stepWaits(graph: TaskGraph, row: TaskRecord | undefined): StepWaits {
  if (row?.status !== "open" || !row.delivery?.captainAction) return { ready: false };
  if (row.gate?.kind === "at-time") return { ready: false };
  const waits = graph.blockers(row.id);
  if (!TaskGraph.startsAtTag(row)) return { ready: waits.every((wait) => wait.status === "done") };
  if (waits.some((wait) => wait.status !== "done" && wait.status !== "dropped"))
    return { ready: false };
  const dropped = waits.filter((wait) => wait.status === "dropped");
  const merged = graph.mergedWaits(row);
  if (dropped.length || merged.length === 0)
    return { ready: true, unmerged: dropped.length ? dropped : waits };
  const kept = row.delivery.captainAction.tag;
  const tag =
    graph.heldTag(row) ??
    (kept?.inputs === TaskGraph.tagInputs(row.shape?.side_effect_tag, merged)
      ? kept.name
      : undefined);
  return tag ? { ready: true, tag } : { ready: false };
}

/** The tag a step's card shows, with the expression and merges it answered for, to keep. */
export function keptStepTag(graph: TaskGraph, row: TaskRecord): Pick<CaptainAction, "tag"> {
  const { tag } = stepWaits(graph, row);
  if (!tag) return {};
  const inputs = TaskGraph.tagInputs(row.shape?.side_effect_tag, graph.mergedWaits(row));
  return { tag: { name: tag, inputs } };
}
