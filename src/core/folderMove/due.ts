import { readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Spelling } from "@shared/codeNames";
import { type BuildFlavor, olderUserDataFolders, userDataFolderOf } from "@shared/userDataFolders";
import { isWordState } from "@shared/wordProfiles";
import { isProfileRetired, RETIRED_PROFILE_MARKER } from "../storage/retiredProfile";
import { MOVE_RECORD, readMoveRecord, WORKER_HANDOVER } from "./record";
import { LEFT_BEHIND } from "./tree";

/**
 * Whether the one-time move is due (./move.ts), read cheaply and
 * synchronously before anything opens a folder: the window asks before
 * Electron reads its folder, and the work mode before it opens its work
 * (docs/helper.md, "Under the other name"). Nothing here loads the move
 * itself.
 */

/** A move from an older folder into this app's own. */
export type FolderMove = { from: string; to: string };

/**
 * The folder one attempt at a move builds before it renames it into place:
 * beside the app's own, named for the process making it. Each attempt has
 * its own, because a Mac's copier outlives an app that was stopped hard and
 * keeps writing where it was told: a later attempt never builds in a folder
 * an earlier one may still be filling.
 */
export function stagedFolderFor(to: string, pid: number = process.pid): string {
  return `${to}.moving-${pid}`;
}

/** Every staged folder beside `to`, of any attempt. */
export function stagedFolders(to: string): string[] {
  const prefix = `${basename(to)}.moving-`;
  try {
    return readdirSync(dirname(to))
      .filter((name) => name.startsWith(prefix))
      .map((name) => join(dirname(to), name));
  } catch {
    return [];
  }
}

/** The checked staged copy from `from` waiting to go into place, if an attempt left one. */
export function verifiedStage(to: string, from: string): string | undefined {
  return stagedFolders(to).find((dir) => {
    const record = readMoveRecord(dir);
    return record?.state === "verified" && record.from === from;
  });
}

/**
 * Entries a folder may hold without holding saved work: the installer's
 * channel marker (docs/alpha.md) and what the move itself writes, beside
 * what a copy leaves behind.
 */
export const NOT_SAVED_WORK: ReadonlySet<string> = new Set([
  "update-channel.json",
  ".DS_Store",
  MOVE_RECORD,
  WORKER_HANDOVER,
  RETIRED_PROFILE_MARKER,
]);

/**
 * Whether `dir` is a folder holding anything of the person's: never the profile a launch keeps for
 * the copy that shows the person a word, nor its record (`isWordState`), which a move carries along
 * as they are (./move.ts, `commit`) and never deletes.
 */
export function holdsSavedWork(dir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  return names.some(
    (name) => !NOT_SAVED_WORK.has(name) && !LEFT_BEHIND.has(name) && !isWordState(name),
  );
}

/**
 * The move this launch must make before it opens its folder, or null. Cheap
 * and synchronous: the app asks before Electron reads its folder. Due when
 * this app's folder carries a move not yet finished, a verified staged copy
 * waits to be put in place, or an older folder holds saved work it has not
 * moved or been told to keep apart from.
 */
export function dueMove(input: {
  appData: string;
  spelling: Spelling;
  flavor: BuildFlavor;
}): FolderMove | null {
  const to = join(input.appData, userDataFolderOf(input.spelling, input.flavor));
  const record = readMoveRecord(to);
  if (record)
    return record.state === "done" || record.state === "kept-own"
      ? null
      : { from: record.from, to };
  for (const name of olderUserDataFolders(input.spelling, input.flavor)) {
    const from = join(input.appData, name);
    if (verifiedStage(to, from)) return { from, to };
    if (!isProfileRetired(from) && holdsSavedWork(from)) return { from, to };
  }
  return null;
}

/**
 * Every path that names a folder: as given, and as the disk resolves it
 * where a link lies on the way. The app stores its paths as it named them;
 * git may have stored the resolved one.
 */
export function pathsOf(dir: string): string[] {
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // Only the path as given.
  }
  return real === dir ? [dir] : [dir, real];
}

/**
 * The grants an agent of this work folder may name: its own, and, once the
 * one-time move brought its data folder over from an older one, the older
 * folder's, as named and as the disk resolves it (`pathsOf`).
 */
export function workerGrantPaths(dataDir: string): string[] {
  const from = readMoveRecord(dirname(dataDir))?.from;
  return [
    join(dataDir, "home.json"),
    ...(from ? pathsOf(from).map((older) => join(older, basename(dataDir), "home.json")) : []),
  ];
}
