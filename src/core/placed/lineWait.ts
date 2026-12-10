import type { LoadDemand, LoadRun } from "@shared/load";
import type { ComputerResourcesView } from "@shared/resources";
import type { TypedWake } from "../orchestrator/wakes";
import { pressureBlocksAdmission, resourceCapacity } from "./resourceCapacity";

export const LINE_WAIT_BOUND_MS = 30 * 60_000;
const ONCE_PREFIX = "line-wait:";

type Computer = { computerId: string | null; label: string };
type TaskRun = LoadRun & { key: string; taskState: "open" | "finished" | "unknown" };
/**
 * The room the waiting computer's line last compared its first waiting run's ask
 * against: the sampled room less what running runs reserve, or installed memory
 * when nothing runs. A sampled reading alone can show far more than the line gives.
 */
export type LineRoom = { id: string; key: string; ask: LoadDemand; free: LoadDemand };
export type LineWaitFacts = Computer & {
  kind: "line-wait";
  run: TaskRun & { ageMs: number };
  running: TaskRun[];
  lineRoom?: LineRoom;
  destinations: (Computer & { room: LoadDemand })[];
  moveDestinations?: Computer[];
};

/** One notice per waiting hold, regardless of how often the resource feed rereads it. */
export class LineWait {
  private readonly told: Set<string>;
  private readonly pending = new Set<string>();

  constructor(
    private readonly options: {
      task: (taskId: string) => Pick<TaskRun, "key" | "taskState"> | undefined;
      takesWork: (computerId: string) => boolean;
      moveDestinations: (taskId: string, computers: Computer[]) => Promise<Computer[]>;
      snapshot: () => ComputerResourcesView;
      notify: (wake: TypedWake) => unknown;
      heard: (prefix: string) => string[];
    },
  ) {
    this.told = new Set(options.heard(ONCE_PREFIX));
  }

  observe(view: ComputerResourcesView): void {
    for (const facts of this.waits(view)) {
      const once = `${ONCE_PREFIX}${facts.computerId ?? "home"}:${facts.run.id}`;
      if (!this.told.has(once) && !this.pending.has(once)) this.queue(once, facts);
    }
  }

  private *waits(view: ComputerResourcesView): Generator<LineWaitFacts> {
    const ready = view.computers.flatMap(({ computerId, label, load, reading }) => {
      if (load?.status !== "fresh" || load.runs.length > 0) return [];
      if (computerId !== null && !this.options.takesWork(computerId)) return [];
      if (reading.status !== "fresh" || pressureBlocksAdmission(reading.observation.memory))
        return [];
      const room = resourceCapacity(reading);
      return room ? [{ computerId, label, room }] : [];
    });
    const keyed = (run: LoadRun): TaskRun => ({
      ...run,
      ...(this.options.task(run.taskId) ?? { key: run.taskId, taskState: "unknown" }),
    });
    for (const { computerId, label, load } of view.computers) {
      if (load?.status !== "fresh") continue;
      const first = load.runs.find((run) => run.state === "waiting" && run.free);
      const lineRoom: LineRoom | undefined = first?.free && {
        id: first.id,
        key: keyed(first).key,
        ask: first.demand,
        free: first.free,
      };
      let running: TaskRun[] | undefined;
      for (const run of load.runs) {
        const { ageMs } = run;
        if (run.state !== "waiting" || ageMs === undefined || ageMs < LINE_WAIT_BOUND_MS) continue;
        running ??= load.runs.filter((other) => other.state === "running").map(keyed);
        const destinations = ready.filter(
          (other) =>
            other.computerId !== computerId &&
            other.room.cpu >= run.demand.cpu &&
            other.room.memoryBytes >= run.demand.memoryBytes,
        );
        yield {
          kind: "line-wait",
          computerId,
          label,
          run: { ...keyed(run), ageMs },
          running,
          ...(lineRoom ? { lineRoom } : {}),
          destinations,
        };
      }
    }
  }

  private queue(once: string, facts: LineWaitFacts): void {
    const notify = (current: LineWaitFacts, moveDestinations: Computer[]) => {
      this.told.add(once);
      this.options.notify({ facts: { ...current, moveDestinations }, once });
    };
    if (facts.destinations.length === 0) {
      notify(facts, []);
      return;
    }
    this.pending.add(once);
    const publish = (eligible: Computer[]) => {
      this.pending.delete(once);
      // The qualifying observation earns the wake; only the move offer needs current room and a current wait.
      for (const current of this.waits(this.options.snapshot())) {
        if (current.computerId !== facts.computerId || current.run.id !== facts.run.id) continue;
        notify(
          current,
          current.destinations
            .filter(({ computerId }) => eligible.some((each) => each.computerId === computerId))
            .map(({ computerId, label }) => ({ computerId, label })),
        );
        return;
      }
      const { lineRoom: _lineRoom, ...observedWait } = facts;
      notify({ ...observedWait, destinations: [] }, []);
    };
    void this.options
      .moveDestinations(facts.run.taskId, facts.destinations)
      .then(publish, () => publish([]));
  }
}
