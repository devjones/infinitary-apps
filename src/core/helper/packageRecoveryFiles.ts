import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SETTING_PREFIXES } from "@shared/envSettings";
import { z } from "zod";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import { PACKAGE_TYPE_FILE, shellWord } from "../update/linuxInstall";
import { runAgentEnv, type Service, serviceUnit } from "./background";
import { disposalBackupIdentity, setAsidePath } from "./backupPreparation";
import { appLauncher } from "./launcher";
import { legacyPackageLauncher } from "./legacyPackageLauncher";
import { unitEnvironment } from "./serviceLifecycle";
import { safeWorkerUnitEffects } from "./systemdRoute";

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
  return workerUnitTextBelongsToFolder(dataDir, readFileSync(unit, "utf8"));
}

export function workerFolderRoute(dataDir: string): string {
  return packageUnitRoute(
    serviceUnit({ dataDir, launcher: { executable: "", args: [] }, env: {} }),
  );
}

const workFolderKeys = SETTING_PREFIXES.map((prefix) => `${prefix}HELPER_DATA_DIR`);
// i18n-exempt: match unit assignments that can relocate the work folder despite its condition.
export const workerFolderEnvironment = `^[[:space:]]*Environment[[:space:]]*=(.*[="[:space:]])?(${[...workFolderKeys, "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"].join("|")})=`;
const folderEnvironment = new RegExp(workerFolderEnvironment.replaceAll("[:space:]", "\\s"));

export function ownedWorkerFolderEnvironment(dataDir: string): string[] {
  return workFolderKeys.map((key) => unitEnvironment(key, dataDir));
}

export function workerUnitTextBelongsToFolder(dataDir: string, text: string): boolean {
  const allowed = ownedWorkerFolderEnvironment(dataDir);
  return (
    safeWorkerUnitEffects(text) &&
    packageUnitRoute(text) === workerFolderRoute(dataDir) &&
    text
      .split("\n")
      .every(
        (line) =>
          (!folderEnvironment.test(line) || allowed.includes(line)) &&
          (!/^\s*UnsetEnvironment\s*=/.test(line) || line === "UnsetEnvironment=WAYLAND_DISPLAY"),
      )
  );
}

// i18n-exempt: a package unit has no independent launch hook.
const preStart = "^[[:space:]]*ExecStartPre[[:space:]]*=";
const hasPreStart = new RegExp(preStart.replaceAll("[:space:]", "\\s"));

// i18n-exempt: one exact command, excluding systemd's later output, not displayed text.
const starts = (text: string) => text.split("\n").filter((line) => line.startsWith("ExecStart="));

function packageStart(dataDir: string, launcher: Parameters<typeof serviceUnit>[0]["launcher"]) {
  return starts(serviceUnit({ dataDir, launcher, env: {} }))[0] ?? "";
}

export function unitStartsApp(dataDir: string, unit: string, app: string): boolean {
  if (!unitBelongsToFolder(dataDir, unit)) return false;
  const expected = packageStart(dataDir, { executable: app, args: [] });
  const actual = starts(readFileSync(unit, "utf8"));
  return (
    actual.length === 1 &&
    (actual[0] === expected || actual[0] === expected.replace(/ "--background"$/, ""))
  );
}

const trialUnitRoute = (dataDir: string) => join(dataDir, "app", ".package-trial-start");

/** Keep the exact trial launcher before the installed worker definition changes. */
export function keepPackageTrialStart(
  dataDir: string,
  launcher: Parameters<typeof serviceUnit>[0]["launcher"],
): void {
  writePrivate(trialUnitRoute(dataDir), packageStart(dataDir, launcher));
}

export function packageTrialUnit(
  dataDir: string,
  service: Service,
  app: string,
  systemctl?: string,
): boolean {
  return (
    restoredPackageUnit(dataDir, service.file) || packageTrialApp(dataDir, service, app, systemctl)
  );
}

export function packageTrialApp(
  dataDir: string,
  service: Service,
  app: string,
  systemctl?: string,
): boolean {
  const { file, label } = service;
  if (unitStartsApp(dataDir, file, app) || recordedTrialStart(dataDir, file)) return true;
  const trial = join(dataDir, "app", "trial.json");
  const previous = setAsidePath(dataDir);
  if (
    !systemctl ||
    ![dataDir, dirname(trial), previous].every((path) =>
      lstatSync(path, { throwIfNoEntry: false })?.isDirectory(),
    ) ||
    !lstatSync(trial, { throwIfNoEntry: false })?.isFile() ||
    app !== join(dirname(trial), LINUX_APP_FILE) ||
    !unitBelongsToFolder(dataDir, file)
  )
    return false;
  let saved: { id: string; app: string; previous: string };
  try {
    saved = z
      .strictObject({
        version: z.literal(1),
        id: z.uuid(),
        packageInstaller: z.number().int().positive(),
        app: z.string(),
        previous: z.string(),
      })
      .parse(JSON.parse(readFileSync(trial, "utf8")));
  } catch {
    return false;
  }
  if (saved.app !== app || saved.previous !== previous) return false;
  const restore = packageRestorePairs(dataDir, previous, service);
  if (!restore) return false;
  const text = readFileSync(file, "utf8");
  const command = starts(text);
  const launcher = legacyPackageLauncher({
    trial,
    id: saved.id,
    previous,
    app,
    systemctl,
    label,
    restore,
  });
  const expected = packageStart(dataDir, launcher);
  // i18n-exempt: the historical unit put the entire guard in ExecStart.
  return (
    !text.split("\n").some((line) => hasPreStart.test(line)) &&
    command.length === 1 &&
    (command[0] === expected || command[0] === expected.replace(/ "--background"$/, ""))
  );
}

export function recordedTrialStart(dataDir: string, unit: string): boolean {
  const receipt = trialUnitRoute(dataDir);
  if (
    !lstatSync(dirname(receipt), { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(receipt, { throwIfNoEntry: false })?.isFile() ||
    !unitBelongsToFolder(dataDir, unit)
  )
    return false;
  const actual = starts(readFileSync(unit, "utf8"));
  return actual.length === 1 && actual[0] === readFileSync(receipt, "utf8");
}

export function optionalPackageRestorePairs(dataDir: string, previous: string, service: Service) {
  try {
    return packageRestorePairs(dataDir, previous, service);
  } catch {
    // Removal may keep an unreadable backup and use the verified installed package.
    return null;
  }
}

export function restoredPackageUnit(dataDir: string, unit: string): boolean {
  if (!unitBelongsToFolder(dataDir, unit)) return false;
  // i18n-exempt: legacy units lack the explicit background marker; systemd still owns them.
  const text = readFileSync(unit, "utf8");
  if (text.split("\n").some((line) => hasPreStart.test(line))) return false;
  const start = starts(text);
  const launcher =
    /^ExecStart="(\/(?:[^"\\\n]|\\.)*)" "--ozone-platform=x11" "work" "run"(?: "--background")?$/.exec(
      start.length === 1 ? (start[0] ?? "") : "",
    )?.[1];
  if (!launcher) return false;
  const command = launcher.replace(/\$\$/g, "$").replace(/\\(.)/g, "$1").replace(/%%/g, "%");
  return isWorkerPackageProgram(dataDir, command);
}

function isWorkerPackageProgram(dataDir: string, command: string): boolean {
  try {
    const actual = realpathSync(command);
    const parent = dirname(actual);
    if (actual.startsWith(`${realpathSync(dataDir)}/`)) return false;
    const nixProgram = join(dirname(parent), "lib", "infinitary", "infinitary");
    const program = basename(parent) === "bin" ? nixProgram : actual;
    const resourcesDir = join(dirname(program), "resources");
    const kind = readFileSync(join(resourcesDir, PACKAGE_TYPE_FILE), "utf8").trim();
    if (basename(actual) !== "infinitary" || !["deb", "rpm", "arch", "nix"].includes(kind))
      return false;
    const expected = appLauncher({
      packaged: true,
      platform: "linux",
      execPath: program,
      appDir: "",
      resourcesDir,
      env: {},
      program: true,
      onPath: () => undefined,
    });
    if (realpathSync(expected.executable) !== actual) return false;
    for (const file of [actual, program]) {
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function systemPackagePrograms(): string[] {
  return ["/opt/infinitary/infinitary", "/opt/firstmate-3000/firstmate-3000"].filter((file) => {
    try {
      const resolved = realpathSync(file);
      if (resolved !== "/opt/infinitary/infinitary") return false;
      return [
        "/opt",
        dirname(resolved),
        resolved,
        join(dirname(resolved), "resources"),
        join(dirname(resolved), "resources", PACKAGE_TYPE_FILE),
      ].every((path) => {
        const entry = lstatSync(path);
        return !entry.isSymbolicLink() && entry.uid === 0 && (entry.mode & 0o022) === 0;
      });
    } catch {
      return false;
    }
  });
}

export function removalPackageEntry(
  dataDir: string,
  service: Service,
  savedUnit: string,
  workProgram?: string,
): boolean {
  let saved: Buffer | undefined;
  try {
    if (restoredPackageUnit(dataDir, savedUnit)) saved = readFileSync(savedUnit);
  } catch {
    // An unreadable backup remains in place; it must not prevent installing the local entry.
  }
  if (saved) {
    writePrivate(service.file, saved);
    return true;
  }
  const executable = [workProgram, ...systemPackagePrograms()].find(
    (program): program is string => !!program && isWorkerPackageProgram(dataDir, program),
  );
  if (!executable) return false;
  writePrivate(
    service.file,
    serviceUnit({
      dataDir,
      launcher: { executable, args: [] },
      env: runAgentEnv(service.label, {}),
    }),
  );
  return true;
}

export function guardPackageRemovalUnit(unit: string, blocked: boolean): void {
  const text = readFileSync(unit, "utf8");
  const section = "[Service]\n";
  // i18n-exempt: the first pre-start prevents any later guard or launcher from running.
  const guard = `${section}ExecStartPre=/bin/sh -c "exit 1"\n`;
  const next = blocked
    ? text.includes(guard)
      ? text
      : text.replace(section, guard)
    : text.replace(guard, section);
  if (next !== text) writePrivate(unit, next);
}

export function detachedPackagePair(
  dataDir: string,
  previous: string,
  file: string,
  app: string,
  backupId: string | null | undefined,
): string[] {
  const pairs = packageRestorePairs(dataDir, previous, { file, label: basename(file) });
  const [unit, install] = pairs ?? [];
  if (!unit || !install)
    throw new Error("A package rollback needs its own unit and install record.");
  const q = shellWord;
  const saved = readFileSync(unit.from, "utf8");
  const route = q(packageUnitRoute(saved));
  const prior = q(starts(saved)[0] ?? "");
  const replacement = q(packageStart(dataDir, { executable: app, args: [] }));
  const receipt = q(trialUnitRoute(dataDir));
  const record = q(readFileSync(install.from, "utf8").replace(/\n+$/, ""));
  const receiptParent = q(dirname(trialUnitRoute(dataDir)));
  const backup = q(previous);
  // i18n-exempt: bind the shell to the verified backup directory and both saved files.
  return [
    `id=$(stat -c '%d:%i' ${backup} 2>/dev/null || stat -f '%d:%i' ${backup}) && [ "$id" = ${q(backupId ?? "")} ] && [ ! -L ${backup} ] || exit 1`,
    `unit_route() { [ ! -L "$1" ] && [ -f "$1" ] && [ "$(grep -E '^(ExecCondition|StandardOutput)=' "$1")" = ${route} ]; }`,
    `[ ! -L ${q(unit.from)} ] && [ -f ${q(unit.from)} ] && [ "$(cat ${q(unit.from)})" = ${q(saved.replace(/\n+$/, ""))} ] || exit 1`,
    `start_owned() { actual=$(grep '^ExecStart=' -- "$1") || return 1; grep -Eq ${q(preStart)} -- "$1"; [ "$?" -eq 1 ] || return 1; [ "$actual" = ${prior} ] || [ "$actual" = ${replacement} ] || { [ ! -L ${receiptParent} ] && [ -f ${receipt} ] && [ ! -L ${receipt} ] && [ "$actual" = "$(cat ${receipt})" ]; }; }`,
    `package_restored() { [ ! -L ${q(unit.to)} ] && [ -f ${q(unit.to)} ] && [ "$(cat ${q(unit.to)})" = ${q(saved.replace(/\n+$/, ""))} ]; }`,
    `{ { [ ! -e ${q(unit.to)} ] && [ ! -L ${q(unit.to)} ]; } || { unit_route ${q(unit.to)} && start_owned ${q(unit.to)}; }; } || exit 1`,
    `[ ! -L ${q(install.from)} ] && [ -f ${q(install.from)} ] && [ "$(cat ${q(install.from)})" = ${record} ] || exit 1`,
  ];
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

export function recordedMissingPackageBackup(receipt: string): boolean {
  return (
    !!lstatSync(receipt, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(receipt, "utf8") === "absent"
  );
}

export function verifiedPackageAcceptance(receipt: string, claim: string): boolean {
  return (
    !!lstatSync(receipt, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(receipt).equals(readFileSync(claim))
  );
}
