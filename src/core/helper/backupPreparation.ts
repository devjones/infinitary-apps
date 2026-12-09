import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { writePrivate } from "../devices/identity";

function receipt(backup: string): string {
  return `${backup}.preparing`;
}

function identity(path: string): string | null {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry && !entry.isSymbolicLink() ? `${entry.dev}:${entry.ino}` : null;
}

const preparation = z.strictObject({
  stage: z.string().regex(/^\.infinitary-backup-[a-zA-Z0-9]{6}$/),
  stageIdentity: z.string(),
  receiptIdentity: z.string(),
});

function readPreparation(backup: string) {
  const record = receipt(backup);
  if (!lstatSync(record, { throwIfNoEntry: false })?.isFile()) return null;
  try {
    const parsed = preparation.safeParse(JSON.parse(readFileSync(record, "utf8")));
    if (!parsed.success || identity(record) !== parsed.data.receiptIdentity) return null;
    const stage = join(dirname(backup), parsed.data.stage);
    const marker = join(stage, "publishing");
    const ownStage = identity(stage) === parsed.data.stageIdentity;
    return {
      ...parsed.data,
      stage,
      ownStage,
      published:
        ownStage && lstatSync(marker, { throwIfNoEntry: false })?.isFile()
          ? readFileSync(marker, "utf8")
          : null,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function canPrepareBackup(backup: string): boolean {
  const found = readPreparation(backup);
  const occupied = lstatSync(backup, { throwIfNoEntry: false });
  if (occupied && (!found?.published || identity(backup) !== found.published)) return false;
  return !!found || !lstatSync(receipt(backup), { throwIfNoEntry: false });
}

function stopPreparing(backup: string, found: NonNullable<ReturnType<typeof readPreparation>>) {
  if (found.ownStage && identity(found.stage) === found.stageIdentity)
    rmSync(found.stage, { recursive: true });
  if (identity(receipt(backup)) === found.receiptIdentity) rmSync(receipt(backup));
}

export function handOffPreparedBackup(backup: string): void {
  try {
    const found = readPreparation(backup);
    if (found?.published && identity(backup) === found.published) stopPreparing(backup, found);
  } catch {
    // The trial or recovery journal already owns the backup. A receipt failure cannot undo that commit.
  }
}

/** Claim the staging folder before copying, and the prepared file before publishing it. */
export function prepareBackup(backup: string, copy: (staged: string) => boolean): void {
  const found = readPreparation(backup);
  if (found?.published && identity(backup) === found.published) rmSync(backup, { recursive: true });
  if (found) stopPreparing(backup, found);
  if ([backup, receipt(backup)].some((path) => lstatSync(path, { throwIfNoEntry: false })))
    throw new Error("EEXIST: The worker backup path is occupied.");
  const temp = mkdtempSync(join(dirname(backup), ".infinitary-backup-"));
  const staged = join(temp, "saved");
  const record = join(temp, "receipt");
  let published = false;
  try {
    writeFileSync(record, "", { mode: 0o600, flag: "wx" });
    const saved = {
      stage: basename(temp),
      stageIdentity: identity(temp),
      receiptIdentity: identity(record),
    };
    writeFileSync(record, JSON.stringify(saved));
    linkSync(record, receipt(backup));
    if (!copy(staged)) return;
    const entry = identity(staged);
    if (!entry) throw new Error("The prepared worker backup is missing.");
    if (lstatSync(backup, { throwIfNoEntry: false }))
      throw new Error("EEXIST: The worker backup path is occupied.");
    writePrivate(join(temp, "publishing"), entry);
    renameSync(staged, backup);
    published = true;
  } finally {
    if (!published) {
      if (identity(record) && identity(record) === identity(receipt(backup)))
        rmSync(receipt(backup));
      rmSync(temp, { recursive: true, force: true });
    }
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
 * copied (an agent's file, the record or the app), in order. Answers where each goes back. A path that is not there is skipped,
 * so nothing is put back in its place.
 */
export function setAside(previous: string, items: readonly { path: string }[]): RestorePair[] {
  mkdirSync(dirname(previous), { recursive: true, mode: 0o700 });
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

export function disposalBackupIdentity(dataDir: string, previous: string | null): string | null {
  if (!previous) return null;
  if (
    (previous !== setAsidePath(dataDir) &&
      (dirname(previous) !== dataDir || !/^\.rejoin-[a-zA-Z0-9]{6}$/.test(basename(previous)))) ||
    lstatSync(dataDir).isSymbolicLink() ||
    lstatSync(dirname(previous), { throwIfNoEntry: false })?.isSymbolicLink()
  )
    throw new Error("The disposal backup is outside the work folder.");
  const stat = lstatSync(previous, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("The disposal backup is not a directory.");
  return stat ? `${stat.dev}:${stat.ino}` : null;
}
