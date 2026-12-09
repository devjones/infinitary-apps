import { execFile } from "node:child_process";
import { lstatSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { LINUX_APP_FILE, SANDBOX_PROBE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import { hostEnv } from "../hostEnv";
import {
  type BackgroundContext,
  backgroundState,
  ownsEffectiveWorker,
  rewriteInBackground,
  type Service,
} from "./background";
import { canPrepareBackup } from "./backupPreparation";
import { checkAppTarget, fetchedLauncher, keepApp } from "./join";
import { discardPackagePublication, packagePublication } from "./packagePublication";
import {
  keepPackageTrialStart,
  recordedTrialStart,
  restoredPackageUnit,
} from "./packageRecoveryFiles";
import { ownLoginLink } from "./serviceLifecycle";
import {
  beginTrial,
  disarmTrial,
  packageTrialWatch,
  recoverPackageTrial,
  reservePackageSwitch,
  setAside,
  setAsidePath,
  trialInProgress,
  trialWatchOf,
  watchTrial,
} from "./updateTrial";
import { acknowledgeWorkerDefinition } from "./workerService";
import { detachedWorkerCanRestore } from "./workerWatcher";

// FUSE 2's library alone does not give the user's AppImage a mount device.
// i18n-exempt: shell probe, not a displayed message.
const FUSE_PROBE = `test -c /dev/fuse && test -r /dev/fuse && test -w /dev/fuse && PATH="$PATH:/sbin:/usr/sbin" ldconfig -p | grep -q '^[[:space:]]*libfuse[.]so[.]2[[:space:]]'`;

export async function canKeepPackageCopy(
  context: BackgroundContext,
  service: Service,
): Promise<boolean> {
  try {
    if (!restoredPackageUnit(context.dataDir, service.file)) return false;
    ownLoginLink(service.file);
    if (
      lstatSync(join(context.dataDir, "app", LINUX_APP_FILE), { throwIfNoEntry: false }) ||
      !canPrepareBackup(setAsidePath(context.dataDir))
    )
      return false;
  } catch {
    return false;
  }
  if (
    trialInProgress(context.dataDir) ||
    !("systemctl" in context) ||
    !trialWatchOf(context, service)
  )
    return false;
  if (!(await ownsEffectiveWorker(context, service).catch(() => false))) return false;
  if (!(await detachedWorkerCanRestore(context, service))) return false;
  if ((await backgroundState(context, service)) !== "running") return false;
  return new Promise((resolve) => {
    execFile(
      "/bin/sh",
      ["-c", `${SANDBOX_PROBE} && ${FUSE_PROBE}`],
      { env: hostEnv(), timeout: 3_000 },
      (error) => resolve(!error),
    );
  });
}

export async function keepPackageCopy(
  { context, env }: { context: BackgroundContext; env: Readonly<Record<string, string>> },
  service: Service,
  bundle: string,
  seconds?: number,
  holdsMaintenance = false,
  signal?: AbortSignal,
): Promise<void> {
  const watch = trialWatchOf(context, service);
  const systemctl = "systemctl" in context ? context.systemctl.program : undefined;
  if (
    !("systemctl" in context) ||
    !systemctl ||
    !watch?.wrap.length ||
    !restoredPackageUnit(context.dataDir, service.file) ||
    basename(bundle) !== LINUX_APP_FILE
  )
    throw new Error("This run cannot start the home's AppImage on trial.");
  const { dataDir } = context;
  if (trialInProgress(dataDir, holdsMaintenance))
    throw new Error("The previous worker update still needs recovery.");
  signal?.throwIfAborted();
  const target = join(dataDir, "app", basename(bundle));
  checkAppTarget(target, null);
  const previous = setAsidePath(dataDir);
  if (
    !(await ownsEffectiveWorker(context, service)) ||
    !(await detachedWorkerCanRestore(context, service))
  )
    throw new Error("This run cannot start the home's AppImage on trial.");
  signal?.throwIfAborted();
  if (!restoredPackageUnit(context.dataDir, service.file))
    throw new Error("This run cannot start the home's AppImage on trial.");
  ownLoginLink(service.file);
  if (!canPrepareBackup(previous)) throw new Error("EEXIST: The worker backup path is occupied.");
  const pairs = setAside(previous, [
    { path: service.file },
    { path: join(dataDir, "installed.json") },
  ]);
  if (pairs.length !== 2) {
    rmSync(previous, { recursive: true, force: true });
    throw new Error("This run cannot save its package service and install record.");
  }
  let kept: string | undefined;
  let trial = false;
  let switching = false;
  let rewriting = false;
  try {
    const publication = packagePublication(previous);
    writePrivate(publication, "unpublished");
    beginTrial(dataDir, target, previous, process.pid, holdsMaintenance);
    trial = true;
    kept = keepApp(bundle, dataDir, {
      beforePublish: (identity) => writePrivate(publication, identity),
    });
    const copy = fetchedLauncher(kept);
    if (!copy) throw new Error("This run could not keep the home's AppImage.");
    const restore = { restore: pairs, remove: [kept], commands: watch.reload(service) };
    const guarded = packageTrialWatch(dataDir, watch, systemctl, restore);
    // Probe again at launch; the service must not let an AppImage launcher fall back to no sandbox.
    const launcher = {
      executable: "/bin/sh",
      args: [
        "-c",
        // i18n-exempt: the systemd launcher’s shell command.
        `${guarded.guard} ${SANDBOX_PROBE} || exit 1; exec "$@"`,
        "infinitary",
        ...guarded.args,
        copy.executable,
        ...copy.args,
      ],
    };
    keepPackageTrialStart(dataDir, launcher);
    const release = reservePackageSwitch(dataDir);
    switching = true;
    await watchTrial(dataDir, guarded.watch, { seconds, required: true, restore });
    if (
      !(await ownsEffectiveWorker(context, service)) ||
      !restoredPackageUnit(dataDir, service.file)
    )
      throw new Error("The package service changed before installing the copy.");
    ownLoginLink(service.file);
    signal?.throwIfAborted();
    rewriting = true;
    rewriteInBackground(context, service, { launcher, env, app: kept, recordFirst: true });
    // Reload without stopping this run; systemd starts the new unit when the run exits.
    if (
      !(await acknowledgeWorkerDefinition(context, service, true)) ||
      !recordedTrialStart(dataDir, service.file)
    )
      throw new Error("The user service could not read the new unit.");
    signal?.throwIfAborted();
    release();
  } catch (error) {
    if (rewriting) {
      await recoverPackageTrial(context, service.file, false, true);
    } else if (!trial || disarmTrial(dataDir, switching)) {
      if (kept) discardPackagePublication(previous, kept);
      rmSync(previous, { recursive: true, force: true });
    }
    throw error;
  }
}
