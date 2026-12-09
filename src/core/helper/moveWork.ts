import { accessSync, constants, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spellingOfMacApp, workLabelOf } from "@shared/codeNames";
import type { MoveDeps } from "../folderMove/move";
import { readMoveRecord, readWorkerHandover, removeWorkerHandover } from "../folderMove/record";
import { type TakeOverDeps, takeOverOlderCopy } from "../folderMove/takeOver";
import { isProfileRetired } from "../storage/retiredProfile";
import {
  type BackgroundContext,
  backgroundService,
  backgroundState,
  handoverAgentPauses,
  moveInBackground,
  readInstalled,
  readInstalledStrict,
  reloadInBackground,
  rewriteInBackground,
  type Service,
  servicePlist,
  serviceUnit,
  writeInstalled,
} from "./background";
import { fetchedLauncher } from "./join";
import { type HelperPlace, workFolderNow } from "./place";
import { type Launcher, wantedBy } from "./serviceLifecycle";
import { trialInProgress, waitForWorkerInstall, workerInstallRevision } from "./updateTrial";
import { taskAction, workTaskStarts, workTaskXml } from "./windowsTask";
import { workerMaintenanceClaim, workerRecoveryPending } from "./workerMaintenance";
import { effectiveWorkerRoute, linuxHandoverSlot } from "./workerService";

/**
 * The work's own part in the one-time move of the Infinitary rename
 * (docs/helper.md, "Under the other name"): a run of this app that finds
 * its work still in an older spelling's folder brings that whole folder
 * into its own with the move engine (src/core/folderMove/move.ts) before it
 * starts, as the app's window does with its hand-over. Then it hands its
 * background to this app's own label, set up anew from the folder the work
 * is in now, and that agent's run takes the work on: an agent names its
 * folder, and only a process other than the agent's own run can set up an
 * agent anew under the same label.
 *
 * An older copy's background work holding the older folder is taken over
 * first, as the window's hand-over does (src/core/folderMove/takeOver.ts):
 * its agent let go, the ordinary stop sent, and the move made once it let
 * the folder go. A run a command started is a first mate the person runs,
 * so, like the older app's window, it is theirs to stop: nobody watches this
 * run. An older work run that does not stop, another move under way, or a
 * move committed and not finished ends this run, and the background starts
 * it again. Any other refusal leaves the work where it is for this run,
 * which goes on from the older folder, and the next run tries again.
 */

export type MoveWorkOptions = {
  /** Where the work is now, with the move due (`HelperPlace.move`). */
  place: HelperPlace;
  /** The background of a work folder whose agent's label is that spelling's; null when nothing is set up in the background. */
  background: (dataDir: string, spelling: HelperPlace["spelling"]) => BackgroundContext | null;
  /** How this app starts itself, for an agent with no copy of Firstmate kept beside the work. */
  launcher: Launcher;
  /** What the background carries of this process's environment. */
  env: Readonly<Record<string, string>>;
  deps: MoveDeps;
  runningService?: string;
  /** Stand-ins for the take-over's reads and signals, as a test gives them. */
  takeOver?: Partial<TakeOverDeps>;
  log: (line: string) => void;
};

export type MovedWork =
  /** The work is in this app's own folder now, and this run goes on from it. */
  | { kind: "here"; dataDir: string }
  /** The background under this app's own label runs the work now: this run ends. */
  | { kind: "handed-over" }
  /** Left where it is this time: this run goes on from the older folder. */
  | { kind: "stayed"; dataDir: string }
  /** Held up by another process: this run ends, and the background starts it again. */
  | { kind: "later" };

export async function moveWork(options: MoveWorkOptions): Promise<MovedWork> {
  const { place, log } = options;
  const move = place.move;
  if (!move) {
    if (
      pendingWorkerHandover(place.dataDir) &&
      (await handBackgroundOver(place.dataDir, { ...options, ...place }))
    )
      return { kind: "handed-over" };
    return { kind: "here", dataDir: place.dataDir };
  }
  const stay = (why: string): MovedWork => {
    log(`the work stays in ${move.from} for now: ${why}`);
    return { kind: "stayed", dataDir: place.dataDir };
  };
  const ownLabel = workLabelOf(place.spelling, place.flavor);
  // An agent already under this app's own label that names the older folder
  // is this run's own: once the folder moved it could not be set up anew.
  const before = readInstalled(place.dataDir).service;
  if (place.dataDir !== join(move.to, "work") && before?.label === ownLabel)
    return stay("its agent is under this app's own label already");
  // The move itself loads only when one is due.
  const { runMove } = await import("../folderMove/move");
  const moveDeps = options.deps;
  let outcome = await runMove(move, moveDeps);
  // Starts the agent a take-over let go again, for a run that ends without
  // the work before anything was committed: on `stay` this run carries the
  // work from the older folder itself, and once committed the older folder
  // is a frozen recovery copy that nothing should start on again.
  let resumeOnLater = async () => {};
  if (outcome.kind === "refused" && outcome.refusal.reason === "old-work-running") {
    const background = options.background(place.dataDir, place.folderSpelling);
    const deps: TakeOverDeps = {
      platform: options.deps.platform,
      hostname: options.deps.hostname,
      ...(options.deps.alive ? { alive: options.deps.alive } : {}),
      ...(background ? handoverAgentPauses(background) : {}),
      ...options.takeOver,
    };
    const taken = await takeOverOlderCopy(move.from, deps);
    const resume = async (service: Service | undefined) => {
      if (service && !isProfileRetired(move.from))
        await deps.resumeAgent?.(service).catch(() => {});
    };
    if (taken.kind === "stopped") {
      // i18n-exempt: a note in the work's own log, which a person reading a fault reads in English
      log(
        `stopped the older copy's ${taken.copy === "work" ? "background work" : "run"} holding ${move.from}${taken.unloaded ? `, after letting its agent ${taken.unloaded.label} go` : ""}`,
      );
      resumeOnLater = () => resume(taken.unloaded);
      outcome = await runMove(move, moveDeps);
    } else if (taken.kind === "still-running") {
      // i18n-exempt: a note in the work's own log, which a person reading a fault reads in English
      log(`the older copy holding ${move.from} did not stop when asked`);
      await resume(taken.unloaded);
      return { kind: "later" };
    }
  }
  if (outcome.kind === "refused") {
    const { refusal } = outcome;
    if (refusal.reason === "busy" || refusal.reason === "old-work-running") {
      await resumeOnLater();
      return { kind: "later" };
    }
    // Committed and not finished: the next run finishes it.
    if (refusal.reason === "failed" && refusal.committed) {
      log(`the move of ${move.from} stopped after it was committed: ${refusal.detail}`);
      return { kind: "later" };
    }
    return stay(refusal.reason === "failed" ? refusal.detail : refusal.reason);
  }
  if (outcome.kind === "ask")
    return stay("both folders hold saved work, which the window asks about");
  const now = workFolderNow({
    appData: dirname(move.to),
    spelling: place.spelling,
    flavor: place.flavor,
  });
  if (now.dataDir !== join(move.to, "work")) return stay("its work is not in this app's folder");
  log(`moved the work from ${move.from} into ${move.to}`);
  return (await handBackgroundOver(now.dataDir, { ...options, ...place }))
    ? { kind: "handed-over" }
    : { kind: "here", dataDir: now.dataDir };
}

export type BackgroundHandOver = Pick<HelperPlace, "spelling" | "flavor"> &
  Pick<MoveWorkOptions, "background" | "launcher" | "env" | "log" | "runningService">;

function runnable(context: BackgroundContext, launcher: Launcher): boolean {
  try {
    accessSync(launcher.executable, "schtasks" in context ? constants.F_OK : constants.X_OK);
    return statSync(launcher.executable).isFile();
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return false;
    throw error;
  }
}

async function isDestinationAgent(
  context: BackgroundContext,
  service: Service,
  launcher: Launcher,
): Promise<boolean> {
  if (!runnable(context, launcher)) return false;
  const { file, label } = service;
  if ("schtasks" in context) {
    const current = await context.schtasks(["/Query", "/TN", label, "/XML"], "unicode-xml");
    const actual = current.ok && taskAction(current.output);
    const expected = taskAction(workTaskXml({ launcher, account: context.account }));
    return Boolean(
      actual &&
        expected &&
        actual.command === expected.command &&
        actual.args === expected.args &&
        (workTaskStarts(current.output, context.account) ||
          (context.schtasks.accountSid &&
            workTaskStarts(current.output, context.account, await context.schtasks.accountSid()))),
    );
  }
  let actual: string;
  try {
    actual = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if ("systemctl" in context) {
    // i18n-exempt: compare the launcher, enrollment wrapper and log target from the actual unit.
    const route = (text: string) =>
      text
        .split("\n")
        .filter((line) => /^(ExecStart|ExecCondition|StandardOutput)=/.test(line))
        .join("\n");
    if (route(actual) !== route(serviceUnit({ ...context, launcher, env: {} }))) return false;
    if ((await effectiveWorkerRoute(context, service)) !== "owned") return false;
    const active = await context.systemctl([
      "--user",
      "show",
      "--property=ActiveState",
      "--value",
      label,
    ]);
    if (!active.ok || active.output.trim() !== "active") return false;
    try {
      return readlinkSync(wantedBy(file)) === file;
    } catch (error) {
      if (["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }
  const expected = servicePlist({ ...context, label: service.label, launcher, env: {} });
  // i18n-exempt: compare just the generated plist's launch arguments and enrollment condition.
  const target = (text: string) => text.match(/<key>ProgramArguments<\/key>[\s\S]*?<\/array>/)?.[0];
  const enrollment = (text: string) =>
    text.match(/<key>KeepAlive<\/key>[\s\S]*?<\/dict>\s*<\/dict>/)?.[0];
  if (target(actual) !== target(expected) || enrollment(actual) !== enrollment(expected))
    return false;
  const state = await backgroundState(context, service);
  if (state !== "running") return state === "at-login";
  // A loaded job can still hold the old definition after its file was rewritten.
  const { ok, output } = await context.launchctl(["print", `gui/${context.uid}/${service.label}`]);
  const lines = output.split("\n").map((line) => line.trim());
  return (
    ok &&
    lines.includes(`path = ${file}`) &&
    lines.includes(`program = ${launcher.executable}`) &&
    // i18n-exempt: property in launchctl's output.
    lines.includes(`stdout path = ${join(context.dataDir, "service.log")}`)
  );
}

/**
 * Hands the background to this app's own label, set up anew from the work
 * folder it moved into; the agent recorded before it goes last, which ends
 * this run when it is that agent's own. The work run calls it after its
 * move, and so does the window's hand-over, so the older agent's file does
 * not start the older program again at the next login. True once the new
 * agent runs the work. With no agent, or one under this app's label
 * already, nothing changes. A new agent the service manager refuses leaves
 * the one before as it was, its file naming this folder, and the next run
 * tries again.
 */
export function pendingWorkerHandover(dataDir: string) {
  const profile = dirname(dataDir);
  if (basename(dataDir) !== "work") return;
  const record = readMoveRecord(profile);
  if (record?.state !== "done" || record.to !== profile) return;
  const workerHandover = readWorkerHandover(profile);
  if (workerHandover) return { ...record, workerHandover };
}

export async function handBackgroundOver(
  dataDir: string,
  options: BackgroundHandOver,
  revision?: string,
): Promise<boolean> {
  const pending = pendingWorkerHandover(dataDir);
  const expected = revision ?? pending?.workerHandover?.revision;
  if (!expected || (pending && pending.workerHandover?.revision !== expected)) return false;
  const label = workLabelOf(options.spelling, options.flavor);
  const settle = () => {
    if (pending) removeWorkerHandover(dirname(dataDir));
  };
  let release: () => void;
  try {
    release = await waitForWorkerInstall(dataDir, expected);
  } catch {
    // A separately committed replacement can settle the old obligation, not run it again.
    const claim = pending && workerMaintenanceClaim(dataDir);
    if (claim) {
      try {
        const { service, app } = readInstalledStrict(dataDir);
        const background = options.background(dataDir, options.spelling);
        if (
          pendingWorkerHandover(dataDir)?.workerHandover?.revision === expected &&
          !workerRecoveryPending(dataDir) &&
          !trialInProgress(dataDir, true) &&
          background &&
          service?.label === backgroundService(background, label).label &&
          service.file === backgroundService(background, label).file &&
          workerInstallRevision(dataDir) !== expected
        ) {
          if (
            await isDestinationAgent(background, service, fetchedLauncher(app) ?? options.launcher)
          )
            settle();
        }
      } finally {
        claim();
      }
    }
    return false;
  }
  try {
    const installed = readInstalledStrict(dataDir);
    const background = options.background(dataDir, options.spelling);
    if (pending && pendingWorkerHandover(dataDir)?.workerHandover?.revision !== expected)
      return false;
    if (!installed.service) {
      settle();
      return false;
    }
    if (!background) return false;
    const kept = pending?.workerHandover?.app;
    if (
      kept &&
      (basename(kept) !== kept || spellingOfMacApp(kept, options.flavor) !== options.spelling)
    )
      return false;
    const app = kept ? join(dataDir, "app", kept) : installed.app;
    const launcher = fetchedLauncher(app) ?? (kept ? undefined : options.launcher);
    if (!launcher || !runnable(background, launcher)) return false;
    const destination = backgroundService(background, label);
    const sameLabel = installed.service.label === destination.label;
    if (sameLabel && installed.service.file !== destination.file) return false;
    const previousFolder = pending && join(pending.from, "work");
    if (
      "systemctl" in background &&
      (!(await linuxHandoverSlot(background, destination, previousFolder)) ||
        (!sameLabel && !(await linuxHandoverSlot(background, installed.service, previousFolder))))
    )
      return false;
    const alreadyThere =
      sameLabel && (await isDestinationAgent(background, installed.service, launcher));
    if (alreadyThere) {
      if (installed.app !== app) writeInstalled(dataDir, { service: destination, app });
    } else {
      if (
        sameLabel &&
        !("schtasks" in background) &&
        options.runningService === destination.label
      ) {
        if (
          !("launchctl" in background ? background.launchctl.program : background.systemctl.program)
        )
          return false;
        rewriteInBackground(background, destination, {
          launcher,
          env: options.env,
          app,
          definitionOnly: true,
        });
        await reloadInBackground(background, destination, Boolean(pending));
        return true;
      }
      const moved = await moveInBackground(background, {
        label,
        launcher,
        env: options.env,
        app,
        ...("systemctl" in background ? { linuxHandover: { previousFolder } } : {}),
        recordAfterLoad:
          "launchctl" in background
            ? true
            : (service) => isDestinationAgent(background, service, launcher),
      });
      if (moved.state !== "running" && moved.state !== "at-login") {
        if (!sameLabel && !("systemctl" in background))
          rewriteInBackground(background, installed.service, {
            launcher,
            env: options.env,
            app,
            ...(pending ? { definitionOnly: true } : {}),
          });
        options.log("could not start the background under this app's own label");
        return false;
      }
      try {
        await moved.retire();
      } catch (error) {
        if (!("systemctl" in background)) throw error;
        return false;
      }
      if (moved.state === "at-login" && !("launchctl" in background)) return false;
    }
    if (
      kept &&
      installed.app &&
      dirname(installed.app) === join(dataDir, "app") &&
      installed.app !== app &&
      spellingOfMacApp(basename(installed.app), options.flavor)
    )
      rmSync(installed.app, { recursive: true, force: true });
    settle();
    return !alreadyThere;
  } finally {
    release();
  }
}
