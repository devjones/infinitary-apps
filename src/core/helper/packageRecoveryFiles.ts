import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { writePrivate } from "../devices/identity";
import { disposalBackupIdentity, type Service, serviceUnit } from "./background";

export function packageRestorePairs(dataDir: string, previous: string, service: Service) {
  const pairs = [service.file, join(dataDir, "installed.json")].map((to, index) => ({
    from: join(previous, `${index}-${basename(to)}`),
    to,
    copy: true as const,
  }));
  const [definition, installed] = pairs;
  if (
    !definition ||
    !installed ||
    pairs.some(({ from }) => !lstatSync(from, { throwIfNoEntry: false })?.isFile())
  )
    return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(installed.from, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const prior = z
    .object({
      version: z.literal(1),
      app: z.null(),
      service: z.object({
        label: z.string(),
        file: z.string(),
      }),
    })
    .safeParse(value);
  return prior.success &&
    prior.data.service.file === service.file &&
    prior.data.service.label === service.label &&
    restoredPackageUnit(dataDir, definition.from)
    ? pairs
    : null;
}

// i18n-exempt: systemd directives, not text shown to a person.
export function packageUnitRoute(text: string): string {
  return text
    .split("\n")
    .filter((line) => /^(ExecCondition|StandardOutput)=/.test(line))
    .join("\n");
}

export function unitBelongsToFolder(dataDir: string, unit: string): boolean {
  if (!lstatSync(unit, { throwIfNoEntry: false })?.isFile()) return false;
  return (
    packageUnitRoute(readFileSync(unit, "utf8")) ===
    packageUnitRoute(
      serviceUnit({
        dataDir,
        launcher: { executable: "", args: [] },
        env: {},
      }),
    )
  );
}

export function restoredPackageUnit(
  dataDir: string,
  unit: string,
  requireExecutable = false,
): boolean {
  if (!unitBelongsToFolder(dataDir, unit)) return false;
  // i18n-exempt: the direct installed package launcher, not a shell or the trial AppImage.
  const launcher =
    /^ExecStart="(\/(?:[^"\\\n]|\\.)*\/infinitary)" "--ozone-platform=x11" "work" "run" "--background"$/m.exec(
      readFileSync(unit, "utf8"),
    )?.[1];
  if (!launcher || !requireExecutable) return !!launcher;
  try {
    accessSync(
      launcher.replace(/\$\$/g, "$").replace(/\\(.)/g, "$1").replace(/%%/g, "%"),
      constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

export function packageBackupCanBeDisposed(
  dataDir: string,
  previous: string,
  receipt: string,
  verified: boolean,
): boolean {
  const identity = disposalBackupIdentity(dataDir, previous);
  try {
    if (!lstatSync(receipt).isFile()) return false;
    return identity === null || readFileSync(receipt, "utf8").trim() === identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!identity) return true;
  if (!verified) return false;
  writePrivate(receipt, identity);
  return true;
}
