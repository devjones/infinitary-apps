import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { writePrivate } from "../devices/identity";

function receipt(backup: string): string {
  return `${backup}.preparing`;
}

function identity(path: string): string | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry && !entry.isSymbolicLink() ? `${entry.dev}:${entry.ino}` : null;
}

export function ownsPreparedBackup(backup: string): boolean {
  const record = receipt(backup);
  return (
    !!lstatSync(record, { throwIfNoEntry: false })?.isFile() &&
    identity(backup) === readFileSync(record, "utf8")
  );
}

export function handOffPreparedBackup(backup: string): void {
  if (ownsPreparedBackup(backup)) rmSync(receipt(backup));
}

/** Copy off-path, then publish the exact inode a retry may reclaim before a journal owns it. */
export function prepareBackup(backup: string, copy: (staged: string) => boolean): void {
  if (ownsPreparedBackup(backup)) rmSync(backup, { recursive: true });
  const temp = mkdtempSync(join(dirname(backup), ".infinitary-backup-"));
  const staged = join(temp, "saved");
  try {
    if (lstatSync(backup, { throwIfNoEntry: false }))
      throw new Error("EEXIST: The worker backup path is occupied.");
    if (!copy(staged)) return;
    const entry = identity(staged);
    if (!entry) throw new Error("The prepared worker backup is missing.");
    if (lstatSync(backup, { throwIfNoEntry: false }))
      throw new Error("EEXIST: The worker backup path is occupied.");
    writePrivate(receipt(backup), entry);
    renameSync(staged, backup);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export type RestorePair = { from: string; to: string; copy?: true };

/**
 * Where an update that rewrites the agent, or keeps a copy under another
 * path, sets aside what it replaces until the new copy reached the home:
 * the trial's previous, which ending the trial takes away whole.
 */
export function setAsidePath(dataDir: string): string {
  return join(dataDir, "app", "before-update");
}

/**
 * Sets aside what an update is about to replace, inside `previous`: a file
 * copied (an agent's file, the record), or a copy of the app moved, in
 * order. Answers where each goes back. A path that is not there is skipped,
 * so nothing is put back in its place.
 */
export function setAside(
  previous: string,
  items: readonly { path: string; move?: boolean }[],
): RestorePair[] {
  mkdirSync(dirname(previous), { recursive: true, mode: 0o700 });
  if (!items.some(({ move }) => move)) {
    const pairs: RestorePair[] = [];
    prepareBackup(previous, (stage) => {
      mkdirSync(stage, { mode: 0o700 });
      items.forEach(({ path }, index) => {
        if (!backupSourceExists(path)) return;
        const name = `${index}-${basename(path)}`;
        cpSync(path, join(stage, name), {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
        pairs.push({ from: join(previous, name), to: path, copy: true });
      });
      return pairs.length > 0;
    });
    return pairs;
  }
  mkdirSync(previous, { mode: 0o700 });
  const pairs: RestorePair[] = [];
  items.forEach(({ path, move }, index) => {
    if (!existsSync(path)) return;
    const from = join(previous, `${index}-${basename(path)}`);
    if (move) renameSync(path, from);
    else cpSync(path, from, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    pairs.push({ from, to: path, ...(move ? {} : { copy: true as const }) });
  });
  return pairs;
}

function backupSourceExists(path: string): boolean {
  try {
    return !!lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

export function savedFiles(previous: string, paths: readonly string[]): RestorePair[] {
  return paths.map((to, index) => ({
    from: join(previous, `${index}-${basename(to)}`),
    to,
    copy: true,
  }));
}

/** Puts back at once what `setAside` set aside, for an update that stopped before its trial began. */
export function putBack(pairs: readonly RestorePair[], previous?: string): void {
  for (const { from, to, copy } of pairs) {
    if (!existsSync(from)) continue;
    if (copy) {
      const temp = mkdtempSync(join(dirname(to), ".infinitary-restore-"));
      const staged = join(temp, basename(to));
      try {
        cpSync(from, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        const current = lstatSync(to, { throwIfNoEntry: false });
        if ((!current || current.isFile()) && lstatSync(staged).isFile()) {
          renameSync(staged, to);
          continue;
        }
        const displaced = join(temp, "displaced");
        if (existsSync(to)) renameSync(to, displaced);
        try {
          renameSync(staged, to);
        } catch (error) {
          if (existsSync(displaced)) renameSync(displaced, to);
          throw error;
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    } else {
      rmSync(to, { recursive: true, force: true });
      renameSync(from, to);
    }
  }
  if (previous) rmSync(previous, { recursive: true, force: true });
}
