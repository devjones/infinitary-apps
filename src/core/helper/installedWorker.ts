import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { automaticStartupSchema } from "@shared/devices";
import { z } from "zod";
import { writePrivate } from "../devices/identity";

/** The agent as `installed.json` records it: its label, and the file it is set up by. */
export type Service = { label: string; file: string };

const INSTALLED_FILE = "installed.json";
export const NEXT_LOGIN_APP_NAME = /^infinitary-next-[a-f0-9-]{36}\.AppImage$/;
export const installedSchema = z.strictObject({
  version: z.literal(1),
  service: z.strictObject({ label: z.string().min(1), file: z.string().min(1) }).nullable(),
  /** The copy of Firstmate a command fetched from its home; null when this user runs one already here. */
  app: z.string().min(1).nullable(),
});
export type Installed = Omit<z.infer<typeof installedSchema>, "version">;

/** Kept separately so an older app can still read and remove its installed service. */
const AUTOMATIC_STARTUP_FILE = "automatic-startup.json";
const automaticStartupFileSchema = z.strictObject({
  version: z.literal(1),
  state: automaticStartupSchema,
});

export function readAutomaticStartup(dataDir: string) {
  try {
    return automaticStartupFileSchema.parse(
      JSON.parse(readFileSync(join(dataDir, AUTOMATIC_STARTUP_FILE), "utf8")),
    ).state;
  } catch {
    return undefined;
  }
}

export function writeAutomaticStartup(
  dataDir: string,
  state: z.infer<typeof automaticStartupSchema>,
): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writePrivate(join(dataDir, AUTOMATIC_STARTUP_FILE), `${JSON.stringify({ version: 1, state })}\n`);
}

/** An absent record has no service; an unreadable one does not establish that. */
export function readInstalledStrict(dataDir: string): Installed {
  try {
    const { version: _version, ...installed } = installedSchema.parse(
      JSON.parse(readFileSync(join(dataDir, INSTALLED_FILE), "utf8")),
    );
    return installed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { service: null, app: null };
    throw error;
  }
}

/** What Firstmate set up outside its data folder here, or nothing when it cannot be read. */
export function readInstalled(dataDir: string): Installed {
  try {
    return readInstalledStrict(dataDir);
  } catch {
    return { service: null, app: null };
  }
}

export function writeInstalled(dataDir: string, installed: Installed): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writePrivate(
    join(dataDir, INSTALLED_FILE),
    `${JSON.stringify({ version: 1, ...installed }, null, 2)}\n`,
  );
}

export function forgetInstalled(dataDir: string): void {
  rmSync(join(dataDir, INSTALLED_FILE), { force: true });
  rmSync(join(dataDir, AUTOMATIC_STARTUP_FILE), { force: true });
}
