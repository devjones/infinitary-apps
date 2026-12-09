import { randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { DeviceGrant } from "@shared/devices";
import { REMOTE_ACCESS_DISABLED_REASON } from "@shared/managedPolicy";
import { POLICY_STABLE, type WorkOutcome } from "@shared/remoteLogin";
import { isStableVersion } from "@shared/semver";
import type { ExpectedHome } from "@shared/sshConnection";
import { JoinedHome } from "../devices/joinedHome";
import {
  type BackgroundContext,
  BackgroundRestoreError,
  backgroundService,
  keepWorkerRecovery,
  linuxReadiness,
  pauseInstalledWorker,
  readInstalled,
  recoverWorker,
  restartInBackground,
  resumeInBackground,
  resumePausedWorker,
  type Service,
  serviceLabel,
  stageWorkerRecovery,
  startInBackground,
  type WorkerRecoveryFiles,
  workerPausePending,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import { cleanUp } from "./cleanUp";
import { homePlace } from "./homePlace";
import { checkAppTarget, fetchedLauncher, keepApp, selectedAppName } from "./join";
import { STOPPED_RUN_WAIT_MS, takeFolderWithin } from "./lock";
import { retainOfflineAppImage } from "./retainedAppImages";
import { type Launcher, wantedBy } from "./serviceLifecycle";
import {
  beginWatchedTrial,
  disarmTrial,
  ownsPackageRemovalService,
  putBack,
  reservePackageSwitch,
  resumeAppImageTrial,
  resumeMacTrial,
  setAside,
  setAsidePath,
  trialInProgress,
  trialWatchOf,
  workerRemovalInstall,
} from "./updateTrial";
import { homeLabel } from "./words";
import { workerMaintenanceClaim } from "./workerMaintenance";
import { effectiveWorkerRoute } from "./workerService";
import { detachedWorkerCanRestore } from "./workerWatcher";

/**
 * What the work mode does when its home started it over Remote Login
 * (docs/helper.md, "Started by the home"): the home's own click updated
 * Firstmate here, or removed what Firstmate set up here. Nobody reads
 * Terminal: each answers one typed outcome the home reads
 * (`workOutcomeSchema`), and says nothing for a person.
 *
 * Both stop the background's run first, so the folder is free, and wait a
 * moment for it to go. A run someone started by hand in Terminal keeps the
 * folder: that is `busy`, and the background is loaded again as it was.
 */

const restricted = (): WorkOutcome => ({
  firstmate: "refused",
  reason: REMOTE_ACCESS_DISABLED_REASON,
});

export type FromHomeContext = {
  signal?: AbortSignal;
  dataDir: string;
  /**
   * The home and computer the home expects this folder to run work for:
   * a folder that runs work for another home, or as another computer, is
   * refused (`other-home`) before anything here is touched, so an address
   * that now reaches another Mac never removes or updates its Firstmate.
   */
  expected: ExpectedHome;
  /**
   * Whether this computer runs on the home's own Mac, as the home's list
   * found where it joined from (`onThisMac`), which an update's arguments
   * carry (`--on-home-mac`); absent when the list does not say. Its Update
   * holds its SSH connection to this computer, so nothing here can dial the
   * home to hear it while the update runs.
   */
  onHomeMac?: boolean;
  /** Where this user's agent is and how its service manager is asked; null when nothing is set up in the background. */
  background: BackgroundContext | null;
  /** What the background carries of this process's environment: a development run's stand-ins alone. */
  backgroundEnv: Readonly<Record<string, string>>;
  now?: () => number;
  /** How long to wait for a stopped run to let the folder go. */
  lockWaitMs?: number;
  /** How long a copy kept on trial has to reach the home; the update's wait unless a test says. */
  trialSeconds?: number;
  /** The version this command runs, the copy the home sent on an update. */
  version?: string;
  /**
   * Whether this computer's administrator policy keeps it on stable
   * releases (docs/managed-policy.md, "The update channel"): an update to
   * an alpha is then refused (`policy-stable`) before anything is touched.
   */
  keepsStable?: () => Promise<boolean>;
};

/**
 * Update: keeps the copy the home sent in place of the one kept here, then
 * starts the background from it again. Where the service manager can be
 * asked from outside this run, the update is on trial (docs/helper.md, "A
 * copy that does not start"): the agent's file, the record and the copy
 * kept here are set aside first, and a copy that does not reach the home
 * within the update's wait is taken away and they are put back, so the
 * background starts the one before it again.
 */
export async function updateFromHome(
  context: FromHomeContext,
  fetched: string,
): Promise<WorkOutcome> {
  const { dataDir, background, signal } = context;
  if (signal?.aborted) return restricted();
  const joined = new JoinedHome(dataDir, () => {}).read();
  if (!joined) return { firstmate: "refused", reason: "not-joined" };
  if (!expectedHere(joined.grant, context.expected))
    return { firstmate: "refused", reason: "other-home" };
  // A policy that cannot be read keeps the computer on Stable, as it locks the channel there.
  if (
    context.version &&
    !isStableVersion(context.version) &&
    (await (context.keepsStable?.() ?? Promise.resolve(false)).catch(() => true))
  )
    return { firstmate: "refused", reason: POLICY_STABLE };
  if (signal?.aborted) return restricted();
  if (workerRecoveryPending(dataDir) && (!background || !(await recoverWorker(background))))
    return { firstmate: "refused", reason: "busy" };
  if (signal?.aborted) return restricted();
  if (resumeAppImageTrial(dataDir, background) || resumeMacTrial(dataDir, background))
    return { firstmate: "refused", reason: "busy" };
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return { firstmate: "refused", reason: "busy" };
  try {
    if (trialInProgress(dataDir, true)) return { firstmate: "refused", reason: "busy" };
    const nextLogin = !!(
      background &&
      "systemctl" in background &&
      (await linuxReadiness(background)) === "at-login"
    );
    if (signal?.aborted) return restricted();
    const before = readInstalled(dataDir);
    const held = await takeFolder(context, before.service, nextLogin);
    if (signal?.aborted) {
      held?.release();
      await held?.resume();
      return restricted();
    }
    if (!held) return { firstmate: "refused", reason: "busy" };
    const { release, resume, wasPaused } = held;
    const current = new JoinedHome(dataDir, () => {}).read();
    if (!current || !expectedHere(current.grant, context.expected)) {
      release();
      await resume();
      return { firstmate: "refused", reason: "not-joined" };
    }
    if (trialInProgress(dataDir, true, workerPausePending(dataDir))) {
      release();
      await resume();
      return { firstmate: "refused", reason: "busy" };
    }
    const watch =
      background && before.service && !nextLogin ? trialWatchOf(background, before.service) : null;
    const previous = setAsidePath(dataDir);
    let aside: ReturnType<typeof setAside> = [];
    let kept: string | null = null;
    let staged: WorkerRecoveryFiles | undefined;
    let startWatch: ReturnType<typeof beginWatchedTrial> | undefined;
    let releaseSwitch: (() => void) | undefined;
    const disarm = () => disarmTrial(dataDir, !!releaseSwitch);
    try {
      if (
        watch?.linux &&
        !(await detachedWorkerCanRestore(watch.linux.context, watch.linux.service))
      )
        throw new Error("The worker cannot verify its detached update recovery.");
      signal?.throwIfAborted();
      const transactional = Boolean(background);
      const name = basename(fetched);
      const targetName =
        nextLogin && before.app && name.endsWith(".AppImage")
          ? `infinitary-next-${randomUUID()}.AppImage`
          : selectedAppName(dataDir, fetched, before.app);
      const target = join(dataDir, "app", targetName);
      if (nextLogin && before.app === target)
        throw new Error("A next-login update must stage a different executable.");
      const replacement =
        background &&
        before.service &&
        backgroundService(background, serviceLabel(background.flavor, background.spelling));
      const replacedService =
        replacement && before.service?.label !== replacement.label ? replacement : undefined;
      checkAppTarget(target, before.app);
      if (nextLogin && background && "systemctl" in background)
        retainOfflineAppImage(background, before);
      if (
        before.service &&
        background &&
        "systemctl" in background &&
        target.endsWith(".AppImage") &&
        !nextLogin &&
        !watch
      )
        throw new Error("The worker cannot arm its update watcher.");
      if (
        replacedService &&
        [
          replacedService.file,
          ...(background && "systemctl" in background ? [wantedBy(replacedService.file)] : []),
        ].some((path) => lstatSync(path, { throwIfNoEntry: false }))
      )
        throw new Error("The replacement service already exists.");
      if (watch || transactional)
        aside = setAside(previous, [
          ...(before.service && !nextLogin ? [{ path: before.service.file }] : []),
          { path: join(dataDir, "installed.json") },
          ...(before.app && !nextLogin ? [{ path: before.app }] : []),
        ]);
      const stage = (unpublishedApp?: string) => {
        const files = {
          previous: aside.length ? previous : null,
          pairs: aside,
          remove: before.app === target ? null : target,
          ...(unpublishedApp ? { unpublishedApp } : {}),
        };
        stageWorkerRecovery(dataDir, files, wasPaused);
        staged = files;
      };
      if (transactional && !nextLogin) stage();
      if (watch && before.service) {
        startWatch = beginWatchedTrial(
          dataDir,
          target,
          previous,
          watch,
          {
            seconds: context.trialSeconds,
            resumePrior: wasPaused,
            ...(watch.linux ? { switchingBy: process.pid, required: true } : {}),
            restore: {
              restore: aside,
              remove: [
                ...(before.app === target ? [] : [target]),
                ...(replacedService && watch.mac ? [replacedService.file] : []),
              ],
              commands: watch.reload(before.service),
            },
          },
          Boolean(staged),
          replacedService?.label,
        );
        if (watch.linux) {
          releaseSwitch = reservePackageSwitch(dataDir);
          await startWatch();
        }
      }
      signal?.throwIfAborted();
      kept = keepApp(fetched, dataDir, {
        targetName,
        replacing: before.app,
        ...(nextLogin ? { beforePublish: stage } : {}),
      });
    } catch {
      if (startWatch) disarm();
      if (!staged && kept) rmSync(kept, { recursive: true, force: true });
      kept = null;
    } finally {
      release();
    }
    if (!kept) {
      if (staged && background) await recoverWorker(background, true);
      else if (nextLogin) rmSync(previous, { recursive: true, force: true });
      else {
        if (aside.length) putBack(aside, previous);
        await resume();
      }
      return signal?.aborted ? restricted() : { firstmate: "refused", reason: "not-kept" };
    }
    const launcher = fetchedLauncher(kept);
    keepWhereItRuns(context);
    let restored = true;
    let recovery: BackgroundRestoreError | undefined;
    const state =
      background && launcher
        ? await startInBackground(background, {
            launcher,
            env: context.backgroundEnv,
            app: kept,
            holdsMaintenance: true,
            ...(releaseSwitch ? { ownsTrialSwitch: true } : {}),
            ...(startWatch?.preStart ? { preStart: startWatch.preStart } : {}),
            ...(staged ? { recoveryFiles: staged } : {}),
            ...(nextLogin ? { nextLoginOnly: true } : {}),
            ...(signal ? { signal } : {}),
          }).catch((error: unknown) => {
            if (error instanceof BackgroundRestoreError) recovery = error;
            restored = !recovery;
            return signal?.aborted ? null : ("failed" as const);
          })
        : signal?.aborted
          ? null
          : "none";
    if (!restored) {
      if (!workerRecoveryPending(dataDir))
        keepWorkerRecovery(dataDir, {
          definition: recovery?.restore,
          previous: aside.length ? previous : null,
          pairs: aside,
          remove: before.app === kept ? null : kept,
          resumePrior: wasPaused,
          priorInstall: before,
        });
      if (watch) disarm();
      return signal?.aborted
        ? restricted()
        : signal || nextLogin || !before.service
          ? { firstmate: "refused", reason: "not-kept" }
          : { firstmate: "updated", background: "failed" };
    }
    if (
      staged &&
      background &&
      (state === null ||
        state === "failed" ||
        (before.service && (state === "unavailable" || state === "unknown")))
    ) {
      if (startWatch) disarm();
      if (workerRecoveryPending(dataDir)) await recoverWorker(background, true);
      else if (staged.previous) rmSync(staged.previous, { recursive: true, force: true });
      return state === null
        ? restricted()
        : signal || nextLogin || !before.service
          ? { firstmate: "refused", reason: "not-kept" }
          : { firstmate: "updated", background: state };
    }
    if (state === null) {
      if (watch && !disarm()) return restricted();
      rmSync(kept, { recursive: true, force: true });
      if (aside.length) putBack(aside, previous);
      if (restored) await resume();
      return restricted();
    }
    if (
      background &&
      ((state === "failed" && (signal || !before.service)) ||
        (before.service && signal && (state === "unavailable" || state === "unknown")))
    ) {
      if (watch && !disarm()) return { firstmate: "refused", reason: "not-kept" };
      rmSync(kept, { recursive: true, force: true });
      if (aside.length) putBack(aside, previous);
      await resume();
      return { firstmate: "refused", reason: "not-kept" };
    }
    // A copy under another name - the app on the other side of the Infinitary
    // rename - replaces the one here once the record names it. A background
    // that would not move to it left the one here running as it was.
    if (before.app && before.app !== kept) {
      if (!background) writeInstalled(dataDir, { service: before.service, app: kept });
      const moved = readInstalled(dataDir).app === kept;
      if (!moved) {
        rmSync(kept, { recursive: true, force: true });
        if (watch || signal) {
          if (watch && !disarm()) return { firstmate: "refused", reason: "not-kept" };
          if (aside.length) putBack(aside, previous);
          await resume();
        }
        return { firstmate: "refused", reason: "not-kept" };
      }
      // A manager that logged in during publication can still hold the prior launch path.
      if (!nextLogin) rmSync(before.app, { recursive: true, force: true });
    }
    // Only a copy the background started now can reach the home within the
    // trial's wait; one that starts at the next login, or not at all, is kept
    // with no trial, so the update is not taken back and refused here for good.
    if (startWatch && state === "running") {
      if (releaseSwitch) releaseSwitch();
      else await startWatch();
    } else if (watch ? disarm() : aside.length > 0) {
      rmSync(previous, { recursive: true, force: true });
    }
    return { firstmate: "updated", background: state };
  } finally {
    maintenance();
  }
}

/**
 * The package is already this version. Stop the run and start it again from
 * the installed program, without keeping a copy in the work folder.
 */
export async function restartInstalled(
  context: FromHomeContext,
  launcher: Launcher,
): Promise<WorkOutcome> {
  const { dataDir, background, signal } = context;
  if (signal?.aborted) return restricted();
  const joined = new JoinedHome(dataDir, () => {}).read();
  if (!joined) return { firstmate: "refused", reason: "not-joined" };
  if (!expectedHere(joined.grant, context.expected))
    return { firstmate: "refused", reason: "other-home" };
  if (workerRecoveryPending(dataDir) && (!background || !(await recoverWorker(background))))
    return { firstmate: "refused", reason: "busy" };
  if (signal?.aborted) return restricted();
  if (resumeAppImageTrial(dataDir, background) || resumeMacTrial(dataDir, background))
    return { firstmate: "refused", reason: "busy" };
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return { firstmate: "refused", reason: "busy" };
  try {
    if (trialInProgress(dataDir, true)) return { firstmate: "refused", reason: "busy" };
    const before = readInstalled(dataDir);
    const held = await takeFolder(context, before.service);
    if (signal?.aborted) {
      held?.release();
      await held?.resume();
      return restricted();
    }
    if (!held) return { firstmate: "refused", reason: "busy" };
    const { release, resume } = held;
    const current = new JoinedHome(dataDir, () => {}).read();
    if (!current || !expectedHere(current.grant, context.expected)) {
      release();
      await resume();
      return { firstmate: "refused", reason: "not-joined" };
    }
    release();
    keepWhereItRuns(context);
    let restored = true;
    const state = background
      ? await startInBackground(background, {
          launcher,
          env: context.backgroundEnv,
          app: null,
          holdsMaintenance: true,
          ...(signal ? { signal } : {}),
        }).catch((error: unknown) => {
          restored = !(error instanceof BackgroundRestoreError);
          if (error instanceof BackgroundRestoreError && error.restore)
            keepWorkerRecovery(dataDir, {
              definition: error.restore,
              previous: null,
              pairs: [],
              remove: null,
            });
          return signal?.aborted ? null : ("failed" as const);
        })
      : "none";
    if (restored && workerPausePending(dataDir)) await resume();
    if (state === null) return restricted();
    if (signal && (state === "failed" || state === "unavailable" || state === "unknown"))
      return { firstmate: "refused", reason: "failed" };
    return { firstmate: "updated", background: state };
  } finally {
    maintenance();
  }
}

/**
 * Restart (docs/helper.md, "Restarted by its home"): the service manager
 * stops this folder's run, forcing a stop that hangs, and starts it again
 * from the agent as it is. Nothing is copied or changed here, and the
 * folder is not taken: the run itself may be the stuck program. Refused
 * `not-set-up` with no background here, `not-logged-in` when nobody is
 * logged in as this user, and `failed` when the manager refused.
 */
export async function restartFromHome(context: FromHomeContext): Promise<WorkOutcome> {
  const { dataDir, background, signal } = context;
  if (signal?.aborted) return restricted();
  const enrolled = new JoinedHome(dataDir, () => {}).read()?.grant;
  if (
    enrolled &&
    expectedHere(enrolled, context.expected) &&
    (resumeAppImageTrial(dataDir, background) || resumeMacTrial(dataDir, background))
  )
    return { firstmate: "refused", reason: "busy" };
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return { firstmate: "refused", reason: "busy" };
  try {
    if (trialInProgress(dataDir, true)) return { firstmate: "refused", reason: "busy" };
    const joined = new JoinedHome(dataDir, () => {}).read();
    if (!joined) return { firstmate: "refused", reason: "not-joined" };
    if (!expectedHere(joined.grant, context.expected))
      return { firstmate: "refused", reason: "other-home" };
    const { service } = readInstalled(dataDir);
    if (!background || !service) return { firstmate: "refused", reason: "not-set-up" };
    const state = await restartInBackground(background, service, signal).catch(
      () => "failed" as const,
    );
    if (signal?.aborted) return restricted();
    if (state === "running") return { firstmate: "restarted" };
    return { firstmate: "refused", reason: state === "at-login" ? "not-logged-in" : "failed" };
  } finally {
    maintenance();
  }
}

/**
 * Remove: its home took it off the list. It lets the home go, keeping one
 * note of which, and removes what Firstmate set up here (`cleanUp`), but a
 * working copy that still holds unmerged work. A removal an earlier run
 * could not finish is finished the same way, with the home already gone.
 * Over Remote Login it is not in this user's login session, so a Claude
 * login Firstmate made here is left to the work's own run, which it starts.
 */
export async function removeFromHome(context: FromHomeContext): Promise<WorkOutcome> {
  const { dataDir, background, signal } = context;
  if (signal?.aborted) return restricted();
  const maintenance = workerMaintenanceClaim(dataDir);
  if (!maintenance) return { firstmate: "refused", reason: "busy" };
  try {
    const joinedHome = new JoinedHome(dataDir, () => {});
    const joined = joinedHome.readStrict();
    if (!joined && !joinedHome.unfinished()) return { firstmate: "refused", reason: "not-joined" };
    // A removal that has not finished has let its home go already, whichever it was.
    if (joined && !expectedHere(joined.grant, context.expected))
      return { firstmate: "refused", reason: "other-home" };
    const installed = workerRemovalInstall(dataDir, background);
    if (!installed || !ownsPackageRemovalService(dataDir, background, installed.service, !joined))
      return { firstmate: "refused", reason: "busy" };
    const { service } = installed;
    const pausedService =
      !joined &&
      service?.file.endsWith(".service") &&
      !lstatSync(service.file, { throwIfNoEntry: false })
        ? null
        : service;
    const held = await takeFolder(context, pausedService);
    if (signal?.aborted) {
      held?.release();
      await held?.resume();
      return restricted();
    }
    if (!held) return { firstmate: "refused", reason: "busy" };
    const { release } = held;
    let outcome: WorkOutcome;
    let claudeLater = false;
    try {
      if (!ownsPackageRemovalService(dataDir, background, service, !joined))
        return { firstmate: "refused", reason: "busy" };
      // Noted as not finished until the removal says what it could not remove.
      if (joined)
        joinedHome.leave(
          {
            name: homeLabel(homePlace(joined.grant), joined.name),
            reason: "removed",
            at: (context.now ?? Date.now)(),
          },
          [],
        );
      const { unremoved, claude, ...result } = await cleanUp({
        dataDir,
        background,
        holdsMaintenance: true,
      });
      claudeLater = claude === "later";
      outcome = {
        firstmate: "removed",
        ...result,
        ...(unremoved ? { unremoved: unremoved.slice(0, 64) } : {}),
      };
    } finally {
      release();
    }
    // The Claude login Firstmate made here is signed out only in this user's
    // login session, by the work's own run: started again now, the agent does
    // that and finishes the removal, or does at the next login.
    if (
      claudeLater &&
      service &&
      background &&
      ownsPackageRemovalService(dataDir, background, service)
    )
      await resumeInBackground(background, service);
    return outcome;
  } finally {
    maintenance();
  }
}

/**
 * Keeps the home's word on where this computer runs on the grant, before the
 * agent is set up anew, which reads it (docs/helper.md, "In the background"):
 * one that joined before its home said it, updated before its run heard a
 * welcome, starts at the priority the home's word gives. With no word, the
 * grant stays as it was.
 */
function keepWhereItRuns(context: FromHomeContext): void {
  if (context.onHomeMac === undefined) return;
  new JoinedHome(context.dataDir, () => {}).onHomeMac(context.onHomeMac);
}

function expectedHere(grant: DeviceGrant, expected: ExpectedHome): boolean {
  return grant.homeKey === expected.homeKey && grant.deviceId === expected.deviceId;
}

/**
 * Stops the background's run and takes the folder once it let it go;
 * null, with the background loaded again, while someone else holds it.
 */
async function takeFolder(
  context: FromHomeContext,
  service: Service | null,
  nextLogin = false,
): Promise<{ release: () => void; resume: () => Promise<unknown>; wasPaused: boolean } | null> {
  const { background, dataDir, signal } = context;
  if (signal?.aborted) return null;
  if (
    nextLogin &&
    service &&
    background &&
    "systemctl" in background &&
    (await effectiveWorkerRoute(background, service)) !== "inactive"
  )
    return null;
  const pause =
    !nextLogin && service && background
      ? ownsPackageRemovalService(dataDir, background, service)
        ? await pauseInstalledWorker(background, service, signal)
        : "refused"
      : "unchanged";
  if (pause === "refused") return null;
  const resume = async () => {
    if (
      pause === "paused" &&
      service &&
      background &&
      ownsPackageRemovalService(dataDir, background, service)
    )
      await resumePausedWorker(background, service);
  };
  const release = await takeFolderWithin(
    dataDir,
    context.lockWaitMs ?? STOPPED_RUN_WAIT_MS,
    signal,
  );
  if (!release) await resume();
  return release ? { release, resume, wasPaused: pause === "paused" } : null;
}
