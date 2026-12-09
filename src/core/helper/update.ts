import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  constants,
  cpSync,
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { type Spelling, spellingOfMacApp, workLabelOf } from "@shared/codeNames";
import { FETCH_APP_TYPES } from "@shared/connection";
import { readsFetchAppSystem } from "@shared/contractFeatures";
import { COMPUTER } from "@shared/deviceNames";
import type { DeviceGrant } from "@shared/devices";
import { spellingOfUserDataFolder, userDataFolderOf } from "@shared/userDataFolders";
import type { UpdateDownload, UpdateProgress, WorkUpdateAnswer } from "@shared/workUpdate";
import { defaultClaudeConfigDir } from "../claude/claudeQuota";
import { type DialOptions, fetchFirstmate } from "../devices/dial";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import {
  DOWNLOAD_FETCHED,
  DOWNLOAD_IDLE_SECONDS,
  MAC_DOWNLOAD,
  readDownloadCount,
} from "../devices/remoteDownload";
import type { MoveDeps } from "../folderMove/move";
import { hostEnv } from "../hostEnv";
import { hostPlatform, thisDeviceSystem } from "../platform";
import { atUtilityQos } from "../utilityQos";
import {
  type BackgroundContext,
  backgroundState,
  moveInBackground,
  readInstalled,
  reloadInBackground,
  rewriteInBackground,
  separateMac,
  writeInstalled,
} from "./background";
import { prepareBackup } from "./backupPreparation";
import {
  checkAppTarget,
  fetchedLauncher,
  keepApp,
  reclaimAppStages,
  selectedAppName,
  settleAppPublication,
} from "./join";
import { handBackgroundOver } from "./moveWork";
import { canKeepPackageCopy, keepPackageCopy } from "./packageCopy";
import { homeDialOptions } from "./route";
import { unitExecStartPre } from "./serviceLifecycle";
import {
  beginWatchedTrial,
  claimWorkerInstall,
  deferWorkerInstall,
  disarmTrial,
  previousOf,
  putBack,
  reservePackageSwitch,
  rollbackWatchedTrial,
  setAside,
  setAsidePath,
  type TrialRestore,
  trialInProgress,
  trialWatchOf,
  workerInstallRevision,
} from "./updateTrial";
import { detachedWorkerCanRestore } from "./workerWatcher";

/**
 * Updated by its home over the connection (docs/helper.md, "Updated by its
 * home"): the home's update order brings Firstmate here to the home's own
 * version. Where a command or the home kept a copy of Firstmate here (`app/`),
 * the home's is got with this computer's own key and kept in its place, at
 * the same path the background starts; where another user on the home's Mac
 * runs that Mac's own app, that app is the home's already and nothing is
 * got. Either way the run then ends, and the background - which keeps it
 * running while it is joined - starts it again from what is kept here.
 *
 * Kept here first: a separate Mac that joined by its link at its first
 * launch runs its own installed app, which is not the home's. Its first
 * update keeps the home's copy in `app/` as a command-added Mac keeps one,
 * rewrites its agent to start that copy before the answer goes, and once
 * the run let the folder go has launchd read the agent anew from outside
 * the run (`reloadInBackground`); should that not happen, the agent starts
 * the copy from the next login. The installed app is left as it is. Where
 * launchctl can be asked from outside the run, the update is on trial
 * (docs/helper.md, "A copy that does not start"): the agent's file and the
 * record are put back should the copy not reach the home in time.
 *
 * A home on the other side of the Infinitary rename sends that app, under
 * its own name (FI3-1780 step 2): `Infinitary.app` to a computer that keeps
 * `Firstmate 3000.app`, or back. It is kept beside the one here, and the
 * background moves to it, under that app's own label, before the run ends;
 * the old copy and agent go once the run let the folder go (`afterRun`),
 * kept aside on trial while the new agent runs, and put back with the old
 * agent should the new copy not reach the home in time.
 * An app that keeps its work in another folder - Infinitary's - takes the
 * work there first: once the run let the folder go, the whole data folder
 * moves into that app's own with the one-time move (src/core/folderMove/),
 * and only then does the background move to the copy, in the new folder.
 * A move that cannot be made changes nothing: the copy kept goes, and the
 * background starts this app's run again as it was.
 */

export type UpdateHereOptions = {
  dataDir: string;
  grant: DeviceGrant;
  /**
   * The contract its home said in its welcome: a home that reads the asking
   * computer's system (`readsFetchAppSystem`) is told this computer's, and
   * answers the Firstmate for it.
   */
  homeProtocol?: string | null;
  packageFallback?: boolean;
  /** A recognized package, not an AppImage or an unpackaged run. */
  fromPackage?: boolean;
  /** How long a quiet stretch of the copy may last. */
  timeoutMs?: number;
  now?: () => number;
  /**
   * This user's background and what it carries of the run's environment,
   * which moves to another spelling's app the home sends; none for a run
   * started by hand.
   */
  background?: { context: BackgroundContext; env: Readonly<Record<string, string>> } | null;
  /** How the one-time move runs here (`MoveDeps`); this computer's own unless a test stands in its own. */
  moveDeps?: MoveDeps;
  /** Where notes about the update go: the folder's own log. */
  log?: (line: string) => void;
  /** Lets the copy go part way, as when the run stops (`fetchFirstmate`). */
  signal?: AbortSignal;
  /** How long a new copy has to reach the home before its watcher goes back; the update's wait unless a test says. */
  trialSeconds?: number;
  /**
   * This run is a build of its home's source kept in the work folder
   * (`runsSourceBuild`, ./sourceBuild.ts): its agent starts that build, so a
   * release from the home is kept as a first copy is and the agent moves
   * back to it, with the copy kept here set aside on trial.
   */
  fromSource?: boolean;
};

/**
 * The answer to the home, and what follows once the run let the folder go:
 * the watcher of a trial left behind, launchd reading a rewritten agent
 * anew, or for a copy kept under another name the old copy and the old
 * agent taken away or set aside. Run from that agent, the last step ends
 * this process.
 */
type FinishUpdate = (continueUpdate?: boolean, remoteAccess?: AbortSignal) => Promise<void>;
export type UpdatedHere = WorkUpdateAnswer & { afterRun?: FinishUpdate };

const QUIET_MS = 60_000;

/** A saved unit is not evidence that anything can restart this run. Mac behavior is unchanged. */
export async function canRestart(
  options: Pick<UpdateHereOptions, "background">,
  service: ReturnType<typeof readInstalled>["service"],
): Promise<boolean> {
  if (!service) return false;
  const context = options.background?.context;
  if (context && "systemctl" in context)
    return (await backgroundState(context, service)) === "running";
  return !service.file.endsWith(".service");
}

/**
 * Keeps the home's Firstmate here when a copy is kept, and answers whether
 * a background is set up to start the run again. Rejects, with nothing here
 * changed, when the copy could not be got or kept.
 */
export async function updateHere(options: UpdateHereOptions): Promise<UpdatedHere> {
  const { dataDir, grant } = options;
  if (trialInProgress(dataDir)) throw new Error("The previous update is still on trial.");
  const revision = workerInstallRevision(dataDir);
  const installed = readInstalled(dataDir);
  const first = keepsFirst(options, installed);
  const { chip } = thisDeviceSystem();
  const readsSystem = readsFetchAppSystem(options.homeProtocol ?? "");
  const packageRun = runsSystemPackage(options, installed);
  const packageCopy =
    packageRun &&
    options.fromPackage &&
    readsSystem &&
    chip &&
    options.background &&
    installed.service &&
    (await canKeepPackageCopy(options.background.context, installed.service));
  if (options.packageFallback && packageRun && !packageCopy)
    return { restarts: false, needsPackage: true };
  let afterRun: FinishUpdate | undefined;
  if (installed.app || first || packageCopy) {
    // Unpacked beside the folder's own copy, on the same disk, so keeping it
    // clones rather than copies; deleted whatever happens.
    const into = mkdtempSync(join(dataDir, "update-"));
    try {
      // From the home the way its connection reaches it now: at the route
      // its SSH connection keeps, or the grant's address.
      // It asks for the system of the copy it keeps: a Mac's bundle, or a Linux AppImage.
      const system = packageCopy || installed.app?.endsWith(".AppImage") ? "linux" : "macos";
      const bundle = await getFirstmate(
        grant,
        into,
        {
          timeoutMs: options.timeoutMs ?? QUIET_MS,
          ...homeDialOptions(dataDir, grant, options.now),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        readsSystem && chip ? { system, chip } : undefined,
      );
      options.signal?.throwIfAborted();
      const release = claimWorkerInstall(dataDir, revision);
      try {
        if (packageCopy && options.background && installed.service) {
          await keepPackageCopy(
            options.background,
            installed.service,
            bundle,
            options.trialSeconds,
            true,
            options.signal,
          );
          return { restarts: true };
        }
        afterRun = first
          ? keepFirst(first, bundle, options)
          : await keepHere(options, installed, bundle);
      } finally {
        release();
      }
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  }
  return {
    restarts: await canRestart(options, installed.service),
    ...(afterRun ? { afterRun } : {}),
  };
}

/** What a first copy is kept for: this run's background, its agent and the work folder. */
type FirstCopy = {
  dataDir: string;
  context: BackgroundContext;
  env: Readonly<Record<string, string>>;
  service: NonNullable<ReturnType<typeof readInstalled>["service"]>;
  /** The copy kept here that the agent does not start now: a source build's run replaces it. */
  replaces?: string;
};

/**
 * This Linux computer keeps no copy of its own for the update order to
 * replace. Its hello says `systemPackage` (`system-package-hello`). Unless
 * it can keep a first copy on trial, the update order answers `needsPackage`
 * to a home that understands the package route.
 */
export function runsSystemPackage(
  options: Pick<UpdateHereOptions, "dataDir" | "background" | "fromSource">,
  installed: ReturnType<typeof readInstalled> = readInstalled(options.dataDir),
): boolean {
  return hostPlatform() === "linux" && !installed.app && !keepsFirst(options, installed);
}

/**
 * Whether this update keeps the first copy here ("Kept here first"): no copy
 * is kept, a Mac's agent starts this run, and the home is on another Mac.
 */
function keepsFirst(
  options: Pick<UpdateHereOptions, "dataDir" | "background" | "fromSource">,
  installed: ReturnType<typeof readInstalled>,
): FirstCopy | null {
  const { background } = options;
  if (!installed.service || !background || !("launchctl" in background.context)) return null;
  if (options.fromSource)
    return {
      dataDir: options.dataDir,
      ...background,
      service: installed.service,
      ...(installed.app ? { replaces: installed.app } : {}),
    };
  if (installed.app || !separateMac(options.dataDir)) return null;
  return { dataDir: options.dataDir, ...background, service: installed.service };
}

/**
 * Keeps the home's app as this Mac's first copy and rewrites its agent to
 * start it, then answers what follows once the run let the folder go: launchd
 * reads the agent anew. An app the agent's label is not for changes nothing.
 * With a launchctl that can be asked from outside the run, the agent's file
 * and the record are set aside first, and the update is on trial: a copy
 * that does not reach the home in time is taken away, and the agent starts
 * the installed app again (docs/helper.md, "A copy that does not start").
 */
function keepFirst(
  first: FirstCopy,
  bundle: string,
  options: Pick<UpdateHereOptions, "log" | "trialSeconds" | "signal"> = {},
): () => Promise<void> {
  const { context, service, dataDir } = first;
  options.signal?.throwIfAborted();
  const spelling = spellingOfMacApp(basename(bundle), context.flavor);
  if (!spelling || workLabelOf(spelling, context.flavor) !== service.label)
    throw new Error("The home sent another app than the one that runs here, so nothing changed.");
  const watch = trialWatchOf(context, service);
  const previous = setAsidePath(dataDir);
  // A source build's run replaces the copy kept at the same path: it is set aside whole and put back.
  const target = join(dataDir, "app", basename(bundle));
  const replaced = first.replaces === target;
  checkAppTarget(target, first.replaces ?? null);
  const pairs = watch
    ? setAside(previous, [
        { path: service.file },
        { path: join(dataDir, "installed.json") },
        ...(replaced ? [{ path: target }] : []),
      ])
    : [];
  const reload = () => reloadInBackground(context, service);
  let startWatch: (() => Promise<void>) | undefined;
  let kept: string | null = null;
  try {
    if (watch)
      startWatch = beginWatchedTrial(dataDir, target, previous, watch, {
        seconds: options.trialSeconds,
        restore: {
          restore: pairs,
          remove: replaced ? [] : [target],
          commands: watch.reload(service),
        },
      });
    kept = keepApp(bundle, dataDir, { replacing: first.replaces ?? null });
    rewriteInBackground(context, service, {
      launcher: fetchedLauncher(kept) as NonNullable<ReturnType<typeof fetchedLauncher>>,
      env: first.env,
      app: kept,
    });
  } catch (error) {
    if (startWatch) {
      rollbackWatchedTrial(dataDir, startWatch);
      throw error;
    }
    if (kept && !replaced) rmSync(kept, { recursive: true, force: true });
    if (watch) putBack(pairs, previous);
    throw error;
  }
  return deferWorkerInstall(dataDir, async () => {
    await startWatch?.();
    await reload();
  });
}

/**
 * Keeps an app got for this computer in place of the one here, and answers
 * what follows once the run let the folder go, if anything. The background
 * starts the copy at its path, which names the app.
 */
async function keepHere(
  options: UpdateHereOptions,
  installed: ReturnType<typeof readInstalled>,
  bundle: string,
): Promise<FinishUpdate | undefined> {
  const kept = installed.app as string;
  if (selectedAppName(options.dataDir, bundle, kept) === basename(kept))
    return await keepOnTrial(options, installed, bundle);
  if (otherSpelling(basename(kept), basename(bundle)))
    return keepRenamed(options, installed, bundle);
  throw new Error("The home sent another app than the one kept here, so nothing changed.");
}

/**
 * Keeps an app got for this computer in place of the one here, of the same
 * name. With a background that starts the run again and can be started
 * again from outside its run, the one here stays beside it on trial until the new one reaches the home,
 * and what follows once the run let the folder go is the watcher that goes
 * back otherwise (docs/helper.md, "A copy that does not start"). Without
 * one, nothing would start the previous copy again, so it goes at once.
 */
export async function keepOnTrial(
  options: Pick<UpdateHereOptions, "dataDir" | "background" | "trialSeconds" | "signal">,
  installed: ReturnType<typeof readInstalled>,
  bundle: string,
): Promise<(() => Promise<void>) | undefined> {
  const { dataDir, background } = options;
  const kept = installed.app as string;
  const targetName = selectedAppName(dataDir, bundle, kept);
  // A copy nobody is asked to start now is not on trial: it is kept.
  const { service } = installed;
  const managed = service && background && (await canRestart(options, service));
  options.signal?.throwIfAborted();
  const watch = managed ? trialWatchOf(background.context, service) : null;
  if (!watch) {
    if (managed && kept.endsWith(".AppImage"))
      throw new Error("The worker cannot arm its update watcher.");
    keepApp(bundle, dataDir, { replacing: kept, targetName });
    return undefined;
  }
  if (watch.linux && !(await detachedWorkerCanRestore(watch.linux.context, watch.linux.service)))
    throw new Error("The worker cannot verify its detached update recovery.");
  options.signal?.throwIfAborted();
  const previous = previousOf(kept);
  prepareBackup(previous, (stage) => {
    cpSync(kept, stage, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
    });
    return true;
  });
  let startWatch: ReturnType<typeof beginWatchedTrial> | undefined;
  const restore: TrialRestore = {
    restore: [{ from: previous, to: kept, copy: true }],
    remove: [],
    commands:
      watch.linux && service ? [watch.unload(service.label), ...watch.restart] : watch.restart,
  };
  try {
    startWatch = beginWatchedTrial(dataDir, kept, previous, watch, {
      seconds: options.trialSeconds,
      restore,
      ...(watch.linux ? { switchingBy: process.pid, required: true } : {}),
    });
    if (watch.linux) {
      const release = reservePackageSwitch(dataDir);
      const { context, service: unit } = watch.linux;
      let original: string | undefined;
      try {
        await startWatch();
        options.signal?.throwIfAborted();
        if (!startWatch.preStart) throw new Error("The worker cannot arm its update watcher.");
        const line = unitExecStartPre(startWatch.preStart);
        const text = readFileSync(unit.file, "utf8");
        if (!text.includes("[Service]\n")) throw new Error("The worker unit cannot be guarded.");
        // i18n-exempt: the unit can restore the old executable even if the transient watcher vanished.
        const marker = "# Infinitary AppImage update recovery";
        const definition = text.replaceAll(
          new RegExp(`${marker}\\nExecStartPre=[^\\n]*\\n`, "g"),
          "",
        );
        original = text;
        writePrivate(
          unit.file,
          definition.replace("[Service]\n", () => `[Service]\n${marker}\n${line}\n`),
        );
        if (!(await context.systemctl(["--user", "daemon-reload"])).ok)
          throw new Error("The user service could not read its update guard.");
        options.signal?.throwIfAborted();
        keepApp(bundle, dataDir, { replacing: kept, targetName });
      } catch (error) {
        if (disarmTrial(dataDir, true)) rmSync(previous, { recursive: true, force: true });
        startWatch = undefined;
        if (original !== undefined) {
          writePrivate(unit.file, original);
          if (!(await context.systemctl(["--user", "daemon-reload"])).ok)
            throw new Error("The worker unit is back on disk, but systemd could not reload it.", {
              cause: error,
            });
        }
        throw error;
      }
      release();
      return undefined;
    }
    keepApp(bundle, dataDir, { replacing: kept, targetName });
    return deferWorkerInstall(dataDir, startWatch);
  } catch (error) {
    if (startWatch) rollbackWatchedTrial(dataDir, startWatch);
    else if (!trialInProgress(dataDir, true)) rmSync(previous, { recursive: true, force: true });
    throw error;
  }
}

export type DownloadHereOptions = UpdateHereOptions & {
  download: UpdateDownload;
  /** Each count the download says, about once a second, then that what arrived is being kept. */
  onProgress: (progress: UpdateProgress) => void;
  /** Stops the download, leaving nothing of it. */
  signal: AbortSignal;
  /** No byte moving this long stops it (`DOWNLOAD_IDLE_SECONDS`). */
  idleSeconds?: number;
  /** How long checking and unpacking what arrived may take (`CHECK_MS`). */
  checkMs?: number;
  /** The program that checks the publisher; this Mac's own codesign unless a development run stands in its own. */
  verifier?: string;
};

export type DownloadedHere = DownloadCount & (UpdatedHere | { fallback: "failed" | "mismatch" });
type DownloadCount = { received: number; total?: number };

/** Checking and unpacking what arrived ends within the update's own backstop. */
const CHECK_MS = 30 * 60_000;
/** The system's own publisher check, which `MAC_DOWNLOAD` names. */
const CODESIGN = "/usr/bin/codesign";

/**
 * Downloaded by itself (docs/helper.md, "Updated by its home"; docs/devices.md,
 * "Downloading over the connection"): the home's download order names where
 * its version is published and its SHA-256, and this Mac gets it over HTTPS
 * with the instructions a Mac reached by its address runs (`MAC_DOWNLOAD`):
 * its own curl, the checksum, its own ditto, and its own codesign against
 * the release's publisher. Only a checked, completely unpacked app is kept,
 * as the update order keeps the home's.
 *
 * Anything short of that changes nothing here and answers `fallback`, so the
 * home sends its own copy at once: a download that failed, stopped with no
 * byte moving for `idleSeconds`, or was stopped (`signal`, as when its run
 * stops), or one that did not match its checksum or publisher
 * (`mismatch`). A Linux computer, which keeps getting its copy from its
 * home, answers `fallback` at once; another user on the home's Mac has
 * nothing to get, as with the update order, and a Mac whose agent starts its
 * own installed app downloads its first copy ("Kept here first").
 */
export async function downloadHere(options: DownloadHereOptions): Promise<DownloadedHere> {
  const { dataDir } = options;
  if (trialInProgress(dataDir)) return { fallback: "failed", received: 0 };
  const revision = workerInstallRevision(dataDir);
  const installed = readInstalled(dataDir);
  const first = keepsFirst(options, installed);
  if (!installed.app && !first) return { ...(await updateHere(options)), received: 0 };
  if (installed.app && !installed.app.endsWith(".app")) return { fallback: "failed", received: 0 };
  const into = mkdtempSync(join(dataDir, "update-"));
  let last: DownloadCount = { received: 0 };
  try {
    const code = await runDownload(into, options, (count) => {
      last = count;
      options.onProgress({ ...count, state: "downloading" });
    });
    if (code !== 0) {
      options.log?.(`could not download Infinitary here (${code ?? "stopped"})`);
      return { fallback: code === 7 ? "mismatch" : "failed", ...last };
    }
    const bundle = readdirSync(into).find((entry) => entry.endsWith(".app"));
    if (!bundle) return { fallback: "failed", ...last };
    options.onProgress({ ...last, state: "updating" });
    const got = join(into, bundle);
    options.signal.throwIfAborted();
    const release = claimWorkerInstall(dataDir, revision);
    let afterRun: UpdatedHere["afterRun"];
    try {
      afterRun = first ? keepFirst(first, got, options) : await keepHere(options, installed, got);
    } finally {
      release();
    }
    return {
      restarts: await canRestart(options, installed.service),
      ...last,
      ...(afterRun ? { afterRun } : {}),
    };
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
}

/**
 * Runs the download instructions into `into` and answers how they ended:
 * 0 once a checked app is there, 7 when it did not match, another exit for
 * any other failure, or null when it was stopped. Stopping it - the signal,
 * or checking past its backstop - ends the instructions, whose own exit
 * takes the downloader and its partial file with them.
 */
function runDownload(
  into: string,
  options: DownloadHereOptions,
  onCount: (count: DownloadCount) => void,
): Promise<number | null> {
  const verifier = options.verifier ?? CODESIGN;
  const script = verifier === CODESIGN ? MAC_DOWNLOAD : MAC_DOWNLOAD.split(CODESIGN).join(verifier);
  const { url, sha256 } = options.download;
  const idle = String(options.idleSeconds ?? DOWNLOAD_IDLE_SECONDS);
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", script, "infinitary", into, sha256, url, idle], {
      env: hostEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    let checking: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    };
    if (options.signal.aborted) stop();
    options.signal.addEventListener("abort", stop, { once: true });
    createInterface({ input: child.stdout }).on("line", (line) => {
      // The bytes are all here: checking and unpacking them has the update's backstop.
      if (line === DOWNLOAD_FETCHED) checking ??= setTimeout(stop, options.checkMs ?? CHECK_MS);
      const count = readDownloadCount(line);
      if (count) onCount(count);
    });
    child.once("error", () => resolve(null));
    child.once("close", (code) => {
      clearTimeout(checking);
      options.signal.removeEventListener("abort", stop);
      resolve(options.signal.aborted ? null : code);
    });
  });
}

/** Whether two Mac apps are this app in two spellings, of the same flavor. */
function otherSpelling(kept: string, sent: string): boolean {
  return (["release", "dev"] as const).some(
    (flavor) => spellingOfMacApp(kept, flavor) && spellingOfMacApp(sent, flavor),
  );
}

/**
 * Keeps another spelling's app beside the one here and moves the
 * background to it, under that app's own label. A move the service manager
 * refuses takes the new copy away again, so nothing here changed. Answers
 * what follows once the run let the folder go.
 */
async function keepRenamed(
  options: UpdateHereOptions,
  installed: ReturnType<typeof readInstalled>,
  bundle: string,
): Promise<FinishUpdate> {
  const { dataDir, background, signal } = options;
  signal?.throwIfAborted();
  const old = installed.app as string;
  if (installed.service && !background)
    throw new Error("This run cannot move its background to the home's copy, so nothing changed.");
  const kept = join(dataDir, "app", basename(bundle));
  reclaimAppStages(dataDir, basename(bundle), null);
  checkAppTarget(kept, null);
  if (!installed.service || !background) {
    // Nothing starts it in the background: the next run started here is the new copy.
    let publication = "";
    keepApp(bundle, dataDir, {
      publication: {
        kind: "rename",
        retain: (stage) => {
          publication = stage;
        },
      },
    });
    writeInstalled(dataDir, { service: null, app: kept });
    settleAppPublication(dataDir, publication, true);
    return deferWorkerInstall(dataDir, async () => rmSync(old, { recursive: true, force: true }));
  }
  const { context, env } = background;
  const executable = fetchedLauncher(bundle);
  const launcher = executable && {
    ...executable,
    executable: join(kept, relative(bundle, executable.executable)),
  };
  const spelling = spellingOfMacApp(basename(kept), context.flavor);
  // Work in one of the app's own data folders whose app keeps it in another:
  // the folder moves there before the background does. A folder a test or a
  // development run named stays where it is.
  const from = dirname(dataDir);
  const theirs = spelling && userDataFolderOf(spelling, context.flavor);
  if (theirs && spellingOfUserDataFolder(basename(from)) && theirs !== basename(from)) {
    const to = join(dirname(from), theirs);
    let publication = "";
    keepApp(bundle, dataDir, {
      replacing: null,
      publication: {
        kind: "rename",
        retain: (path) => {
          publication = path;
        },
      },
    });
    const revision = workerInstallRevision(dataDir);
    const at = { from, to, kept, spelling, revision, publication };
    return async (continueUpdate = true, remoteAccess) => {
      if (continueUpdate && !remoteAccess?.aborted)
        await moveThenHandOver({ ...options, background }, at, remoteAccess);
      else discardStagedRename(dataDir, at);
    };
  }
  // On trial where the agent can be asked from outside the run: the record
  // is set aside before the move rewrites it, and the old copy and agent file
  // once the run let the folder go, so a copy that does not reach the home
  // in time is taken away with its agent, and the old one starts again.
  const watch = trialWatchOf(context, installed.service);
  const previous = setAsidePath(dataDir);
  const before = installed.service;
  let startWatch: (() => Promise<void>) | undefined;
  let ownsKept = false;
  let ownsBackup = false;
  let moved: Awaited<ReturnType<typeof moveInBackground>>;
  try {
    if (!spelling || !launcher) throw new Error("Not an app of this flavor.");
    const label = workLabelOf(spelling, context.flavor);
    const unit = join(dirname(before.file), `${label}.plist`);
    if (unit !== before.file && existsSync(unit))
      throw new Error("The replacement service already exists.");
    if (watch) {
      const pairs = setAside(previous, [
        { path: join(dataDir, "installed.json") },
        { path: old },
        { path: before.file },
      ]);
      ownsBackup = true;
      startWatch = beginWatchedTrial(
        dataDir,
        kept,
        previous,
        watch,
        {
          seconds: options.trialSeconds,
          restore: {
            restore: pairs,
            remove: [kept, ...(unit !== before.file ? [unit] : [])],
            commands: [
              ...(unit !== before.file ? [watch.unload(label)] : []),
              ...watch.reload(before),
            ],
          },
        },
        false,
        label,
      );
    }
    keepApp(bundle, dataDir, { replacing: null });
    ownsKept = true;
    moved = await moveInBackground(context, {
      label,
      launcher,
      env,
      app: kept,
      ...(signal ? { signal } : {}),
    });
    if (moved.state !== "running" && moved.state !== "at-login")
      throw new Error("The background refused it.");
  } catch (error) {
    if (startWatch) rollbackWatchedTrial(dataDir, startWatch);
    else {
      if (ownsKept) rmSync(kept, { recursive: true, force: true });
      if (ownsBackup) rmSync(previous, { recursive: true, force: true });
    }
    throw new Error(
      `Infinitary could not start in the background from the home's copy, so nothing changed: ${(error as Error).message}`,
    );
  }
  return deferWorkerInstall(dataDir, async () => {
    if (startWatch && moved.state === "running") await startWatch();
    else if (ownsBackup && (!startWatch || disarmTrial(dataDir)))
      rmSync(previous, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    await moved.retire();
  });
}

/**
 * After the run let the folder go: moves the whole data folder into the
 * kept app's own, then has the background start that copy there, under its
 * label, and the agent before it goes last, which ends this run's process.
 * Anything short of a move leaves both folders as they were and takes the
 * kept copy away, so the background starts this app's run again.
 */
async function moveThenHandOver(
  options: UpdateHereOptions & {
    background: { context: BackgroundContext; env: Readonly<Record<string, string>> };
  },
  at: {
    from: string;
    to: string;
    kept: string;
    spelling: Spelling;
    revision: string;
    publication: string;
  },
  remoteAccess?: AbortSignal,
): Promise<void> {
  const { context, env } = options.background;
  const log = options.log ?? (() => {});
  const { runMove } = await import("../folderMove/move");
  const outcome = await runMove(
    { from: at.from, to: at.to },
    {
      ...(options.moveDeps ?? {
        platform: hostPlatform(),
        claudeConfigDir: defaultClaudeConfigDir(),
        hostname: hostname(),
      }),
      ...(remoteAccess ? { signal: remoteAccess } : {}),
      workerHandoverApp: basename(at.kept),
    },
    undefined,
    () => workerInstallRevision(options.dataDir) === at.revision,
  );
  if (outcome.kind !== "moved") {
    log(
      `could not move the work into ${at.to}, so nothing changed: ${outcome.kind === "refused" ? outcome.refusal.reason : outcome.kind}`,
    );
    discardStagedRename(options.dataDir, at);
    return;
  }
  settleAppPublication(options.dataDir, at.publication, true);
  const work = join(at.to, basename(options.dataDir));
  const launcher = fetchedLauncher(join(work, "app", basename(at.kept)));
  if (!launcher) return;
  if (
    await handBackgroundOver(work, {
      spelling: at.spelling,
      flavor: context.flavor,
      background: () => ({ ...context, dataDir: work, spelling: at.spelling }),
      launcher,
      env,
      log,
    })
  )
    rmSync(join(work, "app", basename(at.publication)), { recursive: true, force: true });
}

function discardStagedRename(dataDir: string, at: { publication: string; revision: string }): void {
  try {
    const release = claimWorkerInstall(dataDir, at.revision, true);
    try {
      settleAppPublication(dataDir, at.publication, false);
    } finally {
      release();
    }
  } catch {
    // The newer owner or the retired profile keeps its files.
  }
}

/**
 * Gets the home's Firstmate into `into` and answers the app it holds: a
 * Mac's bundle, unpacked from the home's gzipped tar or its published zip,
 * or a Linux AppImage, kept as it came (`FETCH_APP_TYPES`).
 */
async function getFirstmate(
  grant: DeviceGrant,
  into: string,
  dial: DialOptions,
  want: Parameters<typeof fetchFirstmate>[3],
): Promise<string> {
  const notWhole = () =>
    new Error(`Infinitary did not arrive whole from the ${COMPUTER.one} that sent it.`);
  let form = "tar" as "tar" | "zip" | "appimage";
  let tar: ChildProcess | null = null;
  let unpacked: Promise<number | null> = Promise.resolve(0);
  let written: Promise<void> = Promise.resolve();
  let kept: Writable | null = null;
  const open = (contentType: string): Writable => {
    const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (type === FETCH_APP_TYPES.zip || type === FETCH_APP_TYPES.appImage) {
      form = type === FETCH_APP_TYPES.zip ? "zip" : "appimage";
      const file = createWriteStream(
        join(into, form === "zip" ? ".firstmate.zip" : LINUX_APP_FILE),
        { mode: 0o700 },
      );
      kept = file;
      written = new Promise((resolve, reject) => {
        file.once("finish", resolve);
        file.once("error", reject);
        // An answer cut short leaves the file open; its catch destroys it, and this settles.
        file.once("close", resolve);
      });
      return file;
    }
    const { file, args } = atUtilityQos("/usr/bin/tar", ["-xzf", "-", "-C", into]);
    const child = spawn(file, args, { env: hostEnv(), stdio: ["pipe", "ignore", "ignore"] });
    tar = child;
    unpacked = new Promise<number | null>((resolve) => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
    });
    child.stdin?.on("error", () => {});
    return child.stdin as Writable;
  };
  try {
    await fetchFirstmate(grant, open, dial, want);
  } catch (error) {
    (tar as ChildProcess | null)?.kill();
    (kept as Writable | null)?.destroy();
    await unpacked;
    await written.catch(() => undefined);
    throw error;
  }
  if (form === "appimage") {
    await written.catch(() => {
      throw notWhole();
    });
    const app = join(into, LINUX_APP_FILE);
    chmodSync(app, 0o700);
    return app;
  }
  if (form === "zip") {
    await written.catch(() => {
      throw notWhole();
    });
    const zip = join(into, ".firstmate.zip");
    const code = await new Promise<number | null>((resolve) => {
      const ditto = spawn("/usr/bin/ditto", ["-x", "-k", zip, into], {
        env: hostEnv(),
        stdio: "ignore",
      });
      ditto.once("error", () => resolve(null));
      ditto.once("close", resolve);
    });
    rmSync(zip, { force: true });
    if (code !== 0) throw notWhole();
  } else if ((await unpacked) !== 0) throw notWhole();
  const bundle = readdirSync(into).find((entry) => entry.endsWith(".app"));
  if (!bundle) throw notWhole();
  return join(into, bundle);
}
