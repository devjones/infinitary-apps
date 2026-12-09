import { dirname } from "node:path";
import { moveLockPathFor, moveLockRunning } from "../storage/moveLock";
import { type BackgroundContext, backgroundState, type Service } from "./background";
import { folderHolder } from "./lock";
import type { InBackgroundNow } from "./serviceLifecycle";

/** How many beats in a row a loaded agent may hold no run before the work is said not to start. */
const IDLE_BEATS_BEFORE_FAILED = 2;

/**
 * `backgroundState` for the connection's beats: an agent the service manager holds that
 * leaves the data folder with no live run on two beats in a row keeps
 * exiting, so the work cannot start (`failed`) rather than `running`.
 * One beat with no run is a start in progress and answers `unknown`, and so
 * does a live move of the data folder: the run moves it before it takes the
 * folder, and a move of a large folder outlasts both beats. A move that has
 * run past `MOVE_LOCK_TRUST_MS` no longer counts, so a stuck one reads failed.
 */
export function agentProbe(
  context: BackgroundContext,
  service: Service,
  now: () => number = Date.now,
): () => Promise<InBackgroundNow> {
  let idle = 0;
  return async () => {
    const state = await backgroundState(context, service);
    if (state !== "running") {
      idle = 0;
      return state;
    }
    if (folderHolder(context.dataDir) !== null) {
      idle = 0;
      return "running";
    }
    if (moveLockRunning(moveLockPathFor(dirname(context.dataDir)), now)) {
      idle = 0;
      return "unknown";
    }
    idle += 1;
    return idle >= IDLE_BEATS_BEFORE_FAILED ? "failed" : "unknown";
  };
}
