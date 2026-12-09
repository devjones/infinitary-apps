import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spellingOfMacApp, workLabelOf, workLabels } from "@shared/codeNames";
import { UPDATE_RETURN_MS } from "@shared/workUpdate";
import { z } from "zod";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { shellWord } from "../devices/shellWord";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { isProfileRetired } from "../storage/retiredProfile";
import {
  type BackgroundContext,
  backgroundService,
  disposalBackupIdentity,
  readInstalled,
  readInstalledStrict,
  type Service,
  serviceLabel,
  writeInstalled,
} from "./background";
import {
  handOffPreparedBackup,
  putBack,
  type RestorePair,
  savedFiles,
  setAsidePath,
} from "./backupPreparation";
import { bootedAt, holderAlive } from "./lock";
import {
  discardPackagePublication,
  packagePublication,
  packagePublicationIdentity,
} from "./packagePublication";
import {
  detachedPackagePair,
  guardPackageRemovalUnit,
  optionalPackageRestorePairs,
  packageBackupCanBeDisposed,
  packageRestorePairs,
  packageTrialApp,
  packageTrialUnit,
  recordedMissingPackageBackup,
  removalPackageEntry,
  restoredPackageUnit,
  unitBelongsToFolder,
  verifiedPackageAcceptance,
} from "./packageRecoveryFiles";
import {
  type Launcher,
  ownLoginLink,
  plistString,
  systemdActivity,
  unitWord,
  wantedBy,
} from "./serviceLifecycle";
import {
  workerMaintenanceActive,
  workerMaintenanceClaim,
  workerRecoveryPath,
  workerRecoveryPending,
} from "./workerMaintenance";
import { acknowledgeWorkerDefinition, ownsPackageWriteSlot } from "./workerService";
import {
  shellUnitSlot,
  shellWatcherFolderLock,
  systemdShellOwner,
  withoutUnowedRestart,
} from "./workerWatcher";

/**
 * A copy that does not start (docs/helper.md, "A copy that does not start").
 * An update over the connection keeps the copy it replaces beside the new
 * one (`<app>.previous`) and writes a trial (`app/trial.json`). The new
 * copy's run ends the trial the first time it reaches the home: the
 * previous copy goes. Should it not reach the home within the update's
 * wait (`UPDATE_RETURN_MS`) - it exits at start, or starts and never
 * connects - a watcher the old run left behind puts the previous copy back
 * at the same path, keeps what failed (`app/went-back.json`) and has the
 * service manager start the background again, now from the previous copy.
 * That run's hello tells the home that the copy it sent did not start here,
 * once: the home names its own version, the one it sent.
 *
 * A Mac's first update, an update across the rename and an update over
 * Remote Login rewrite more than the copy: they set aside what they replace
 * (`setAside`, in `app/before-update`) and the watcher puts each thing back,
 * takes away what the new copy set up and has the service manager read the
 * agent anew (`TrialRestore`).
 *
 * The watcher and helper claim the same unique file by rename. The record
 * still signals an active trial until restoration has finished.
 */

const TRIAL_FILE = "trial.json";
const WENT_BACK_FILE = "went-back.json";
const PREVIOUS = ".previous";

const restoreSchema = z.strictObject({
  restore: z.array(
    z.strictObject({ from: z.string(), to: z.string(), copy: z.literal(true).optional() }),
  ),
  remove: z.array(z.string()),
});
const macPlanSchema = z.strictObject({
  due: z.number().int(),
  enrollment: z.string(),
  prior: z.string(),
  installedApp: z.string().nullable(),
  replacement: z.string().optional(),
  resumePrior: z.boolean().optional(),
  files: restoreSchema,
});
type MacPlan = z.infer<typeof macPlanSchema>;
const linuxPlanSchema = macPlanSchema
  .pick({ due: true, enrollment: true, prior: true, replacement: true, resumePrior: true })
  .extend({
    switchingBy: z.number().int().positive().optional(),
    login: z.boolean().optional(),
  });
type LinuxPlan = z.infer<typeof linuxPlanSchema>;

const trialSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid().optional(),
  packageInstaller: z.number().int().positive().optional(),
  /** The copy the background starts: the new one while the trial lasts. */
  app: z.string().min(1),
  /** The copy it replaced, kept until the new one reached the home. */
  previous: z.string().min(1),
});
type Trial = z.infer<typeof trialSchema>;

export { putBack, setAside, setAsidePath } from "./backupPreparation";

export function previousOf(app: string): string {
  return `${app}${PREVIOUS}`;
}

/** Where the trial is written: gone once the new copy reached the home, or the watcher went back. */
export function trialPathOf(dataDir: string): string {
  return trialPath(dataDir);
}

export function trialInProgress(
  dataDir: string,
  holdsMaintenance = false,
  ownsRecovery = false,
): boolean {
  const path = trialPath(dataDir);
  return (
    (!ownsRecovery && workerRecoveryPending(dataDir)) ||
    (!holdsMaintenance && workerMaintenanceActive(dataDir)) ||
    existsSync(path) ||
    existsSync(`${path}.going`) ||
    existsSync(`${path}.ending`)
  );
}

/** A staged install may only write against the installation it read before fetching. */
export function workerInstallRevision(dataDir: string): string {
  const grant = new JoinedHome(dataDir, () => {}).read()?.grant;
  const revision = [join(dataDir, "installed.json"), join(dataDir, "app"), trialPath(dataDir)]
    .map((path) => {
      try {
        const entry = statSync(path, { bigint: true });
        return `${entry.ino}:${entry.mtimeNs}:${entry.ctimeNs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "";
      }
    })
    .join("/");
  return createHash("sha256")
    .update(JSON.stringify([revision, grant?.homeKey ?? null, grant?.deviceId ?? null]))
    .digest("hex");
}

class WorkerInstallBusyError extends Error {}

export function claimWorkerInstall(
  dataDir: string,
  revision: string,
  deferred = false,
): () => void {
  const release = workerMaintenanceClaim(dataDir);
  if (!release) throw new WorkerInstallBusyError("Another worker maintenance operation is active.");
  try {
    if (
      (!deferred && trialInProgress(dataDir, true)) ||
      workerRecoveryPending(dataDir) ||
      workerInstallRevision(dataDir) !== revision
    )
      throw new Error("The installed worker changed before this update could continue.");
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export async function waitForWorkerInstall(
  dataDir: string,
  revision: string,
  deferred = false,
): Promise<() => void> {
  for (;;) {
    try {
      return claimWorkerInstall(dataDir, revision, deferred);
    } catch (error) {
      if (
        !(error instanceof WorkerInstallBusyError) ||
        isProfileRetired(dirname(dataDir)) ||
        workerInstallRevision(dataDir) !== revision
      )
        throw error;
      await delay(100);
    }
  }
}

export function deferWorkerInstall(
  dataDir: string,
  work: () => Promise<void>,
): () => Promise<void> {
  const revision = workerInstallRevision(dataDir);
  return async () => {
    const release = await waitForWorkerInstall(dataDir, revision, true);
    try {
      await work();
    } finally {
      release();
    }
  };
}

function trialPath(dataDir: string): string {
  return join(dataDir, "app", TRIAL_FILE);
}

function wentBackPath(dataDir: string): string {
  return join(dataDir, "app", WENT_BACK_FILE);
}

function claimPath(path: string, trial: Trial | null): string {
  return trial?.id ? `${path}.${trial.id}` : path;
}

function watcherLock(dataDir: string, claim: string): string {
  return join(dataDir, `${basename(claim)}.watch`);
}

function readTrial(path: string): Trial {
  return trialSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function beginTrial(
  dataDir: string,
  app: string,
  previous = previousOf(app),
  packageInstaller?: number,
  holdsMaintenance = false,
  ownsRecovery = false,
  mac?: MacPlan,
  linux?: LinuxPlan,
): void {
  if (trialInProgress(dataDir, holdsMaintenance, ownsRecovery))
    throw new Error("An update is already on trial.");
  const trial: Trial = { version: 1, id: randomUUID(), app, previous, packageInstaller };
  const path = trialPath(dataDir);
  const claim = claimPath(path, trial);
  const text = `${JSON.stringify(trial, null, 2)}\n`;
  try {
    if (mac) writePrivate(`${claim}.mac`, `${JSON.stringify(mac)}\n`);
    if (linux) writePrivate(`${claim}.linux`, `${JSON.stringify(linux)}\n`);
    writePrivate(claim, text);
    writePrivate(path, text);
  } catch (error) {
    rmSync(claim, { force: true });
    if (mac) rmSync(`${claim}.mac`, { force: true });
    if (linux) rmSync(`${claim}.linux`, { force: true });
    throw error;
  }
  handOffPreparedBackup(previous);
}

/** Once reserved, the switch keeps the claim until its last write or the installer exits. */
export function reservePackageSwitch(dataDir: string): () => void {
  const path = trialPath(dataDir);
  const claim = claimPath(path, readTrial(path));
  const switching = `${claim}.switching`;
  renameSync(claim, switching);
  return () => renameSync(switching, claim);
}

function takeTrial(
  dataDir: string,
  finish?: (trial: Trial) => void,
  ownsSwitch = false,
): "ended" | "restoring" | "none" {
  const path = trialPath(dataDir);
  const record = existsSync(path) ? path : `${path}.ending`;
  if (!existsSync(record)) return existsSync(`${path}.going`) ? "restoring" : "none";
  let trial: Trial | null = null;
  try {
    trial = readTrial(record);
  } catch {
    // A record that predates the claim, or is unreadable, uses the record itself.
  }
  if (trial && finish && !trial.id && !ownedLegacyBackup(dataDir, trial)) return "restoring";
  const claim = claimPath(path, trial);
  const ending = `${claim}.ending`;
  const accepted = `${claim}.accepted`;
  const committed = trial?.packageInstaller && verifiedPackageAcceptance(accepted, record);
  try {
    if (!committed) renameSync(claim, ending);
  } catch {
    if (!existsSync(ending)) {
      if (!ownsSwitch) return "restoring";
      try {
        renameSync(`${claim}.switching`, ending);
      } catch {
        return "restoring";
      }
    }
  }
  if (trial) finish?.(trial);
  rmSync(path, { force: true });
  rmSync(ending, { force: true });
  if (committed) rmSync(accepted, { force: true });
  rmSync(`${claim}.mac`, { force: true });
  rmSync(`${claim}.linux`, { force: true });
  rmSync(watcherLock(dataDir, claim), { force: true });
  return "ended";
}

/** A synchronous rollback owns the trial but still needs its backup. */
export function disarmTrial(dataDir: string, ownsSwitch = false): boolean {
  return takeTrial(dataDir, undefined, ownsSwitch) !== "restoring";
}

export function disarmJournalTrial(
  dataDir: string,
  previous: string | null,
  app: string | null,
): boolean {
  const path = trialPath(dataDir);
  const trial = readTrial(path);
  const claim = claimPath(path, trial);
  if (!matchesJournalTrial(dataDir, trial, previous, app)) return false;
  return disarmTrial(dataDir, existsSync(`${claim}.linux`));
}

function matchesJournalTrial(
  dataDir: string,
  trial: Trial,
  previous: string | null,
  app: string | null,
): boolean {
  return (
    !trial.packageInstaller &&
    previous === setAsidePath(dataDir) &&
    trial.previous === previous &&
    trial.app === app
  );
}

export function cancelJournalTrialForRemoval(
  dataDir: string,
  previous: string | null,
  app: string | null,
): boolean {
  const path = trialPath(dataDir);
  if (!existsSync(path)) return cancelTrialForRemoval(dataDir);
  const trial = readTrial(path);
  if (!matchesJournalTrial(dataDir, trial, previous, app)) {
    if (previous && trial.previous === previous) return false;
    return cancelTrialForRemoval(dataDir);
  }
  const claim = claimPath(path, trial);
  const switching = `${claim}.switching`;
  const mayOwnSwitch = existsSync(switching);
  if (mayOwnSwitch) {
    const plan = linuxPlanSchema.parse(JSON.parse(readFileSync(`${claim}.linux`, "utf8")));
    // While the journal exists the watcher cannot take an abandoned switching claim.
    if (!plan.switchingBy || holderAlive(switching, plan.switchingBy)) return false;
  }
  if (!disarmTrial(dataDir, mayOwnSwitch)) return false;
  forgetWentBack(dataDir);
  return true;
}

function ownedLegacyBackup(dataDir: string, trial: Trial): boolean {
  const appDir = join(dataDir, "app");
  const isApp = dirname(trial.app) === appDir && /\.(?:app|AppImage)$/.test(basename(trial.app));
  const isSource =
    dirname(trial.app) === join(dataDir, "source") &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(basename(trial.app));
  const installed = readInstalledStrict(dataDir);
  let matches = isApp && installed.app === trial.app;
  if (isSource && installed.service) {
    const text = readFileSync(installed.service.file, "utf8");
    matches = installed.service.file.endsWith(".service")
      ? text
          .split("\n")
          .some(
            (line) => line.startsWith("ExecStart=") && line.includes(` ${unitWord(trial.app)} `),
          )
      : Boolean(
          text
            .match(/<key>ProgramArguments<\/key>[\s\S]*?<\/array>/)?.[0]
            .includes(`<string>${plistString(trial.app)}</string>`),
        );
  }
  return (
    matches &&
    (trial.previous === setAsidePath(dataDir) ||
      (isApp && trial.previous === previousOf(trial.app))) &&
    ![dataDir, dirname(trial.app), trial.app, dirname(trial.previous), trial.previous].some(
      (file) => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(),
    )
  );
}

function discardBackup(trial: Trial): void {
  rmSync(trial.previous, { recursive: true, force: true });
}

function packageWatcherUnit(trial: Trial): string {
  return `infinitary-update-${trial.id}.service`;
}

/** The package can start after its unit was restored but before the watcher finished. */
export function packageRollbackWatcher(dataDir: string): string | undefined {
  const path = trialPath(dataDir);
  if (!existsSync(path)) return;
  const trial = readTrial(path);
  const claim = claimPath(path, trial);
  if (
    trial.packageInstaller &&
    (existsSync(`${claim}.going`) ||
      existsSync(`${claim}.restored`) ||
      existsSync(`${claim}.ending`))
  )
    return packageWatcherUnit(trial);
}

export function packageRecoveryPending(dataDir: string): boolean {
  const path = trialPath(dataDir);
  try {
    return !!readTrial(path).packageInstaller;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function packageWatcherStopped(
  context: BackgroundContext | null,
  trial: Trial,
): Promise<boolean> {
  if (!context || !("systemctl" in context)) return false;
  const read = await context.systemctl([
    "--user",
    "show",
    "--property=ActiveState",
    "--value",
    packageWatcherUnit(trial),
  ]);
  return read.ok && systemdActivity(read.output) === "stopped";
}

/** Local disk and manager recovery only; callers hold the work folder. */
export async function recoverRunningPackageTrial(
  context: BackgroundContext,
  stillRunning: () => boolean = () => true,
): Promise<void> {
  if (!("systemctl" in context) || !packageRecoveryPending(context.dataDir)) return;
  const { dataDir } = context;
  const trial = readTrial(trialPath(dataDir));
  if (!packageTrialPathsAreOwned(dataDir, trial)) return;
  const recorded = readInstalledStrict(dataDir).service;
  const service =
    recorded ??
    workLabels(context.flavor)
      .map((label) => backgroundService(context, label))
      .find((candidate) => packageRestorePairs(dataDir, trial.previous, candidate));
  if (!service || !isPackageService(context, service)) return;
  const watcher = packageRollbackWatcher(dataDir);
  if ((watcher && !(await packageWatcherStopped(context, trial))) || !stillRunning()) return;
  await recoverPackageTrial(context, service.file, !!watcher);
}

function isPackageService(context: BackgroundContext, service: Service): boolean {
  return workLabels(context.flavor).some((label) => {
    const expected = backgroundService(context, label);
    return expected.file === service.file && expected.label === service.label;
  });
}

export function ownsPackageRemovalService(
  dataDir: string,
  background: BackgroundContext | null,
  service: Service | null,
  allowAbsent = false,
): boolean {
  if (!service?.file.endsWith(".service")) return true;
  return (
    (!background || isPackageService(background, service)) &&
    ((allowAbsent && !lstatSync(service.file, { throwIfNoEntry: false })) ||
      unitBelongsToFolder(dataDir, service.file))
  );
}

/** A missing record is manual only when no package trial requires an installed service. */
export function workerRemovalInstall(
  dataDir: string,
  background: BackgroundContext | null,
  readOnly = false,
) {
  const installed = readInstalledStrict(dataDir);
  const path = join(dataDir, "installed.json");
  if (installed.service || !packageRecoveryPending(dataDir)) return installed;
  if (lstatSync(path, { throwIfNoEntry: false }) || !background || !("systemctl" in background))
    return null;
  const trial = readTrial(trialPath(dataDir));
  if (!packageTrialPathsAreOwned(dataDir, trial)) return null;
  const matching = workLabels(background.flavor)
    .map((label) => backgroundService(background, label))
    .filter(
      (service) =>
        packageTrialUnit(dataDir, service, trial.app, background.systemctl.program) &&
        !!packageRestorePairs(dataDir, trial.previous, service),
    );
  const [service] = matching;
  if (matching.length !== 1 || !service) return null;
  const recovered = {
    service,
    app: packageTrialApp(dataDir, service, trial.app, background.systemctl.program)
      ? trial.app
      : null,
  };
  if (!readOnly) writeInstalled(dataDir, recovered);
  return recovered;
}

function packageTrialPathsAreOwned(dataDir: string, trial: Trial): boolean {
  return (
    trial.app === join(dataDir, "app", LINUX_APP_FILE) &&
    trial.previous === setAsidePath(dataDir) &&
    ![dataDir, dirname(trial.app), trial.previous].some((file) =>
      lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(),
    )
  );
}

function packageDisposalFile(dataDir: string, trial: Trial): string {
  return `${claimPath(trialPath(dataDir), trial)}.disposal`;
}

function canDisposePackage(dataDir: string, trial: Trial, verified: boolean): boolean {
  return packageBackupCanBeDisposed(
    dataDir,
    trial.previous,
    packageDisposalFile(dataDir, trial),
    verified,
  );
}

function legacyPackageRestoreStarted(dataDir: string, trial: Trial, unit: string): boolean {
  if (readInstalledStrict(dataDir).app !== trial.app) return true;
  const prior = join(trial.previous, `0-${basename(unit)}`);
  return existsSync(prior) && readFileSync(prior).equals(readFileSync(unit));
}

/** A restarted package holds the worker lock: its prior installer cannot still write. */
export async function recoverPackageTrial(
  context: Extract<BackgroundContext, { systemctl: unknown }>,
  unit: string,
  abandonedRollback = false,
  installerOwnsSwitch = false,
): Promise<boolean> {
  const { dataDir } = context;
  const release = installerOwnsSwitch ? () => {} : workerMaintenanceClaim(dataDir);
  if (!release) return false;
  try {
    const path = trialPath(dataDir);
    if (!existsSync(path)) return false;
    const trial = readTrial(path);
    if (!trial.packageInstaller) return false;
    if (!packageTrialPathsAreOwned(dataDir, trial)) return false;
    const installed = readInstalledStrict(dataDir);
    const service = installed.service ?? { file: unit, label: basename(unit) };
    const claim = claimPath(path, trial);
    const going = `${claim}.going`;
    const restored = `${claim}.restored`;
    const ending = `${claim}.ending`;
    const definition = lstatSync(unit, { throwIfNoEntry: false });
    if (
      service.file !== unit ||
      (installed.app !== null && installed.app !== trial.app) ||
      [dirname(unit), join(dataDir, "installed.json")].some((file) =>
        lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(),
      ) ||
      (definition
        ? !packageTrialUnit(dataDir, service, trial.app, context.systemctl.program)
        : !abandonedRollback)
    )
      return false;
    const backup = lstatSync(trial.previous, { throwIfNoEntry: false });
    const pairs = packageRestorePairs(dataDir, trial.previous, service);
    if (!(await ownsPackageWriteSlot(context, service, trial.app, pairs))) return false;
    const reload = () => acknowledgeWorkerDefinition(context, service, true);
    if (existsSync(restored)) {
      if (
        !installed.service ||
        installed.app !== null ||
        !restoredPackageUnit(dataDir, unit) ||
        !canDisposePackage(dataDir, trial, !!pairs)
      )
        return false;
      finishPackageRollback(path, trial, existsSync(ending) ? ending : going, restored);
      return true;
    }
    const disposal = packageDisposalFile(dataDir, trial);
    if (
      abandonedRollback &&
      installed.app === null &&
      existsSync(ending) &&
      (!backup || recordedMissingPackageBackup(disposal))
    ) {
      // The old writer finished restoring both files before removing its backup.
      if (!installed.service || !restoredPackageUnit(dataDir, unit)) return false;
      if (!backup && !existsSync(disposal)) writePrivate(disposal, "absent");
      const publication = packagePublicationIdentity(null, trial.app, path);
      if (!(await reload()) || !restoredPackageUnit(dataDir, unit)) return false;
      if (publication && publication === packagePublicationIdentity(null, trial.app, path))
        rmSync(trial.app, { force: true });
      finishPackageRollback(path, trial, ending, restored, false);
      return true;
    }
    if (!pairs) return false;
    const ownsBackup = disposalBackupIdentity(dataDir, trial.previous);
    if (!ownsBackup || !canDisposePackage(dataDir, trial, true)) return false;
    if (existsSync(going)) {
      if (!abandonedRollback) return false;
    } else {
      // An older rollback used the acceptance claim. Before it restores anything,
      // that record is indistinguishable from interrupted acceptance.
      const available = [claim, `${claim}.switching`];
      if (
        abandonedRollback &&
        existsSync(ending) &&
        legacyPackageRestoreStarted(dataDir, trial, unit)
      )
        available.push(ending);
      const owned = available.find((at) => existsSync(at));
      if (!owned) return false;
      try {
        renameSync(owned, going);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    // Write before restoring installed.json; a later retry may see the old null app.
    if (!installerOwnsSwitch && installed.app === trial.app)
      writePrivate(wentBackPath(dataDir), readFileSync(going));
    putBack(pairs);
    if (!(await reload()) || !restoredPackageUnit(dataDir, unit))
      throw new Error(
        "The package unit is back on disk, but systemd could not reload its restored route.",
      );
    if (
      disposalBackupIdentity(dataDir, trial.previous) !== ownsBackup ||
      !canDisposePackage(dataDir, trial, false)
    )
      return false;
    // A manager still using the trial unit must not lose its executable.
    discardPackagePublication(trial.previous, trial.app, path);
    writePrivate(restored, "");
    finishPackageRollback(path, trial, going, restored);
    return true;
  } finally {
    release();
  }
}

function finishPackageRollback(
  path: string,
  trial: Trial,
  ending: string,
  restored: string,
  dispose = true,
): void {
  if (dispose) discardBackup(trial);
  rmSync(path, { force: true });
  rmSync(ending, { force: true });
  rmSync(`${restored.slice(0, -".restored".length)}.going`, { force: true });
  rmSync(restored, { force: true });
  rmSync(packageDisposalFile(dirname(dirname(path)), trial), { force: true });
}

function acceptingTrial(path: string): Trial | undefined {
  try {
    return readTrial(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    const legacy = readTrial(`${path}.ending`);
    // A v1 trial with its own claim always retains the canonical record during acceptance.
    return legacy.id === undefined ? legacy : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function trialIdentity(dataDir: string): string | undefined {
  const trial = acceptingTrial(trialPath(dataDir));
  return trial && (trial.id ?? "legacy");
}

export function finishTrialAcceptance(
  dataDir: string,
  identity: string,
  alreadyAccepted = false,
): "done" | "busy" | "gone" {
  const release = workerMaintenanceClaim(dataDir);
  if (!release) return "busy";
  try {
    const path = trialPath(dataDir);
    const trial = acceptingTrial(path);
    if (!trial || (trial.id ?? "legacy") !== identity) return "gone";
    if (workerRecoveryPending(dataDir) || (!trial.id && !ownedLegacyBackup(dataDir, trial)))
      return "busy";
    const ending = `${claimPath(path, trial)}.ending`;
    if (trial.packageInstaller) {
      if (!packageTrialPathsAreOwned(dataDir, trial)) return "gone";
      const { app, service } = readInstalledStrict(dataDir);
      if (
        !service ||
        app !== trial.app ||
        !unitBelongsToFolder(dataDir, service.file) ||
        (existsSync(ending) && legacyPackageRestoreStarted(dataDir, trial, service.file))
      )
        return "gone";
    }
    if (trial.packageInstaller) {
      const claim = claimPath(path, trial);
      const receipt = `${claim}.accepted`;
      if (!verifiedPackageAcceptance(receipt, path)) {
        if (alreadyAccepted || existsSync(receipt)) return "gone";
        try {
          renameSync(existsSync(ending) ? ending : claim, receipt);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
          throw error;
        }
      }
    } else if (alreadyAccepted && !existsSync(ending)) return "gone";
    const accepted = takeTrial(dataDir, (record) => {
      if (record.packageInstaller) {
        const { service } = readInstalledStrict(dataDir);
        if (
          !service ||
          !canDisposePackage(
            dataDir,
            record,
            !!packageRestorePairs(dataDir, record.previous, service),
          )
        )
          throw new Error("The accepted package backup is not owned by this installation.");
      }
      discardBackup(record);
    });
    if (accepted === "ended" && trial.packageInstaller)
      rmSync(packageDisposalFile(dataDir, trial), { force: true });
    return accepted === "ended" ? "done" : "gone";
  } finally {
    release();
  }
}

export function endTrial(dataDir: string): boolean {
  const identity = trialIdentity(dataDir);
  return !!identity && finishTrialAcceptance(dataDir, identity) === "done";
}

type PackageRemoval = { app: string; prepareResume: () => Promise<boolean>; finish: () => void };

/** Keep the trial's receipt and runnable copy until account and service cleanup can finish. */
export async function preparePackageRemoval(
  dataDir: string,
  background: BackgroundContext | null,
): Promise<PackageRemoval | null | false> {
  if (!packageRecoveryPending(dataDir)) return null;
  const path = trialPath(dataDir);
  const trial = readTrial(path);
  if (!packageTrialPathsAreOwned(dataDir, trial)) return false;
  const claim = claimPath(path, trial);
  const ending = `${claim}.ending`;
  const going = `${claim}.going`;
  const switching = `${claim}.switching`;
  const restored = `${claim}.restored`;
  const installed = workerRemovalInstall(dataDir, background);
  if (!installed?.service || !background || !("systemctl" in background)) return false;
  const { service } = installed;
  if (!ownsPackageRemovalService(dataDir, background, service)) return false;
  const recovering = existsSync(going) || existsSync(restored);
  if (recovering && !(await packageWatcherStopped(background, trial))) return false;
  const takingSwitch = existsSync(switching);
  if (takingSwitch && (!trial.packageInstaller || holderAlive(switching, trial.packageInstaller)))
    return false;
  if (!packageTrialUnit(dataDir, service, trial.app, background.systemctl.program)) return false;
  const needsEntry = !restoredPackageUnit(dataDir, service.file);
  if (needsEntry) {
    const fallback = join(trial.previous, `0-${basename(service.file)}`);
    if (!(await ownsPackageWriteSlot(background, service, trial.app, null, fallback))) return false;
    if (!removalPackageEntry(dataDir, service, fallback, background.workProgram))
      guardPackageRemovalUnit(service.file, true);
  }
  if (!(await acknowledgeWorkerDefinition(background, service, needsEntry))) return false;
  if (!restoredPackageUnit(dataDir, service.file)) return false;
  const pairs = optionalPackageRestorePairs(dataDir, trial.previous, service);
  const identity = packagePublicationIdentity(trial.previous, trial.app, pairs ? path : undefined);
  const backupIdentity = pairs && disposalBackupIdentity(dataDir, trial.previous);
  if (installed.app === trial.app && !pairs && !canDisposePackage(dataDir, trial, false))
    return false;
  if (recovering) {
    if (existsSync(going)) renameSync(going, ending);
    else if (!existsSync(ending)) writePrivate(ending, readFileSync(path));
    rmSync(restored, { force: true });
  } else if (!existsSync(ending) && !verifiedPackageAcceptance(`${claim}.accepted`, path)) {
    renameSync(takingSwitch ? switching : claim, ending);
  }
  return {
    app: trial.app,
    prepareResume: async () => {
      if (!restoredPackageUnit(dataDir, service.file)) return false;
      const verified =
        backupIdentity && disposalBackupIdentity(dataDir, trial.previous) === backupIdentity
          ? optionalPackageRestorePairs(dataDir, trial.previous, service)
          : null;
      if (!(await ownsPackageWriteSlot(background, service, trial.app, verified))) return false;
      if (verified && disposalBackupIdentity(dataDir, trial.previous) === backupIdentity)
        putBack(verified);
      if (!restoredPackageUnit(dataDir, service.file)) return false;
      guardPackageRemovalUnit(service.file, false);
      return (
        (await acknowledgeWorkerDefinition(background, service, true)) &&
        restoredPackageUnit(dataDir, service.file)
      );
    },
    finish: () => {
      if (
        !packageTrialPathsAreOwned(dataDir, trial) ||
        !ownsPackageRemovalService(dataDir, background, service)
      )
        throw new Error("The package removal paths changed.");
      const current = lstatSync(trial.app, { bigint: true, throwIfNoEntry: false });
      if (identity && current?.isFile() && `${current.dev}:${current.ino}` === identity)
        rmSync(trial.app, { force: true });
      const discard = canDisposePackage(
        dataDir,
        trial,
        !!backupIdentity && disposalBackupIdentity(dataDir, trial.previous) === backupIdentity,
      );
      if (takeTrial(dataDir, discard ? discardBackup : undefined) !== "ended")
        throw new Error("The package removal claim was lost.");
      rmSync(packageDisposalFile(dataDir, trial), { force: true });
      rmSync(`${claim}.accepted`, { force: true });
      forgetWentBack(dataDir);
    },
  };
}

/** Do not remove units while a watcher that won the claim can still restore them. */
export function cancelTrialForRemoval(dataDir: string): boolean {
  if (packageRecoveryPending(dataDir) || takeTrial(dataDir, discardBackup) === "restoring")
    return false;
  forgetWentBack(dataDir);
  return true;
}

/** Capture the exact report this hello can acknowledge, not a later rollback. */
export function wentBackForHello(dataDir: string): (() => void) | undefined {
  const path = wentBackPath(dataDir);
  if (!existsSync(path)) return;
  const notice = readFileSync(path, "utf8");
  return () => {
    if (existsSync(path) && readFileSync(path, "utf8") === notice) forgetWentBack(dataDir);
  };
}

function forgetWentBack(dataDir: string): void {
  rmSync(wentBackPath(dataDir), { force: true });
}

/**
 * What a watcher puts back when it goes back: each thing the update set
 * aside inside the trial's previous, at its own place (`restore`, in order),
 * what the new copy set up that goes (`remove`), and the service manager's
 * commands that start the background again from what was put back (`commands`,
 * run last). A copy kept at the same path puts back that one copy and asks
 * for a restart; an update that rewrote the agent puts its file and record
 * back too and has the agent read anew (`TrialWatch.reload`).
 */
export type TrialRestore = {
  restore: readonly RestorePair[];
  remove: readonly string[];
  commands: readonly (readonly string[])[];
  priorLogin?: { unit: string; enabled: boolean };
};

/**
 * The watcher, in the system's own shell so it needs nothing of the copy it
 * watches: it waits while the trial is open, up to its seconds; a trial
 * still open then is taken (one rename), each thing set aside is put back at
 * its place without first deleting the current copy, what the new copy set
 * up goes, the trial is kept as what went back,
 * and the manager must acknowledge starting the restored worker before the backup is removed.
 */
export function watcherScript(
  at: {
    trial: string;
    claim: string;
    previous: string;
    back: string;
    seconds: number;
    packageInstaller?: number;
    lostWatcher?: true;
    macWatcher?: true;
    appImageWatcher?: true;
    sinceBoot?: number;
    journal?: string;
    packageCopy?: string;
    linuxService?: Service;
  },
  restore: TrialRestore,
): string {
  const q = shellWord;
  const trial = q(at.trial);
  const claim = q(at.claim);
  const going = q(`${at.claim}.going`);
  const switching = q(`${at.claim}.switching`);
  const restored = q(`${at.claim}.restored`);
  const ready = q(`${at.claim}.ready`);
  const cleaning = q(`${at.claim}.cleaning`);
  // i18n-exempt: shell cleanup after the manager accepts the restored worker.
  const backup = q(at.previous);
  const dataDir = dirname(dirname(at.trial));
  const backupId = at.packageCopy ? disposalBackupIdentity(dataDir, at.previous) : null;
  const disposal = q(`${at.claim}.disposal`);
  // i18n-exempt: same durable directory-identity receipt as the TypeScript disposal path.
  const dispose = at.packageCopy
    ? `if [ -e ${backup} ]; then id=$(stat -c '%d:%i' ${backup} 2>/dev/null || stat -f '%d:%i' ${backup}) && [ ! -L ${backup} ] && [ "$id" = ${q(backupId ?? "")} ] || exit 1; if [ ! -e ${disposal} ]; then tmp=$(mktemp ${disposal}.XXXXXX) && printf '%s\\n' "$id" > "$tmp" && mv "$tmp" ${disposal} || exit 1; fi; [ ! -L ${disposal} ] && [ "$(cat ${disposal})" = "$id" ] && rm -rf ${backup} || exit 1; fi`
    : `rm -rf ${backup}`;
  // i18n-exempt: shell cleanup after manager acknowledgment.
  const finished = `${dispose} && rm -f ${trial} && rm -f ${going} ${restored} ${ready} ${cleaning} ${disposal} ${q(`${at.claim}.mac`)} ${q(`${at.claim}.linux`)} ${q(watcherLock(dirname(dirname(at.trial)), at.claim))}`;
  // i18n-exempt: shell condition; the second claim check covers a switch that just released it.
  const pending = at.packageInstaller
    ? `{ [ -e ${claim} ] || [ -e ${switching} ] || [ -e ${claim} ]; }`
    : `[ -e ${claim} ]`;
  // i18n-exempt: a shell script for the system's own shell, never words a person reads.
  const lines = [
    `if [ -e ${restored} ]; then ${at.appImageWatcher ? "exit 0" : `${finished}; exit $?`}; fi`,
    "i=0",
    `while ${pending} && [ "$i" -lt ${Math.max(0, Math.floor(at.seconds))} ]; do sleep 1; i=$((i+1)); done`,
    ...(at.lostWatcher
      ? [
          `[ -e ${going} ] || mv ${claim} ${going} 2>/dev/null || mv ${switching} ${going} 2>/dev/null || exit 0`,
        ]
      : at.packageInstaller
        ? [
            `while ${at.appImageWatcher ? `[ ! -e ${going} ] && ` : ""}! mv ${claim} ${going} 2>/dev/null; do`,
            `  if [ ! -e ${switching} ]; then mv ${claim} ${going} 2>/dev/null || exit 0; break; fi`,
            `  if ! kill -0 ${at.packageInstaller} 2>/dev/null; then ${at.journal ? `[ ! -e ${q(at.journal)} ] || exit 0; ` : ""}mv ${switching} ${going} 2>/dev/null || exit 0; break; fi`,
            "  sleep 1",
            "done",
          ]
        : [`[ -e ${going} ] || mv ${claim} ${going} 2>/dev/null || exit 0`]),
  ];
  // i18n-exempt: shell guard skips file restoration after it has finished.
  if (at.macWatcher) lines.push(`continued=1; if [ ! -e ${ready} ]; then continued=0`);
  const linuxProgram =
    at.linuxService && restore.commands.find((command) => command[1] === "--user")?.[0];
  const linuxUnits =
    linuxProgram && at.linuxService
      ? [
          at.linuxService,
          ...restore.remove
            .filter(
              (file) =>
                file.endsWith(".service") && dirname(file) === dirname(at.linuxService?.file ?? ""),
            )
            .map((file) => ({ file, label: basename(file) })),
        ]
      : [];
  const checkSlot = (unit: Service) => shellUnitSlot(linuxProgram as string, unit);
  // i18n-exempt: check every affected service slot before the detached rollback changes anything.
  if (linuxUnits.length)
    lines.push(
      systemdShellOwner(dataDir),
      ...linuxUnits.map((unit) => `${checkSlot(unit)} || exit 1`),
    );
  const unitStops = at.appImageWatcher
    ? restore.commands.filter((command) => command[1] === "--user" && command[2] === "stop")
    : [];
  for (const [program, , , label] of unitStops) {
    const unit = linuxUnits.find((unit) => unit.label === label);
    if (!unit) throw new Error("The watcher has no owned stop definition.");
    // i18n-exempt: check ownership again on each stop attempt and allow a confirmed absence.
    lines.push(
      `while :; do ${checkSlot(unit)} || exit 1; ${q(program as string)} --user stop ${q(unit.label)} || { loaded_absent ${q(program as string)} ${q(unit.label)} || { sleep 5; continue; }; }; break; done`,
    );
  }
  const launchdStops = restore.commands.filter((command) => command[1] === "bootout");
  for (const [program, , job] of launchdStops) {
    // i18n-exempt: launchctl print's 113 is the same confirmed absence as launchdKeeps.
    lines.push(
      `until ${q(program as string)} bootout ${q(job as string)} || { ${q(program as string)} print ${q(job as string)}; [ "$?" -eq 113 ]; }; do sleep 5; done`,
    );
  }
  if (launchdStops.length) lines.push(shellWatcherFolderLock(dataDir, at.sinceBoot ?? 0));
  // i18n-exempt: remember an activated package before restoring its installation record.
  const publishNotice = [
    `notice=$(mktemp ${q(join(dirname(at.back), ".infinitary-notice.XXXXXX"))}) || exit 1`,
    `cp ${going} "$notice" && mv "$notice" ${q(at.back)} || { rm -f "$notice"; exit 1; }`,
  ];
  if (at.packageCopy) {
    const install = restore.restore.find(({ to }) => basename(to) === "installed.json");
    const unit = restore.restore.find(({ to }) => to !== install?.to);
    if (!install || !unit)
      throw new Error("A package rollback needs its own unit and install record.");
    lines.push(...detachedPackagePair(dataDir, at.previous, unit.to, at.packageCopy, backupId));
    // i18n-exempt: only a replacement that reached the install record can fail activation.
    lines.push(`if ! cmp -s ${q(install.from)} ${q(install.to)}; then`, ...publishNotice, "fi");
  }
  for (const { from, to } of restore.restore) {
    const unit = linuxUnits.find(({ file }) => file === to);
    // i18n-exempt: shell checks for both sides of the definition copy.
    if (unit) lines.push(`${checkSlot(unit)} && definition_owned ${q(from)} || exit 1`);
    // i18n-exempt: shell commands; displace into the directory this attempt owns.
    lines.push(
      `[ -e ${q(from)} ] || exit 1`,
      `tmp=$(mktemp -d ${q(join(dirname(to), ".infinitary-restore.XXXXXX"))}) || exit 1`,
      `if ! cp -pPR ${q(from)} "$tmp/restored"; then rm -rf "$tmp"; exit 1; fi`,
      ...(at.packageCopy
        ? [
            `[ ! -L ${q(to)} ] && { [ ! -e ${q(to)} ] || [ -f ${q(to)} ]; } && mv -f "$tmp/restored" ${q(to)} || { rm -rf "$tmp"; exit 1; }`,
          ]
        : [
            `if [ -e ${q(to)} ] || [ -L ${q(to)} ]; then mv ${q(to)} "$tmp/displaced" || exit 1; fi`,
            `mv "$tmp/restored" ${q(to)} || { if [ -e "$tmp/displaced" ] || [ -L "$tmp/displaced" ]; then mv "$tmp/displaced" ${q(to)} || exit 1; fi; rm -rf "$tmp"; exit 1; }`,
          ]),
      `rm -rf "$tmp"`,
    );
  }
  // i18n-exempt: shell lines.
  let discardPublished: string | undefined;
  for (const path of restore.remove) {
    const unit = linuxUnits.find(({ file }) => file === path || wantedBy(file) === path);
    // i18n-exempt: only the matching service slot may be removed.
    if (unit) lines.push(`${checkSlot(unit)} || exit 1`);
    if (at.packageCopy === path) {
      // i18n-exempt: compare with the inode recorded before publishing the copy.
      discardPublished = `if [ ! -L ${q(path)} ] && [ -f ${q(path)} ] && [ "$(stat -c '%d:%i' ${q(path)} 2>/dev/null || stat -f '%d:%i' ${q(path)})" = "$(cat ${q(packagePublication(at.previous))})" ]; then rm -f ${q(path)} || exit 1; fi`;
    } else {
      // i18n-exempt: a shell command, not a displayed message.
      lines.push(`rm -rf ${q(path)} || exit 1`);
    }
  }
  if (restore.priorLogin) {
    const { unit, enabled } = restore.priorLogin;
    const link = wantedBy(unit);
    // i18n-exempt: restore the owned systemd login link before daemon-reload.
    lines.push(
      `login_owned ${q(link)} ${q(unit)} && definition_owned ${q(unit)} || exit 1`,
      enabled
        ? `mkdir -p ${q(dirname(link))} && ln -sfn ${q(unit)} ${q(link)} || exit 1`
        : `rm -f ${q(link)} || exit 1`,
    );
  }
  // i18n-exempt: publish the notification before any command can start the restored worker.
  if (!at.packageCopy) lines.push(...publishNotice);
  // i18n-exempt: shell marker that the saved files are in place.
  if (at.macWatcher) lines.push(`touch ${ready} || exit 1`);
  // i18n-exempt: shell cleanup releases the folder before the worker needs it.
  if (launchdStops.length) lines.push("release || exit 1", "trap - EXIT");
  if (at.macWatcher) lines.push("fi");
  const resume = restore.commands
    .filter((command) => !launchdStops.includes(command) && !unitStops.includes(command))
    .map((command) => {
      const line = command.map(q).join(" ");
      const unit = linuxUnits.find(({ label }) => label === command[3]);
      return unit && command[1] === "--user" && command[2] === "restart"
        ? `${shellUnitSlot(linuxProgram as string, unit, true)} && ${line}`
        : line;
    });
  if (resume.length) {
    // i18n-exempt: a failed manager start leaves the trial claimed and its backup intact.
    const bootstrap =
      at.macWatcher && restore.commands.find((command) => command[1] === "bootstrap");
    if (bootstrap) {
      const [program, , domain, file] = bootstrap as [string, string, string, string];
      const job = q(`${domain}/${basename(file, ".plist")}`);
      // i18n-exempt: check the already-loaded job by domain and exact launch definition.
      lines.push(
        `restored_job() { ${q(program)} print ${job} | sed 's/^[[:space:]]*//' | grep -Fqx -- ${q(`path = ${file}`)}; }`,
      );
      // i18n-exempt: only a retry may already have bootstrapped this restored definition.
      lines.push(
        `if [ "$continued" -ne 1 ] || ! restored_job; then until ${resume.join(" && ")} || restored_job; do sleep 5; done; fi`,
      );
    } else {
      // i18n-exempt: shell code; a failed start keeps its recovery obligation.
      if (at.lostWatcher) lines.push(`${resume.join(" && ")} || exit 1`);
      // i18n-exempt: shell code; the active watcher retries a refused start.
      else lines.push(`until ${resume.join(" && ")}; do sleep 5; done`);
    }
  }
  // i18n-exempt: the detached shell must verify the restored slot before disposing of the executable.
  if (discardPublished && at.linuxService && linuxProgram)
    lines.push(
      `${shellUnitSlot(linuxProgram, at.linuxService, true)} && package_restored || exit 1`,
      discardPublished,
    );
  // i18n-exempt: the restarted worker can finish cleanup only after this watcher exits.
  if (at.appImageWatcher) lines.push(`printf '%s\\n' "$$" > ${cleaning} || exit 1`);
  // i18n-exempt: shell cleanup runs only after the restored service starts.
  lines.push(`mv ${going} ${restored} && ${finished}`);
  return lines.join("\n");
}

/**
 * How this computer's service manager starts the background again from
 * outside its run, and how a process outlives that run: none when it cannot
 * be asked from a program of its own, and then no trial is kept.
 *
 * On a Mac a shell in a session of its own outlives the agent's run, as
 * `reloadInBackground`'s does, and `launchctl kickstart -k` starts the
 * agent again. On Linux the service's own stop takes every process it
 * started with it, so the watcher runs as a transient service of the
 * user's own systemd (`systemd-run`), and `systemctl --user restart` starts
 * the service again.
 */
export type TrialWatch = {
  wrap: readonly string[];
  mac?: { context: Extract<BackgroundContext, { launchctl: unknown }>; service: Service };
  linux?: { context: Extract<BackgroundContext, { systemctl: unknown }>; service: Service };
  restart: TrialRestore["commands"];
  /** Has the service manager read an agent's file anew and start it: after its file was put back. */
  reload: (service: Service) => string[][];
  /** Lets an agent go by its label, its file already gone: one the new copy set up under another. */
  unload: (label: string) => string[];
};

export function trialWatchOf(context: BackgroundContext, service: Service): TrialWatch | null {
  if ("launchctl" in context) {
    const program = context.launchctl.program;
    if (!program) return null;
    const domain = `gui/${context.uid}`;
    const reload = (agent: Service) => [
      [program, "bootout", `${domain}/${agent.label}`],
      [program, "bootstrap", domain, agent.file],
    ];
    return {
      wrap: [],
      mac: { context, service },
      restart: reload(service),
      reload,
      unload: (label) => [program, "bootout", `${domain}/${label}`],
    };
  }
  // A Windows PC gets a newer Infinitary only by an install there, with no trial here.
  if ("schtasks" in context) return null;
  const program = context.systemctl.program;
  if (!program) return null;
  // The system's own systemd-run sits beside its systemctl; a stand-in
  // systemctl with none beside it keeps no trial.
  const run = join(dirname(program), "systemd-run");
  if (!existsSync(run)) return null;
  return {
    wrap: [run, "--user", "--collect", "--quiet", "--"],
    linux: { context, service },
    restart: [[program, "--user", "restart", service.label]],
    reload: (unit) => [
      [program, "--user", "daemon-reload"],
      [program, "--user", "restart", unit.label],
    ],
    unload: (label) => [program, "--user", "stop", label],
  };
}

/** A first-copy launcher can recover the same trial if its transient service was lost. */
export function packageTrialWatch(
  dataDir: string,
  watch: TrialWatch,
  systemctl: string,
  restore: TrialRestore,
  ordinaryInstaller?: number,
): { watch: TrialWatch; guard: string; args: string[] } {
  const path = trialPath(dataDir);
  const trial = readTrial(path);
  const claim = claimPath(path, trial);
  const unit = packageWatcherUnit(trial);
  const recovery = watcherScript(
    {
      trial: path,
      claim,
      previous: trial.previous,
      back: wentBackPath(dataDir),
      seconds: 0,
      linuxService: watch.linux?.service,
      ...(ordinaryInstaller
        ? {
            packageInstaller: ordinaryInstaller,
            appImageWatcher: true,
            ...(trial.previous === setAsidePath(dataDir)
              ? { journal: workerRecoveryPath(dataDir) }
              : {}),
          }
        : { lostWatcher: true, packageCopy: trial.app }),
    },
    restore,
  );
  // i18n-exempt: an ordinary unit can start the old bytes after the watcher puts them back.
  const busy = ordinaryInstaller
    ? `[ -e "$1.going" ] && ! cmp -s "$1.going" ${shellWord(wentBackPath(dataDir))}`
    : `[ -e "$1.going" ] || [ -e "$1.restored" ]`;
  // i18n-exempt: a package launcher cannot start the trial's copy during cleanup.
  const pending = ordinaryInstaller ? "" : ` || [ -e "$1.restored" ]`;
  return {
    watch: { ...watch, wrap: [...watch.wrap.slice(0, -1), `--unit=${unit}`, "--"] },
    // i18n-exempt: the transient unit can wait for a restart that would stop this guard.
    guard: `if [ -e "$1" ] || [ -e "$1.switching" ] || [ -e "$1.going" ]${pending}; then "$2" --user --quiet is-active "$3"; state=$?; case "$state" in 0) ;; 3|4) "$5" --user --collect --quiet --unit="$3" -- /bin/sh -c "$(printf '%b' "$4")"; exit 1;; *) exit 1;; esac; if ${busy}; then exit 1; fi; fi; shift 5;`,
    // systemd command arguments are single lines; printf decodes just the shell program.
    args: [
      claim,
      systemctl,
      unit,
      recovery.replace(/\\/g, "\\\\").replace(/\n/g, "\\n"),
      watch.wrap[0] as string,
    ],
  };
}

type WatchOptions = {
  seconds?: number;
  restore?: TrialRestore;
  required?: boolean;
  trialId?: string;
  switchingBy?: number;
  resumePrior?: boolean;
};

function enrollmentOf(dataDir: string): string {
  const grant = new JoinedHome(dataDir, () => {}).read()?.grant;
  if (!grant) throw new Error("An update trial needs its enrollment.");
  return createHash("sha256")
    .update(JSON.stringify([grant.homeKey, grant.deviceId]))
    .digest("hex");
}

export function beginWatchedTrial(
  dataDir: string,
  app: string,
  previous: string,
  watch: TrialWatch,
  options: WatchOptions = {},
  ownsRecovery = false,
  replacement?: string,
): (() => Promise<void>) & { preStart?: Launcher } {
  const { restore, remove } = options.restore ?? {
    restore: [{ from: previous, to: app }],
    remove: [],
  };
  const mac = watch.mac && {
    due: Date.now() + (options.seconds ?? Math.ceil(UPDATE_RETURN_MS / 1000)) * 1000,
    enrollment: enrollmentOf(dataDir),
    prior: watch.mac.service.label,
    installedApp: readInstalled(dataDir).app,
    replacement,
    resumePrior: options.resumePrior,
    files: restoreSchema.parse({ restore, remove }),
  };
  if (mac && watch.mac) localMacRestore(watch.mac.context, { version: 1, app, previous }, mac);
  const linux =
    watch.linux && app.endsWith(".AppImage")
      ? {
          due: Date.now() + (options.seconds ?? Math.ceil(UPDATE_RETURN_MS / 1000)) * 1000,
          enrollment: enrollmentOf(dataDir),
          prior: watch.linux.service.label,
          replacement,
          switchingBy: options.switchingBy,
          resumePrior: options.resumePrior,
          ...(previous === setAsidePath(dataDir)
            ? { login: ownLoginLink(watch.linux.service.file) }
            : {}),
        }
      : undefined;
  const linuxRestore =
    linux &&
    watch.linux &&
    linux.login !== undefined &&
    linuxServiceRestore(watch, linux, {
      restore,
      remove,
      commands: watch.reload(watch.linux.service),
    });
  beginTrial(dataDir, app, previous, undefined, true, ownsRecovery, mac, linux);
  const planned = linuxRestore || options.restore;
  const effectiveRestore = planned && withoutUnowedRestart(planned, options.resumePrior);
  const start = () =>
    watchTrial(
      dataDir,
      watch,
      effectiveRestore ? { ...options, restore: effectiveRestore } : options,
    );
  const systemctl = watch.linux?.context.systemctl.program;
  if (!linux || !systemctl || !options.switchingBy || !effectiveRestore) return start;
  const guarded = packageTrialWatch(
    dataDir,
    watch,
    systemctl,
    effectiveRestore,
    options.switchingBy,
  );
  return Object.assign(start, {
    preStart: {
      executable: "/bin/sh",
      // i18n-exempt: every successful pre-start path exits before the service runs its app.
      args: ["-c", `${guarded.guard} exit 0`, "infinitary-trial", ...guarded.args],
    },
  });
}

function linuxServiceRestore(
  watch: TrialWatch,
  plan: LinuxPlan,
  restore: TrialRestore,
): TrialRestore {
  if (!watch.linux) return restore;
  const { context, service } = watch.linux;
  const replacementLabel =
    plan.replacement &&
    workLabels(context.flavor).find((name) => `${name}.service` === plan.replacement);
  if (plan.replacement && !replacementLabel)
    throw new Error("The replacement does not own a worker unit.");
  const replacement = replacementLabel ? backgroundService(context, replacementLabel) : undefined;
  const other = replacement && replacement.label !== service.label ? replacement : undefined;
  return {
    ...restore,
    remove: [...restore.remove, ...(other ? [wantedBy(other.file), other.file] : [])],
    commands: [watch.unload(replacement?.label ?? service.label), ...watch.reload(service)],
    ...(plan.login !== undefined
      ? { priorLogin: { unit: service.file, enabled: plan.login } }
      : {}),
  };
}

function localMacRestore(
  context: Extract<BackgroundContext, { launchctl: unknown }>,
  trial: Trial,
  saved: MacPlan,
): TrialRestore {
  const { dataDir, homeDir, flavor } = context;
  const appDir = join(dataDir, "app");
  const sourceDir = join(dataDir, "source");
  // i18n-exempt: macOS service directory, not displayed text.
  const agents = join(homeDir, "Library", "LaunchAgents");
  const parents = [dataDir, appDir, sourceDir, dirname(agents), agents];
  const safe = (path: string) => {
    try {
      return !lstatSync(path).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  };
  const macApp = (path: string) =>
    dirname(path) === appDir && !!spellingOfMacApp(basename(path), flavor);
  const sourceBuild = (path: string) =>
    dirname(path) === sourceDir && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(basename(path));
  const source = sourceBuild(trial.app);
  const label = (name: string) => workLabels(flavor).includes(name);
  if (
    saved.enrollment !== enrollmentOf(dataDir) ||
    !label(saved.prior) ||
    (saved.replacement !== undefined && !label(saved.replacement)) ||
    (!macApp(trial.app) && !source) ||
    !(
      trial.previous === setAsidePath(dataDir) ||
      (!source && trial.previous === previousOf(trial.app))
    ) ||
    ![...parents, trial.previous].every(safe)
  )
    throw new Error("The Mac trial belongs to another installation.");
  const service = (name: string) => ({
    label: name,
    file: join(agents, `${name}.plist`),
  });
  const before = service(saved.prior);
  const next = saved.replacement ? service(saved.replacement) : before;
  const replacement = next.label !== before.label;
  const inferred = spellingOfMacApp(basename(trial.app), flavor);
  if (
    replacement &&
    next.label !== serviceLabel(flavor, context.spelling) &&
    (!inferred || next.label !== workLabelOf(inferred, flavor))
  )
    throw new Error("The replacement Mac app does not own this service.");
  const accepted = new Set<string>();
  const installedRecord = join(dataDir, "installed.json");
  const priorApp = saved.installedApp;
  if (priorApp && !macApp(priorApp) && !sourceBuild(priorApp))
    throw new Error("The prior Mac app belongs to another installation.");
  const claim = claimPath(trialPath(dataDir), trial);
  const finished = existsSync(`${claim}.restored`);
  if (finished || (trial.id && existsSync(`${claim}.ending`)))
    return { restore: [], remove: [], commands: [] };
  if (trial.previous === previousOf(trial.app)) {
    const installed = readInstalled(dataDir);
    if (
      installed.service?.label !== before.label ||
      installed.service.file !== before.file ||
      installed.app !== trial.app ||
      priorApp !== trial.app
    )
      throw new Error("The Mac trial does not match the installed app.");
  }
  for (const { from, to } of saved.files.restore) {
    const ownedCopy =
      trial.previous === previousOf(trial.app)
        ? to === trial.app && from === trial.previous
        : (to === before.file || to === installedRecord || to === priorApp) &&
          dirname(from) === trial.previous &&
          /^\d+-/.test(basename(from)) &&
          basename(from).replace(/^\d+-/, "") === basename(to);
    if (!ownedCopy || accepted.has(to) || !existsSync(from) || !safe(from) || !safe(to))
      throw new Error("The Mac trial has an unowned backup.");
    if (to === installedRecord) {
      const savedInstall = JSON.parse(readFileSync(from, "utf8"));
      if (
        savedInstall.service?.label !== before.label ||
        savedInstall.service?.file !== before.file ||
        savedInstall.app !== priorApp
      )
        throw new Error("The saved Mac installation does not own this service.");
    }
    accepted.add(to);
  }
  const required =
    trial.previous === previousOf(trial.app)
      ? [trial.app]
      : [before.file, installedRecord, ...(priorApp && !source ? [priorApp] : [])];
  if (required.some((path) => !accepted.has(path)))
    throw new Error("The Mac trial backup is incomplete.");
  if (
    saved.files.remove.some(
      (path) =>
        accepted.has(path) ||
        !safe(path) ||
        (path !== trial.app && (!replacement || path !== next.file)),
    )
  )
    throw new Error("The Mac trial has an unowned replacement.");
  const watch = trialWatchOf(context, before);
  if (!watch) throw new Error("The Mac trial has no local service manager.");
  return withoutUnowedRestart(
    {
      ...saved.files,
      commands: [...(replacement ? [watch.unload(next.label)] : []), ...watch.reload(before)],
    },
    saved.resumePrior,
  );
}

function readMacPlan(path: string, trial: Trial): MacPlan | undefined {
  try {
    return macPlanSchema.parse(JSON.parse(readFileSync(`${claimPath(path, trial)}.mac`, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Completes ordinary Linux cleanup after the watcher recorded manager acknowledgment. */
export function finishAcknowledgedAppImageTrial(dataDir: string, platform = hostPlatform()): void {
  if (platform !== "linux") return;
  const path = trialPath(dataDir);
  if (!existsSync(path)) return;
  const trial = readTrial(path);
  if (
    trial.packageInstaller ||
    dirname(trial.app) !== join(dataDir, "app") ||
    !trial.app.endsWith(".AppImage") ||
    (trial.previous !== previousOf(trial.app) && trial.previous !== setAsidePath(dataDir))
  )
    return;
  const claim = claimPath(path, trial);
  const restored = `${claim}.restored`;
  if (!existsSync(restored)) return;
  const release = workerMaintenanceClaim(dataDir);
  if (!release) return;
  try {
    if (!existsSync(path) || readTrial(path).id !== trial.id || !existsSync(restored)) return;
    const cleaning = `${claim}.cleaning`;
    try {
      const pid = Number(readFileSync(cleaning, "utf8"));
      if (!Number.isSafeInteger(pid) || pid < 1 || holderAlive(cleaning, pid)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    finishPackageRollback(path, trial, `${claim}.ending`, restored);
    rmSync(cleaning, { force: true });
    rmSync(`${claim}.linux`, { force: true });
  } finally {
    release();
  }
}

/** Before admission, give an interrupted AppImage watcher back its unique transient unit. */
export function resumeAppImageTrial(
  dataDir: string,
  background?: BackgroundContext | null,
): boolean {
  if (!background || !("systemctl" in background)) return false;
  finishAcknowledgedAppImageTrial(dataDir, "linux");
  if (
    workerMaintenanceActive(dataDir) ||
    workerRecoveryPending(dataDir) ||
    isProfileRetired(dirname(dataDir))
  )
    return false;
  const path = trialPath(dataDir);
  if (!existsSync(path)) return resumeLegacyAcceptance(dataDir, path);
  const trial = readTrial(path);
  const claim = claimPath(path, trial);
  if (!trial.id || trial.packageInstaller || existsSync(`${claim}.restored`)) return false;
  let plan: LinuxPlan;
  try {
    plan = linuxPlanSchema.parse(JSON.parse(readFileSync(`${claim}.linux`, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const appDir = join(dataDir, "app");
  const isApp = (file: string) => dirname(file) === appDir && file.endsWith(".AppImage");
  const label = workLabels(background.flavor).find((name) => `${name}.service` === plan.prior);
  if (!label || !isApp(trial.app) || plan.enrollment !== enrollmentOf(dataDir))
    throw new Error("The AppImage trial belongs to another installation.");
  if (
    (trial.previous !== previousOf(trial.app) && trial.previous !== setAsidePath(dataDir)) ||
    [dataDir, appDir].some((folder) =>
      lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink(),
    )
  )
    throw new Error("The AppImage trial names an unowned backup.");
  if (existsSync(`${claim}.ending`))
    return finishTrialAcceptance(dataDir, trial.id, true) === "busy";
  const service = backgroundService(background, label);
  const watch = trialWatchOf(background, service);
  if (!watch) return false;
  let restore: TrialRestore;
  if (trial.previous === previousOf(trial.app)) {
    const installed = readInstalled(dataDir);
    if (
      installed.app !== trial.app ||
      installed.service?.label !== service.label ||
      installed.service.file !== service.file
    )
      throw new Error("The AppImage trial does not match the installed worker.");
    restore = {
      restore: [{ from: trial.previous, to: trial.app, copy: true }],
      remove: [],
      commands: [watch.unload(service.label), ...watch.restart],
    };
  } else if (trial.previous === setAsidePath(dataDir)) {
    const record = join(dataDir, "installed.json");
    const before = JSON.parse(
      readFileSync(join(trial.previous, "1-installed.json"), "utf8"),
    ) as ReturnType<typeof readInstalled>;
    if (
      before.service?.label !== service.label ||
      before.service?.file !== service.file ||
      (before.app !== null && (typeof before.app !== "string" || !isApp(before.app)))
    )
      throw new Error("The AppImage backup does not match the enrolled worker.");
    const pairs = savedFiles(trial.previous, [
      service.file,
      record,
      ...(before.app ? [before.app] : []),
    ]);
    restore = linuxServiceRestore(watch, plan, {
      restore: pairs,
      remove: before.app === trial.app ? [] : [trial.app],
      commands: watch.reload(service),
    });
  } else throw new Error("The AppImage trial names an unowned backup.");
  const owned = [
    dataDir,
    appDir,
    trial.previous,
    dirname(service.file),
    ...restore.restore.flatMap(({ from, to }) => [from, to]),
    ...restore.remove.filter(
      (file) => file !== wantedBy(join(dirname(service.file), plan.replacement ?? service.label)),
    ),
  ];
  if (
    owned.some((file) => lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) ||
    restore.restore.some(({ from }) => !existsSync(from))
  )
    throw new Error("The AppImage trial backup is missing or unowned.");
  if (plan.replacement && plan.replacement !== service.label)
    ownLoginLink(join(dirname(service.file), plan.replacement));
  const restoring = existsSync(`${claim}.going`) || plan.due <= Date.now();
  // i18n-exempt: failed submission leaves the saved trial available to the next entry.
  void watchTrial(dataDir, watch, {
    seconds: Math.max(0, Math.ceil((plan.due - Date.now()) / 1000)),
    trialId: trial.id,
    switchingBy: plan.switchingBy,
    restore: withoutUnowedRestart(restore, plan.resumePrior),
    required: true,
  }).catch((error: unknown) =>
    console.warn(`Could not resume the AppImage update watcher: ${String(error)}`),
  );
  return restoring;
}

/** A failed live rewrite leaves the watcher, not the caller, owning restoration. */
export function rollbackWatchedTrial(dataDir: string, watch: () => Promise<void>): void {
  const path = trialPath(dataDir);
  const trial = readTrial(path);
  const claim = claimPath(path, trial);
  try {
    renameSync(claim, `${claim}.going`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  void watch().catch((error: unknown) => {
    // i18n-exempt: the saved trial remains available after a failed watcher launch.
    console.warn(`Could not start worker rollback: ${String(error)}`);
  });
}

function resumeLegacyAcceptance(dataDir: string, path: string): boolean {
  if (!existsSync(`${path}.ending`)) return false;
  return finishTrialAcceptance(dataDir, "legacy", true) === "busy";
}

/** Before admission: a background worker may be stopped with no process left to hand off. */
export function resumeMacTrial(dataDir: string, background?: BackgroundContext | null): boolean {
  if (
    hostPlatform() !== "darwin" ||
    !background ||
    !("launchctl" in background) ||
    workerMaintenanceActive(dataDir) ||
    workerRecoveryPending(dataDir) ||
    isProfileRetired(dirname(dataDir))
  )
    return false;
  const path = trialPath(dataDir);
  if (!existsSync(path)) return resumeLegacyAcceptance(dataDir, path);
  const trial = readTrial(path);
  const saved = readMacPlan(path, trial);
  if (!saved) return false;
  const claim = claimPath(path, trial);
  if (existsSync(`${claim}.ending`)) {
    const release = workerMaintenanceClaim(dataDir);
    if (!release) return true;
    try {
      if (!existsSync(path)) return false;
      if (readTrial(path).id !== trial.id) return true;
      localMacRestore(background, trial, saved);
      return takeTrial(dataDir, discardBackup) !== "ended";
    } finally {
      release();
    }
  }
  const restoring =
    existsSync(`${claim}.going`) || existsSync(`${claim}.restored`) || saved.due <= Date.now();
  startMacWatcher(background, trial, saved);
  return restoring && !existsSync(`${claim}.ready`) && !existsSync(`${claim}.restored`);
}

function startMacWatcher(
  context: Extract<BackgroundContext, { launchctl: unknown }>,
  trial: Trial,
  saved: MacPlan,
): void {
  const { dataDir } = context;
  const restore = localMacRestore(context, trial, saved);
  const path = trialPath(dataDir);
  const claim = claimPath(path, trial);
  const lock = watcherLock(dataDir, claim);
  const script = watcherScript(
    {
      trial: path,
      claim,
      previous: trial.previous,
      back: wentBackPath(dataDir),
      seconds: Math.max(0, Math.ceil((saved.due - Date.now()) / 1000)),
      macWatcher: true,
      sinceBoot: Math.floor((bootedAt() - 2000) / 1000),
    },
    restore,
  );
  // i18n-exempt: the kernel gives the next watcher the lock when the old process exits.
  const wrapper = `umask 077; touch "$1" || exit 1; zmodload zsh/system || exit 1; zsystem flock -e -t 0 "$1" || exit 0; /bin/sh -c "$2"`;
  const child = spawn("/bin/zsh", ["-fc", wrapper, "infinitary-update-watch", lock, script], {
    detached: true,
    stdio: "ignore",
    env: hostEnv(),
  });
  child.on("error", () => {
    /* The plan remains for a later allowed run. */
  });
  child.unref();
}

/**
 * Leaves the watcher running once the run let the folder go: what an update
 * that kept a trial does last. The watcher itself is never waited for; a
 * wrapped one (`systemd-run`) is waited for until its transient service
 * started, since the run's own service stop takes the wrapper with it.
 */
export async function watchTrial(
  dataDir: string,
  watch: TrialWatch,
  options: WatchOptions = {},
): Promise<void> {
  const path = trialPath(dataDir);
  let trial: Trial;
  try {
    trial = readTrial(path);
  } catch (error) {
    if (options.required) throw error;
    return;
  }
  if (options.trialId && options.trialId !== trial.id) return;
  const mac = watch.mac && readMacPlan(path, trial);
  if (mac && watch.mac) {
    startMacWatcher(watch.mac.context, trial, mac);
    return;
  }
  const appImage = !!watch.linux && !trial.packageInstaller && trial.app.endsWith(".AppImage");
  const seconds = options.seconds ?? Math.ceil(UPDATE_RETURN_MS / 1000);
  const restore: TrialRestore = options.restore ?? {
    restore: [{ from: trial.previous, to: trial.app }],
    remove: [],
    commands: watch.restart,
  };
  const script = watcherScript(
    {
      trial: path,
      claim: claimPath(path, trial),
      previous: trial.previous,
      back: wentBackPath(dataDir),
      seconds,
      packageInstaller: options.switchingBy ?? trial.packageInstaller,
      appImageWatcher: appImage ? true : undefined,
      linuxService: watch.linux?.service,
      ...(trial.packageInstaller ? { packageCopy: trial.app } : {}),
      ...(appImage && trial.previous === setAsidePath(dataDir)
        ? { journal: workerRecoveryPath(dataDir) }
        : {}),
    },
    restore,
  );
  const args = ["/bin/sh", "-c", script, "infinitary-update-watch"];
  const wrap = appImage
    ? [...watch.wrap.slice(0, -1), `--unit=${packageWatcherUnit(trial)}`, "--"]
    : watch.wrap;
  const [program, ...rest] = [...wrap, ...args] as [string, ...string[]];
  const child = spawn(program, rest, { detached: true, stdio: "ignore", env: hostEnv() });
  if (watch.wrap.length === 0) {
    child.unref();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    child.once("exit", (code) => {
      if (options.required && code !== 0) reject(new Error("The update watcher did not start."));
      else resolve();
    });
    child.once("error", (error) => {
      if (options.required) reject(error);
      else resolve();
    });
  });
}
