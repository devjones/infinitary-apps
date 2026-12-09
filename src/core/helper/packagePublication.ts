import { lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export function packagePublication(previous: string): string {
  return join(previous, "published-app");
}

export function packagePublicationIdentity(
  previous: string | null,
  app: string,
  legacyTrial?: string,
): string | null {
  const entry = lstatSync(app, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isFile() || lstatSync(dirname(app)).isSymbolicLink()) return null;
  const actual = `${entry.dev}:${entry.ino}`;
  try {
    if (previous !== null) {
      const file = packagePublication(previous);
      if (!lstatSync(file).isFile()) return null;
      return readFileSync(file, "utf8") === actual ? actual : null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // The old writer published the canonical AppImage before writing the trial record.
  return legacyTrial && entry.ctimeNs < lstatSync(legacyTrial, { bigint: true }).mtimeNs
    ? actual
    : null;
}

export function discardPackagePublication(
  previous: string,
  app: string,
  legacyTrial?: string,
): void {
  if (packagePublicationIdentity(previous, app, legacyTrial)) rmSync(app, { force: true });
}
