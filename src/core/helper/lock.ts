import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writePrivate } from "../devices/identity";
import { shellWord } from "../devices/shellWord";

/**
 * One process at a time works from a data folder (docs/helper.md): the one
 * that holds `running.lock`, which names its process. A lock whose process
 * is gone, or that was written before this computer last started, is taken over. The folder is made 0700 and the file 0600.
 *
 * Whether a holder is still the process that wrote a lock is one rule
 * (`holderAlive`): the process is running, and the lock was written since
 * this computer last started (`bootedAt`). The move lock and the older
 * app's window lock read it. The route lock does not: a write takes
 * milliseconds, so a lock older than ten seconds is stale without reading
 * a process number (`helper/route.ts`).
 */

export const WORKER_FOLDER_LOCK = "running.lock";

/** The folders this process holds now, so it cannot take one twice. */
const heldHere = new Set<string>();

export class FolderBusyError extends Error {
  constructor(readonly pid: number) {
    super(`Process ${pid} already works from this folder.`);
    this.name = "FolderBusyError";
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Running as someone else still means running.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** When this computer last started, in milliseconds since the epoch. */
export function bootedAt(now = Date.now()): number {
  return now - uptime() * 1000;
}

function holderIn(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Whether a lock was written before this computer last started. Its
 * process died with that start, and its number may belong to anything now,
 * including a process of another user that `processAlive` counts as running.
 * It reads the lock's own time, never a link's target, so Chromium's
 * `SingletonLock`, a link to nothing, reads too. The move lock and the move's
 * check that the older app is open read it too (`storage/moveLock.ts`,
 * `folderMove/move.ts` `chromiumHolds`).
 */
export function predatesBoot(path: string): boolean {
  try {
    // Two seconds of slack, so a lock written as the computer starts is not
    // read as older than the start.
    return lstatSync(path).mtimeMs < bootedAt() - 2000;
  } catch {
    return false;
  }
}

/**
 * Whether `pid` still holds the lock at `path`: the process is running, and
 * the lock was written since this computer last started. A lock from before
 * that start names a process that ended with it, whoever has its number now.
 */
export function holderAlive(
  path: string,
  pid: number,
  alive: (pid: number) => boolean = processAlive,
): boolean {
  return !predatesBoot(path) && alive(pid);
}

export function folderHolder(dir: string, alive = processAlive): number | null {
  const path = join(dir, WORKER_FOLDER_LOCK);
  const pid = holderIn(path);
  return pid !== null && holderAlive(path, pid, alive) ? pid : null;
}

export const FOLDER_ADMISSION_PREFIX = "running-admit-";

export function admissionTickets(dir: string, prefix: string, own?: string) {
  const shape = /^(\d+)-[a-zA-Z0-9-]+\.lock$/;
  return readdirSync(dir).flatMap((name) => {
    const owner = name.startsWith(prefix) && shape.exec(name.slice(prefix.length));
    if (!owner || name === own) return [];
    const path = join(dir, name);
    if (!holderAlive(path, Number(owner[1]))) {
      // A unique attempt name cannot become a new owner's ticket.
      rmSync(path, { force: true });
      return [];
    }
    try {
      const rank = Number(readFileSync(path, "utf8"));
      return [{ name, rank: Number.isSafeInteger(rank) && rank > 0 ? rank : 0 }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
}

export function claimAdmission(dir: string, prefix: string): (() => void) | null {
  const id = `${prefix}${process.pid}-${randomUUID()}.lock`;
  const path = join(dir, id);
  const tickets = () => admissionTickets(dir, prefix, id);
  const release = () => rmSync(path, { force: true });
  // Publish zero before scanning: a contender still choosing has priority over a ranked one.
  writePrivate(path, "0\n");
  let held = false;
  try {
    const rank = Math.max(0, ...tickets().map((ticket) => ticket.rank)) + 1;
    if (!Number.isSafeInteger(rank)) return null;
    writePrivate(path, `${rank}\n`);
    if (
      tickets().some((ticket) => ticket.rank < rank || (ticket.rank === rank && ticket.name < id))
    )
      return null;
    held = true;
    return release;
  } finally {
    if (!held) release();
  }
}

/** Detached shell owners publish the same numbered tickets as claimAdmission. */
export function shellAdmission(prefix: string, sinceBoot: number, linux: boolean): string {
  const at = shellWord(prefix);
  // i18n-exempt: stat uses different switches on macOS and Linux.
  const modified = linux ? "stat -c '%Y'" : "stat -f '%m'";
  // i18n-exempt: the shell and JavaScript both break equal ranks by ticket name.
  return `
    export LC_ALL=C
    alive() {
      [ "$(${modified} "$1" 2>/dev/null)" -ge ${sinceBoot} ] &&
        { kill -0 "$2" 2>/dev/null || ps -p "$2" >/dev/null 2>&1; }
    }
    publish() { printf '%s\\n' "$1" > "$mine.ticket" && mv "$mine.ticket" "$owner"; }
    tickets() {
      for each in ${at}*.lock; do
        [ "$each" != "$owner" ] && [ -e "$each" ] || continue
        pid=\${each#${at}}; pid=\${pid%%-*}
        case "$pid" in ''|*[!0-9]*|0) continue;; esac
        if ! alive "$each" "$pid"; then rm -f "$each" || return 1; continue; fi
        other=$(cat "$each" 2>/dev/null) || { [ ! -e "$each" ] && continue; return 1; }
        case "$other" in ''|*[!0-9]*) other=0;; esac
        if [ "$1" = choose ]; then
          if [ "$other" -ge "$rank" ]; then rank=$((other+1)); fi
        elif [ "$other" -lt "$rank" ] || { [ "$other" -eq "$rank" ] && [ "$each" \\< "$owner" ]; }; then
          return 2
        fi
      done
    }
    claim() {
      publish 0 || return 1
      rank=1; tickets choose || return 1; publish "$rank" || return 1
      tickets check
    }`;
}

/**
 * Takes the folder for this process, making it if it is missing, and answers
 * the release. Throws `FolderBusyError` while another live process holds it.
 */
export function lockFolder(
  dir: string,
  options: { pid?: number; alive?: (pid: number) => boolean } = {},
): () => void {
  const pid = options.pid ?? process.pid;
  const alive = options.alive ?? processAlive;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, WORKER_FOLDER_LOCK);
  const endAdmission = claimAdmission(dir, FOLDER_ADMISSION_PREFIX);
  if (!endAdmission) throw new FolderBusyError(folderHolder(dir) ?? 0);
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd: number;
      try {
        fd = openSync(path, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = holderIn(path);
        if (holder === pid && heldHere.has(path)) throw new FolderBusyError(pid);
        if (holder !== null && holder !== pid && holderAlive(path, holder, alive))
          throw new FolderBusyError(holder);
        // Left by a process that is gone, or by an earlier one that had this
        // process's number: take it over.
        rmSync(path, { force: true });
        continue;
      }
      try {
        writeSync(fd, `${pid}\n`);
      } finally {
        closeSync(fd);
      }
      heldHere.add(path);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        heldHere.delete(path);
        if (holderIn(path) === pid) rmSync(path, { force: true });
      };
    }
    throw new FolderBusyError(holderIn(path) ?? 0);
  } finally {
    endAdmission();
  }
}

/** How long a command waits for a run it stopped to let the folder go. */
export const STOPPED_RUN_WAIT_MS = 15_000;

/**
 * Takes the folder once the process holding it lets it go, trying until
 * `waitMs` has passed; null while it is still held then. What a command
 * does after it stopped the background's run (`pauseInstalledWorker`).
 */
export async function takeFolderWithin(
  dir: string,
  waitMs: number,
  signal?: AbortSignal,
): Promise<(() => void) | null> {
  const until = Date.now() + waitMs;
  for (;;) {
    if (signal?.aborted) return null;
    try {
      return lockFolder(dir);
    } catch (error) {
      if (!(error instanceof FolderBusyError)) throw error;
      if (Date.now() >= until) return null;
      await delay(100, undefined, { signal }).catch((error: unknown) => {
        if (!signal?.aborted) throw error;
      });
    }
  }
}
