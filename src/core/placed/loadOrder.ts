import type { LoadDemand } from "@shared/load";

/** A waiting run as the line ranks it: its task's priority and holding, and its saved place. */
export type InLine = { priority: number; holding: number; index: number };

/**
 * The order waiting runs may start in: most urgent first, then the run whose
 * task holds the least memory now (INF-11418, the captain's "Least-held
 * first"), then their saved order, which is the order they joined.
 */
export function compareInLine(a: InLine, b: InLine): number {
  return a.priority - b.priority || a.holding - b.holding || a.index - b.index;
}

/**
 * The memory each task's running runs hold now, as admission counts it: the
 * larger of a run's declaration and its measured resident memory. A run whose
 * program exited counts nothing, as admission reserves nothing for it.
 */
export function taskHoldings(
  held: readonly { id: string; taskId: string; state: string; demand: LoadDemand }[],
  exited: ReadonlySet<string>,
  measured: ReadonlyMap<string, number>,
): Map<string, number> {
  const holdings = new Map<string, number>();
  for (const run of held) {
    if (run.state !== "running" || exited.has(run.id)) continue;
    const bytes = Math.max(run.demand.memoryBytes, measured.get(run.id) ?? 0);
    holdings.set(run.taskId, (holdings.get(run.taskId) ?? 0) + bytes);
  }
  return holdings;
}
