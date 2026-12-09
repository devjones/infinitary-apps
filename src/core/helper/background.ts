import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import type { NetworkInterfaceInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  OWN_IDENTITY,
  type Spelling,
  spellingOfMacApp,
  workLabelOf,
  workLabels,
} from "@shared/codeNames";
import { automaticStartupSchema } from "@shared/devices";
import type { BuildFlavor } from "@shared/userDataFolders";
import { z } from "zod";
import { LINUX_APP_FILE } from "../devices/farSystems";
import { writePrivate } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { shellWord } from "../devices/shellWord";
import { pathsOf } from "../folderMove/due";
import { readMoveRecord, WORKER_HANDOVER } from "../folderMove/record";
import type { TakeOverDeps } from "../folderMove/takeOver";
import { hostEnv } from "../hostEnv";
import { moveLockPathFor } from "../storage/moveLock";
import { isProfileRetired, RETIRED_PROFILE_MARKER } from "../storage/retiredProfile";
import { handOffPreparedBackup } from "./backupPreparation";
import { onHomeMac } from "./homePlace";
import type { SystemdRuntime } from "./linuxStartup";
import {
  bootedAt,
  folderHolder,
  STOPPED_RUN_WAIT_MS,
  shellAdmission,
  takeFolderWithin,
} from "./lock";
import { unitBelongsToFolder, workerUnitTextBelongsToFolder } from "./packageRecoveryFiles";
import {
  agentPlist,
  agentUnit,
  type InBackgroundNow,
  type Launchctl,
  type Launcher,
  launchdLifecycle,
  ownLoginLink,
  plistString,
  runManager,
  type StopAnswer,
  type Systemctl,
  systemdLifecycle,
  systemdUserUnits,
  unitWord,
  wantedBy,
} from "./serviceLifecycle";
import type { ReadSystemdRoute } from "./systemdRoute";
import {
  cancelJournalTrialForRemoval,
  disarmJournalTrial,
  disarmTrial,
  setAsidePath,
  trialInProgress,
  trialPathOf,
} from "./updateTrial";
import {
  createTask,
  pauseWorkTask,
  requestRunStop,
  type Schtasks,
  startRunTask,
  workTaskXml,
  writeTaskFile,
} from "./windowsTask";

import {
  MAINTENANCE_PREFIX,
  workerMaintenanceActive,
  workerMaintenanceClaim,
  workerRecoveryPath,
  workerRecoveryPending,
} from "./workerMaintenance";

import {
  effectiveWorkerRoute,
  linuxHandoverSlot,
  loadedRunDefinition,
  ownsEffectiveWorker,
  pausedRunDefinition,
  retireLinuxWorker,
} from "./workerService";

import { systemdShellOwner } from "./workerWatcher";

export { workerRecoveryPending } from "./workerMaintenance";
export { agentProbe } from "./workerProbe";

/**
 * Running in the background (docs/helper.md, "In the background"): once a
 * user joins, the system's own service manager starts `<app> work run` as
 * that user whenever they are logged in - at login, and again whenever it
 * ends while they are still joined - including while another user is at the
 * screen (captain's pick on FI3-673). Nothing needs an administrator and
 * nothing runs as anyone else. One seam, two adapters:
 *
 * - **launchd** on a Mac: a LaunchAgent in that user's own
 *   `~/Library/LaunchAgents`.
 * - **systemd** on Linux: a user service in that user's own
 *   `~/.config/systemd/user`, wanted by their login (`default.target`).
 * - **Task Scheduler** on Windows: a task in that user's own Task
 *   Scheduler, started at their sign-in and again within a minute of any
 *   end while they are signed in (`workTaskXml`, ./windowsTask.ts).
 *
 * The agent, and the copy of Firstmate a command fetched from its home, are
 * the only things Firstmate puts outside its own data folder. `installed.json`
 * there records both, so removing what Firstmate set up removes exactly
 * those and nothing the person put there.
 */

/**
 * The system's own service manager for this user's background work: launchd
 * on a Mac, this user's own systemd on Linux, whose units live under
 * `configHome` (`$XDG_CONFIG_HOME`, `~/.config` unless the person moved it),
 * or this user's own Task Scheduler on Windows, whose task runs as
 * `account` (`windowsAccount`, ./windowsTask.ts).
 */
export type ServiceManager =
  | { launchctl: Launchctl }
  | {
      systemctl: Systemctl;
      readRoute?: ReadSystemdRoute;
      configHome: string;
      runtime?: () => SystemdRuntime;
      workProgram?: string;
    }
  | { schtasks: Schtasks; account: string };

export type BackgroundContext = {
  flavor: BuildFlavor;
  dataDir: string;
  /**
   * The spelling whose folder `dataDir` is in (`HelperPlace.folderSpelling`):
   * the agent's label follows the folder, so an agent set up while the work
   * is still in an older spelling's folder keeps that spelling's label, and
   * the one-time move hands it to this app's own. This app's own when absent.
   */
  spelling?: Spelling;
  /** The user's home folder, whose `Library/LaunchAgents` holds a Mac's agent. */
  homeDir: string;
  /** The user's number: the agent runs in that user's own session. */
  uid: number;
} & ServiceManager;

/** The agent as `installed.json` records it: its label, and the file it is set up by. */
export type Service = { label: string; file: string };

export { ownsEffectiveWorker, retireLinuxWorker } from "./workerService";

const INSTALLED_FILE = "installed.json";

const installedSchema = z.strictObject({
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

function writeAutomaticStartup(
  dataDir: string,
  state: z.infer<typeof automaticStartupSchema>,
): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writePrivate(join(dataDir, AUTOMATIC_STARTUP_FILE), `${JSON.stringify({ version: 1, state })}\n`);
}

/**
 * This app's agent label: one per flavor, so a development copy never
 * stands in for the installed one (`workLabelOf`, `@shared/codeNames`); for
 * a work folder of another spelling, that spelling's.
 */
export function serviceLabel(flavor: BuildFlavor, spelling: Spelling = OWN_IDENTITY): string {
  return workLabelOf(spelling, flavor);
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

/**
 * The work agent's text: `<app> work run` at login, kept running while the
 * user is joined - while its grant (`home.json`) is in the data folder - so
 * a stop after the home removes it is the last. `interactive` starts it at
 * the priority of an app the person started: a separate Mac's; another
 * user's work on the home's own Mac keeps a throttled daemon's
 * (`separateMac`). What it says goes to the folder's own `service.log`.
 * `env` is what it carries of the joining process's environment: a
 * development run's stand-ins alone.
 */
export function servicePlist(options: {
  label: string;
  launcher: Launcher;
  dataDir: string;
  env: Readonly<Record<string, string>>;
  interactive?: boolean;
}): string {
  return agentPlist({
    label: options.label,
    launcher: options.launcher,
    command: ["work", "run", "--background"],
    keepAlive: { whilePresent: [join(options.dataDir, "home.json")] },
    interactive: options.interactive === true,
    log: join(options.dataDir, "service.log"),
    env: options.env,
  });
}

/**
 * A Linux user's work service: the Mac agent's run, which also runs while a
 * removal it has yet to finish (`left.json`) is in the folder, so a finished
 * removal is its last stop.
 */
export function serviceUnit(options: {
  launcher: Launcher;
  preStart?: Launcher;
  dataDir: string;
  env: Readonly<Record<string, string>>;
}): string {
  return agentUnit({
    title: 'Infinitary\'s work for this user (docs/helper.md, "In the background").',
    description: "Infinitary work",
    launcher: options.launcher,
    ...(options.preStart ? { preStart: options.preStart } : {}),
    command: ["work", "run", "--background"],
    keepAlive: {
      whilePresent: [join(options.dataDir, "home.json"), join(options.dataDir, "left.json")],
    },
    log: join(options.dataDir, "service.log"),
    env: options.env,
  });
}

/**
 * The variable this app's own agent and service set to their label, so the
 * run they start knows it is theirs (`startedByAgent`, src/main/runEnvironment.ts):
 * a run started by hand carries no such mark, and a window following along
 * stops only a run its own agent started (docs/view.md, "Following along").
 */
export const RUN_AGENT_ENV = "INFINITARY_RUN_AGENT";

/** What an agent or service under `label` sets for its run: `env`, and the mark that names it. */
export function runAgentEnv(label: string, env: Readonly<Record<string, string>>) {
  return { ...env, [RUN_AGENT_ENV]: label };
}

/**
 * The service `infinitary start-at-boot` sets up (docs/run.md, "Starting at
 * boot"), the window's run agent too: `<app> run` started by this user's own
 * systemd at their login, and at boot once the user lingers. A failure starts
 * it again ten seconds later, an update's exit 75 among them, so the new
 * version runs; a clean stop (exit 0) and a settings file to fix (exit 78) do
 * not. What it says goes to this user's journal.
 */
export function bootUnit(options: {
  launcher: Launcher;
  settings?: string;
  env: Readonly<Record<string, string>>;
}): string {
  return agentUnit({
    title: 'Infinitary started at boot for this user (docs/run.md, "Starting at boot").',
    description: "Infinitary",
    launcher: options.launcher,
    command: ["run", ...(options.settings ? ["--settings", options.settings] : [])],
    keepAlive: { afterFailure: { preventExit: 78 } },
    env: options.env,
  });
}

/**
 * A Mac's start entry for `infinitary start-at-boot` (docs/run.md, "Starting
 * at boot"): a login agent in this user's own `~/Library/LaunchAgents`, which
 * launchd starts in their logged-in session, at boot too once the Mac logs
 * them in automatically. A run there sees the login keychain unlocked by that
 * log in; a system job started before anyone logs in never does, since macOS
 * keeps the keychain's lock per session (the captain's choice on INF-1659).
 * It is kept to the logged-in session, never a remote connection's. A failure
 * starts it again, an update's exit 75 among them, so the new version runs; a
 * clean stop (exit 0) does not. It runs at the priority of an app the person
 * started, as the home's own work does (INF-247). What it says goes to `log`.
 * The window's own agent for the run it starts is this one too, in the same
 * file while Start at login is on (`startRunAgent`, ./runAgent.ts).
 */
export function bootPlist(options: {
  label: string;
  launcher: Launcher;
  settings?: string;
  log: string;
  env: Readonly<Record<string, string>>;
}): string {
  return agentPlist({
    label: options.label,
    launcher: options.launcher,
    command: ["run", ...(options.settings ? ["--settings", options.settings] : [])],
    keepAlive: { afterFailure: {} },
    aqua: true,
    interactive: true,
    log: options.log,
    env: options.env,
  });
}

/** One system's way of keeping the agent: launchd's or systemd's. */
type Adapter = {
  /** The agent under a label (this app's own unless named), and the file it is set up by. */
  service: (context: BackgroundContext, label?: string) => Service;
  /** Writes the agent's file, and whatever makes it start at login. */
  write: (context: BackgroundContext, service: Service, text: AgentText) => void;
  /** Starts it now, as the system answers: running, at the next login, or failed. */
  load: (
    context: BackgroundContext,
    service: Service,
    signal?: AbortSignal,
  ) => Promise<InBackgroundNow>;
  /** Lets it go once its files are gone; run from the agent itself, this ends its process. */
  unload: (context: BackgroundContext, service: Service) => Promise<void>;
  /** Stops its run without taking it away. */
  pause: (context: BackgroundContext, service: Service) => Promise<WorkerPause>;
  /** Starts it again after a pause that changed nothing. */
  resume: (context: BackgroundContext, service: Service) => Promise<void>;
  /**
   * Stops its run and starts it again, forcing a stop that hangs past the
   * manager's own limit: running once started, at-login with nobody logged
   * in as this user, failed when the manager refused.
   */
  restart: (
    context: BackgroundContext,
    service: Service,
    signal?: AbortSignal,
  ) => Promise<InBackgroundNow>;
  state: (context: BackgroundContext, service: Service) => Promise<InBackgroundNow>;
};

type AgentText = { launcher: Launcher; preStart?: Launcher; env: Readonly<Record<string, string>> };

/**
 * The work agent on each of the three, each kept through its service
 * manager's one lifecycle (./serviceLifecycle.ts, ./windowsTask.ts).
 */
const AGENTS: Record<"launchd" | "systemd" | "schtasks", Adapter> = {
  launchd: {
    service: (context, named) => {
      const label = named ?? serviceLabel(context.flavor, context.spelling);
      return { label, file: join(context.homeDir, "Library", "LaunchAgents", `${label}.plist`) };
    },
    write: (context, service, text) =>
      launchdOf(context).write(
        service,
        servicePlist({
          label: service.label,
          dataDir: context.dataDir,
          interactive: separateMac(context.dataDir),
          ...text,
        }),
      ),
    // A job launchd never started is one the background cannot start, as a
    // refused one. It stays loaded, so a start launchd gives it later still
    // runs the work, which nothing else here runs instead; the window's run
    // agent lets such a job go, since the window runs its first mate itself
    // (`startRunAgent`, ./runAgent.ts).
    load: async (context, service, signal) => {
      const loaded = await launchdOf(context).load(service, undefined, signal);
      return loaded === "never-ran" ? "failed" : loaded;
    },
    unload: async (context, service) => {
      await launchdOf(context).stop(service.label);
    },
    pause: (context, service) => paused(service, launchdOf(context).stop(service.label)),
    resume: async (context, service) => {
      await launchdOf(context).bootstrap(service);
    },
    restart: (context, service, signal) => launchdOf(context).restart(service, signal),
    state: (context, service) => launchdOf(context).state(service.label),
  },
  systemd: {
    service: (context, named) => {
      const label = `${named ?? serviceLabel(context.flavor, context.spelling)}.service`;
      return { label, file: join(systemdUserUnits(configHomeOf(context)), label) };
    },
    write: (context, service, text) => {
      ownLoginLink(service.file);
      systemdOf(context).write(
        service.file,
        serviceUnit({ dataDir: context.dataDir, ...text }),
        true,
      );
    },
    load: (context, service, signal) => systemdOf(context).load(service.label, undefined, signal),
    // Not waited for: run from the service itself, the stop ends this process.
    unload: (context, service) => systemdOf(context).letGo(service.label),
    pause: (context, service) => paused(service, systemdOf(context).pause(service.label)),
    resume: async (context, service) => {
      await systemdOf(context).start(service.label);
    },
    restart: (context, service, signal) => systemdOf(context).restart(service.label, signal),
    state: (context, service) => systemdOf(context).state(service.label),
  },
  /**
   * Task Scheduler's: the task's file, `<label>.xml`, sits in the work folder,
   * where `schtasks /Create /XML` reads it and a removal finds it; the task
   * itself is in this user's own Task Scheduler. Whether it runs is whether
   * Task Scheduler holds the task, never its words, which follow the system's
   * language; `agentProbe` then reads whether a run holds the folder.
   */
  schtasks: {
    service: (context, named) => {
      const label = named ?? serviceLabel(context.flavor, context.spelling);
      return { label, file: join(context.dataDir, `${label}.xml`) };
    },
    write: (context, service, text) => {
      writeTaskFile(
        service.file,
        workTaskXml({ launcher: text.launcher, account: schedulerOf(context).account }),
      );
    },
    load: async (context, service, signal) => {
      const { schtasks } = schedulerOf(context);
      signal?.throwIfAborted();
      if (!(await createTask(schtasks, service))) return "failed";
      signal?.throwIfAborted();
      // Started now, not at the next minute: a run going already is left alone.
      return (await startRunTask(schtasks, service.label)) ? "running" : "failed";
    },
    unload: async (context, service) => {
      await schedulerOf(context).schtasks(["/Delete", "/TN", service.label, "/F"]);
      // Task Scheduler's own end of a task ends its program with no clean stop,
      // so the run is asked to stop itself, as launchd's bootout asks it with a
      // signal; a removal that already took the folder away asks nothing.
      requestRunStop(context.dataDir);
    },
    pause: async (context, service) => {
      const { schtasks } = schedulerOf(context);
      // Off first, so its next minute starts nothing, then the run is asked to stop.
      const result = await pauseWorkTask(schtasks, service);
      if (result === "paused") requestRunStop(context.dataDir);
      return result;
    },
    resume: async (context, service) => {
      const { schtasks } = schedulerOf(context);
      await schtasks(["/Change", "/TN", service.label, "/ENABLE"]);
      await startRunTask(schtasks, service.label);
    },
    // The run is asked to stop itself; the task's repeat starts it again within a minute.
    restart: async (context, service, signal) => {
      if (
        !(await schedulerOf(context).schtasks(["/Query", "/TN", service.label])).ok ||
        signal?.aborted
      )
        return "failed";
      requestRunStop(context.dataDir);
      return "running";
    },
    state: async (context, service) =>
      (await schedulerOf(context).schtasks(["/Query", "/TN", service.label])).ok
        ? "running"
        : "failed",
  },
};

/**
 * A pause's stop, whose check the caller does not throw on: the run it
 * stops lets the data folder go, and the folder's lock is what the pause's
 * caller waits on (`takeFolderWithin`), resuming the agent when it is not let
 * go in time. A stop the service manager kept is said in the log.
 */
async function paused(service: Service, stop: Promise<StopAnswer>): Promise<WorkerPause> {
  const { kept, acknowledged, said } = await stop;
  if (kept)
    console.warn(`[background] ${service.label} was asked to stop and is still held: ${said}`);
  return kept ? "refused" : acknowledged ? "paused" : "unchanged";
}

/**
 * Whether the folder runs work for a home on a separate Mac: its agent then
 * starts the run as an app, and its crewmates' builds and tests run at the
 * run's own priority. On the home's own Mac, or with no grant to read, the
 * run keeps low priority (captain on INF-255). The grant tells
 * (`onHomeMac`): what the home's welcome said and the grant keeps, read
 * each time the agent's file is written and each time the run starts.
 */
export function separateMac(
  dataDir: string,
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  const joined = new JoinedHome(dataDir, () => {}).read();
  return joined ? !onHomeMac(joined.grant, interfaces) : false;
}

function schedulerOf(context: ServiceManager): { schtasks: Schtasks; account: string } {
  if (!("schtasks" in context))
    throw new Error("Task Scheduler is not this computer's service manager.");
  return context;
}

/** The Linux adapter's runtime/session facts, shared by start, status and reconnect. */
export function linuxReadiness(context: BackgroundContext) {
  return systemdOf(context).readiness();
}

function adapterOf(context: BackgroundContext): Adapter {
  return "schtasks" in context
    ? AGENTS.schtasks
    : "systemctl" in context
      ? AGENTS.systemd
      : AGENTS.launchd;
}

function launchdOf(context: BackgroundContext) {
  return launchdLifecycle(launchctlOf(context), context.uid);
}

export function backgroundService(context: BackgroundContext, label: string): Service {
  return adapterOf(context).service(context, label);
}

function systemdOf(context: BackgroundContext) {
  if (!("systemctl" in context)) throw new Error("Not a Linux background context.");
  return systemdLifecycle(context.systemctl, context.uid, context.runtime);
}

function configHomeOf(context: BackgroundContext): string {
  return "configHome" in context ? context.configHome : join(context.homeDir, ".config");
}

export function launchctlOf(context: ServiceManager): Launchctl {
  if (!("launchctl" in context)) throw new Error("launchd is not this computer's service manager.");
  return context.launchctl;
}

/**
 * The files a removal takes away for the agent, in order: a Linux service's
 * link from the login first, so it never starts at another login, then its
 * file; a Mac's agent is its file alone.
 */
export function serviceFiles(service: Service): string[] {
  return service.file.endsWith(".service")
    ? [wantedBy(service.file), service.file]
    : [service.file];
}

/**
 * Sets up the agent and starts it now: `running` once the service manager
 * took it, `at-login` when the user has no login session to give it to (a
 * Terminal reached over SSH while they are not logged in), so it starts the
 * next time they log in, and `failed` when their session is there and still
 * refused it, which no login mends. An agent `installed.json` records under
 * another of the app's labels moves to this app's own (`moveInBackground`).
 * Never run from that agent itself: taking it away would end this process.
 */
export async function startInBackground(
  context: BackgroundContext,
  options: {
    launcher: Launcher;
    env: Readonly<Record<string, string>>;
    app: string | null;
    readiness?: Awaited<ReturnType<typeof linuxReadiness>>;
    signal?: AbortSignal;
    holdsMaintenance?: boolean;
    recoveryFiles?: WorkerRecoveryFiles;
    ownsTrialSwitch?: true;
    preStart?: Launcher;
  },
): Promise<InBackgroundNow> {
  const claim = options.holdsMaintenance ? () => {} : workerMaintenanceClaim(context.dataDir);
  const paused = options.holdsMaintenance && workerPausePending(context.dataDir);
  if (
    !claim ||
    (!options.holdsMaintenance && trialInProgress(context.dataDir, true)) ||
    (workerRecoveryPending(context.dataDir) &&
      (!options.holdsMaintenance || (!options.recoveryFiles && !paused)))
  ) {
    claim?.();
    throw new BackgroundRestoreError("worker-maintenance", {});
  }
  try {
    const moved = await moveInBackground(context, {
      ...options,
      label: serviceLabel(context.flavor, context.spelling),
      recoveryFiles: options.recoveryFiles ?? (options.signal || paused ? pauseFiles : undefined),
    });
    try {
      await moved.retire();
    } catch (error) {
      // i18n-exempt: service-manager diagnostics, not user-facing text.
      console.warn(
        `[background] Replacement is registered; retiring its predecessor failed: ${String(error)}`,
      );
    }
    return moved.state;
  } finally {
    claim();
  }
}

/** Confirm the manager stopped admitting runs and wait for the existing run to release its folder. */
async function stopForRestore(
  context: BackgroundContext,
  service: Service,
  previous?: string,
): Promise<() => void> {
  if ("systemctl" in context) {
    const route = await effectiveWorkerRoute(context, service, true, previous);
    if (
      route === "refused" ||
      (route === "owned" && (await systemdOf(context).stop(service.label)).kept)
    )
      throw new Error(service.label);
  } else if ("schtasks" in context) {
    const disabled = await context.schtasks(["/Change", "/TN", service.label, "/DISABLE"]);
    if (disabled.ok) requestRunStop(context.dataDir);
    else if ((await context.schtasks.lookup?.(service.label)) !== "gone")
      throw new Error(service.label);
  } else if ((await launchdOf(context).stop(service.label)).kept) throw new Error(service.label);
  if (folderHolder(context.dataDir) === process.pid) return () => {};
  const release = await takeFolderWithin(context.dataDir, STOPPED_RUN_WAIT_MS);
  if (!release) throw new Error(service.label);
  return release;
}

/** The previous service or its executable could not be safely restored. */
export class BackgroundRestoreError extends Error {
  constructor(
    label: string,
    options: ErrorOptions,
    readonly stopped = false,
    readonly restore?: WorkerDefinition,
  ) {
    super(label, options);
  }
}

const serviceSchema = z.object({ label: z.string().min(1), file: z.string().min(1) });
const workerDefinitionSchema = z.object({
  service: serviceSchema,
  before: serviceSchema.nullable(),
  priorFile: z.string().nullable(),
  priorLogin: z.boolean(),
});
type WorkerDefinition = z.infer<typeof workerDefinitionSchema>;
const workerRecoverySchema = z.object({
  definition: workerDefinitionSchema.optional(),
  disposalBackup: z
    .string()
    .regex(/^\d+:\d+$/)
    .nullable()
    .optional(),
  pauseOnly: z.literal(true).optional(),
  priorInstall: installedSchema.omit({ version: true }).nullable().optional(),
  enrollment: z.tuple([z.string(), z.string()]).optional(),
  previous: z.string().nullable(),
  pairs: z.array(z.object({ from: z.string(), to: z.string(), copy: z.literal(true).optional() })),
  remove: z.string().nullable(),
});
type WorkerRecovery = z.infer<typeof workerRecoverySchema>;
export type WorkerRecoveryFiles = Omit<
  WorkerRecovery,
  "definition" | "priorInstall" | "enrollment" | "pauseOnly" | "disposalBackup"
>;

function workerEnrollment(dataDir: string): [string, string] | undefined {
  const grant = new JoinedHome(dataDir, () => {}).read()?.grant;
  return grant && [grant.homeKey, grant.deviceId];
}

const pauseFiles: WorkerRecoveryFiles = { previous: null, pairs: [], remove: null };

export function workerPausePending(dataDir: string): boolean {
  const path = workerRecoveryPath(dataDir);
  if (!existsSync(path)) return false;
  try {
    const saved = workerRecoverySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return (
      saved.pauseOnly === true &&
      !saved.definition &&
      saved.previous === null &&
      saved.pairs.length === 0 &&
      saved.remove === null &&
      JSON.stringify(saved.enrollment) === JSON.stringify(workerEnrollment(dataDir)) &&
      JSON.stringify(saved.priorInstall) === JSON.stringify(readInstalled(dataDir))
    );
  } catch {
    return false;
  }
}

export function stageWorkerRecovery(dataDir: string, files: WorkerRecoveryFiles): void {
  if (workerRecoveryPending(dataDir) && !workerPausePending(dataDir))
    throw new Error("Worker recovery is already pending.");
  writePrivate(
    workerRecoveryPath(dataDir),
    JSON.stringify({
      ...files,
      priorInstall: readInstalled(dataDir),
      enrollment: workerEnrollment(dataDir),
    }),
  );
  if (files.previous) handOffPreparedBackup(files.previous);
}

export function clearWorkerRecovery(dataDir: string): void {
  rmSync(workerRecoveryPath(dataDir), { force: true });
}

export function keepWorkerRecovery(dataDir: string, recovery: WorkerRecovery): void {
  const path = workerRecoveryPath(dataDir);
  if (!existsSync(path)) writePrivate(path, JSON.stringify(recovery));
}

/** A later allowed operation may restore the saved worker, but only after a confirmed stop. */
export async function recoverWorker(
  context: BackgroundContext,
  holdsMaintenance = false,
): Promise<boolean> {
  const path = workerRecoveryPath(context.dataDir);
  if (!existsSync(path)) return true;
  const joined = new JoinedHome(context.dataDir, () => {});
  if (!joined.read() && joined.left()) return false;
  if (isProfileRetired(dirname(context.dataDir))) return false;
  const claim = holdsMaintenance ? () => {} : workerMaintenanceClaim(context.dataDir);
  if (!claim) return false;
  try {
    if (!existsSync(path)) return true;
    if (!joined.read() && joined.left()) return false;
    const saved = workerRecoverySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (
      saved.disposalBackup !== undefined ||
      (saved.enrollment &&
        JSON.stringify(saved.enrollment) !== JSON.stringify(workerEnrollment(context.dataDir))) ||
      !ownedRecovery(context, saved) ||
      saved.pairs.some(({ from }) => !existsSync(from))
    )
      return false;
    const prior = saved.definition?.before ?? saved.priorInstall?.service;
    if (saved.pauseOnly && (!prior || !workerPausePending(context.dataDir))) return false;
    const restore = () => restoreRecoveryArtifacts(context, saved);
    if (saved.definition) await restoreWorkerDefinition(context, saved.definition, restore);
    else {
      const priorUnit = prior && saved.pairs.find(({ to }) => to === prior.file);
      const release =
        prior && (saved.pauseOnly || ("systemctl" in context && priorUnit))
          ? await stopForRestore(
              context,
              prior,
              priorUnit ? readFileSync(priorUnit.from, "utf8") : undefined,
            )
          : await takeFolderWithin(context.dataDir, STOPPED_RUN_WAIT_MS);
      if (!release) return false;
      try {
        restore();
      } finally {
        release();
      }
    }
    if (
      !saved.definition &&
      !saved.pauseOnly &&
      prior &&
      "systemctl" in context &&
      !(await systemdOf(context).reload())
    )
      return false;
    if (prior && !(await resumeRestoredService(context, prior))) return false;
    rmSync(path, { force: true });
    if (saved.previous) rmSync(saved.previous, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    claim();
  }
}

function restoreRecoveryArtifacts(
  context: BackgroundContext,
  saved: WorkerRecovery,
  ownsTrialSwitch = false,
): void {
  const { dataDir } = context;
  const prior = saved.definition?.before ?? saved.priorInstall?.service;
  const check = ({ from, to }: WorkerRecovery["pairs"][number]) => {
    if ("systemctl" in context && to === prior?.file) checkWorkerDefinitionWrite(context, to, from);
  };
  for (const pair of saved.pairs) check(pair);
  if (
    !saved.pauseOnly &&
    existsSync(trialPathOf(dataDir)) &&
    !(ownsTrialSwitch
      ? disarmTrial(dataDir, true)
      : disarmJournalTrial(
          dataDir,
          saved.previous,
          saved.remove ?? saved.priorInstall?.app ?? null,
        ))
  )
    throw new Error("The prior update still owns the trial.");
  if (saved.remove) rmSync(saved.remove, { recursive: true, force: true });
  // Keep every backup until the old manager has acknowledged its resume.
  for (const { from, to } of saved.pairs) {
    check({ from, to });
    if ("systemctl" in context && to === prior?.file) {
      writePrivate(to, readFileSync(from));
      continue;
    }
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      force: true,
    });
  }
  if (saved.priorInstall) writeInstalled(dataDir, saved.priorInstall);
  else if (saved.priorInstall === null) rmSync(join(dataDir, "installed.json"), { force: true });
}

function ownedRecovery(context: BackgroundContext, saved: WorkerRecovery): boolean {
  if (isProfileRetired(dirname(context.dataDir))) return false;
  const adapter = adapterOf(context);
  const known = workLabels(context.flavor).map((label) => adapter.service(context, label));
  const same = (a: Service | null, b: Service | null) =>
    a?.file === b?.file && a?.label === b?.label;
  if (
    saved.priorInstall &&
    saved.definition &&
    !same(saved.priorInstall.service, saved.definition.before)
  )
    return false;
  const services = [
    saved.definition?.service,
    saved.definition?.before,
    saved.priorInstall?.service,
  ].filter(Boolean);
  if (
    services.some(
      (service) =>
        !known.some(
          (candidate) => candidate.file === service?.file && candidate.label === service?.label,
        ),
    )
  )
    return false;
  const root = realpathSync(context.dataDir);
  const appDir = join(context.dataDir, "app");
  const inside = (path: string) => {
    if (!isAbsolute(path)) return false;
    const parent = dirname(path);
    const tail = relative(root, realpathSync(parent));
    return tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
  };
  const worker = (path: string) => {
    const name = basename(path);
    return (
      dirname(path) === appDir &&
      inside(path) &&
      (name === LINUX_APP_FILE ||
        Boolean(spellingOfMacApp(name, "dev") || spellingOfMacApp(name, "release")))
    );
  };
  if (
    saved.priorInstall?.app &&
    (!worker(saved.priorInstall.app) || saved.priorInstall.app === saved.remove)
  )
    return false;
  const setAside = saved.previous === setAsidePath(context.dataDir);
  const rejoin =
    saved.previous !== null &&
    dirname(saved.previous) === context.dataDir &&
    /^\.rejoin-[a-zA-Z0-9]{6}$/.test(basename(saved.previous));
  if (saved.previous && (!(setAside || rejoin) || !inside(saved.previous))) return false;
  if (saved.remove && !worker(saved.remove)) return false;
  const seen = new Set<string>();
  return saved.pairs.every(({ from, to }) => {
    if (
      !saved.previous ||
      dirname(from) !== saved.previous ||
      !inside(from) ||
      seen.has(to) ||
      (existsSync(from) && lstatSync(from).isSymbolicLink())
    )
      return false;
    seen.add(to);
    const name = basename(to);
    if (rejoin) return worker(to) && basename(from) === name && saved.remove === null;
    if (to === (saved.definition?.before ?? saved.priorInstall?.service)?.file)
      return basename(from) === `0-${name}`;
    if (to === join(context.dataDir, "installed.json")) {
      if (basename(from) !== `0-${name}` && basename(from) !== `1-${name}`) return false;
      const backed = installedSchema.parse(JSON.parse(readFileSync(from, "utf8")));
      const oldService = saved.definition?.before ?? saved.priorInstall?.service ?? null;
      return (
        same(backed.service, oldService) &&
        (!backed.app || worker(backed.app)) &&
        (!saved.priorInstall || backed.app === saved.priorInstall.app)
      );
    }
    return (
      worker(to) &&
      (!saved.priorInstall?.app || to === saved.priorInstall.app) &&
      (basename(from) === `1-${name}` || basename(from) === `2-${name}`) &&
      to !== saved.remove
    );
  });
}

async function resumeRestoredService(
  context: BackgroundContext,
  service: Service,
): Promise<boolean> {
  if ("systemctl" in context)
    return (await ownsEffectiveWorker(context, service)) && systemdOf(context).start(service.label);
  if ("schtasks" in context) {
    if (!(await context.schtasks(["/Change", "/TN", service.label, "/ENABLE"])).ok) return false;
    return startRunTask(context.schtasks, service.label);
  }
  return launchdOf(context).bootstrap(service);
}

/** A paused worker whose start is refused remains recoverable by the same enrollment. */
export async function resumePausedWorker(
  context: BackgroundContext,
  service: Service,
): Promise<boolean> {
  if (await resumeRestoredService(context, service).catch(() => false)) {
    if (workerPausePending(context.dataDir)) clearWorkerRecovery(context.dataDir);
    return true;
  }
  if (!workerRecoveryPending(context.dataDir))
    stageWorkerRecovery(context.dataDir, { previous: null, pairs: [], remove: null });
  return false;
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

export async function disposeWorkerRecovery(
  context: BackgroundContext,
  holdsMaintenance = false,
  removeTrial = false,
): Promise<boolean> {
  const path = workerRecoveryPath(context.dataDir);
  if (!existsSync(path)) return true;
  const claim = holdsMaintenance ? () => {} : workerMaintenanceClaim(context.dataDir);
  if (!claim) return false;
  try {
    if (!existsSync(path)) return true;
    const saved = workerRecoverySchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (saved.disposalBackup === undefined) {
      if (!ownedRecovery(context, saved)) return false;
      if (
        removeTrial &&
        !cancelJournalTrialForRemoval(
          context.dataDir,
          saved.previous,
          saved.remove ?? saved.priorInstall?.app ?? null,
        )
      )
        return false;
      const service = saved.definition?.service;
      if (service) {
        if ("systemctl" in context) {
          if (!(await retireLinuxWorker(context.dataDir, context, service))) return false;
        } else {
          const release = await stopForRestore(context, service);
          try {
            await discardDefinition(context, service);
          } finally {
            release();
          }
        }
      }
      if (saved.remove) rmSync(saved.remove, { recursive: true, force: true });
      const identity = disposalBackupIdentity(context.dataDir, saved.previous);
      // A retry needs the exact remaining backup, not the files this removal can already have erased.
      writePrivate(path, JSON.stringify({ ...saved, disposalBackup: identity }));
      saved.disposalBackup = identity;
    }
    const identity = disposalBackupIdentity(context.dataDir, saved.previous);
    if (identity !== null) {
      if (!saved.previous || identity !== saved.disposalBackup) return false;
      rmSync(saved.previous, { recursive: true, force: true });
    }
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    claim();
  }
}

async function discardDefinition(context: BackgroundContext, service: Service): Promise<void> {
  for (const file of serviceFiles(service)) rmSync(file, { force: true });
  await adapterOf(context).unload(context, service);
}

function checkWorkerDefinitionWrite(context: BackgroundContext, to: string, from?: string): void {
  ownLoginLink(to);
  if (
    (lstatSync(to, { throwIfNoEntry: false }) && !unitBelongsToFolder(context.dataDir, to)) ||
    (from && !unitBelongsToFolder(context.dataDir, from))
  )
    throw new Error("The worker definition belongs to another folder.");
}

async function restoreWorkerDefinition(
  context: BackgroundContext,
  saved: WorkerDefinition,
  restoreFiles?: () => void,
): Promise<void> {
  const { service, before, priorFile, priorLogin } = saved;
  let stopped = false;
  let release: (() => void) | undefined;
  try {
    const previous = priorFile === null ? undefined : Buffer.from(priorFile, "base64").toString();
    if ("systemctl" in context) {
      checkWorkerDefinitionWrite(context, service.file);
      if (
        before &&
        before.file !== service.file &&
        !(await ownsEffectiveWorker(context, before, true))
      )
        throw new Error(before.label);
      if (before && before.file !== service.file) checkWorkerDefinitionWrite(context, before.file);
    }
    release = await stopForRestore(context, service, previous);
    stopped = true;
    if ("systemctl" in context) {
      if (
        before &&
        before.file !== service.file &&
        !(await ownsEffectiveWorker(context, before, true))
      )
        throw new Error(before.label);
      checkWorkerDefinitionWrite(context, service.file);
      if (before && before.file !== service.file) checkWorkerDefinitionWrite(context, before.file);
      if (previous !== undefined && !workerUnitTextBelongsToFolder(context.dataDir, previous))
        throw new Error("The saved worker definition belongs to another folder.");
    }
    if (before?.label !== service.label) {
      if ("systemctl" in context) {
        // stopForRestore already stopped the verified replacement; a second stop after reload can target another job.
        for (const file of serviceFiles(service)) rmSync(file, { force: true });
      } else await discardDefinition(context, service);
      restoreFiles?.();
      if ("systemctl" in context && !(await systemdOf(context).reload()))
        throw new Error(service.label);
      return;
    }
    if (priorFile !== null) {
      writePrivate(service.file, Buffer.from(priorFile, "base64"));
      if ("schtasks" in context && !(await createTask(context.schtasks, service)))
        throw new Error(service.label);
    } else rmSync(service.file, { force: true });
    restoreFiles?.();
    if ("systemctl" in context) {
      const systemd = systemdOf(context);
      systemd.atLogin(service.file, priorLogin);
      if (!(await systemd.reload())) throw new Error(service.label);
    }
  } catch (cause) {
    throw new BackgroundRestoreError(service.label, { cause }, stopped, saved);
  } finally {
    release?.();
  }
}

/** What a move answers: how the agent it set up started, and what takes the one before it away. */
export type MovedInBackground = {
  state: InBackgroundNow;
  /**
   * Takes away the agent `installed.json` recorded before, when the move put
   * another in its place: its files, then the service manager lets it go.
   * Run from that agent itself, the second step ends this process, so it
   * comes last. Nothing when nothing moved.
   */
  retire: () => Promise<void>;
};

/**
 * Sets up the agent under `label` and starts it. Under the label
 * `installed.json` records already, or with none recorded, that is all, as
 * a join or an update always did. Under another label it is a move, in one
 * step (the Infinitary rename, FI3-1780 step 2): a renamed app's agent, or
 * one coming back to this app, takes the place of the one recorded. The
 * new one is set up and started first, and recorded only once the service
 * manager took it; the old one goes last (`retire`). Their runs never
 * overlap: each works only while it holds the data folder
 * (`src/core/helper/lock.ts`). A new one the service manager refuses is
 * taken away again and the old one started again as it was, so a move
 * that fails changes nothing.
 */
export async function moveInBackground(
  context: BackgroundContext,
  options: {
    label: string;
    launcher: Launcher;
    env: Readonly<Record<string, string>>;
    app: string | null;
    readiness?: Awaited<ReturnType<typeof linuxReadiness>>;
    signal?: AbortSignal;
    recoveryFiles?: WorkerRecoveryFiles;
    ownsTrialSwitch?: true;
    preStart?: Launcher;
    recordAfterLoad?: true | ((service: Service) => Promise<boolean>);
    linuxHandover?: { previousFolder?: string };
  },
): Promise<MovedInBackground> {
  const signal = options.signal;
  signal?.throwIfAborted();
  if ("systemctl" in context) {
    const readiness = options.readiness ?? (await linuxReadiness(context));
    signal?.throwIfAborted();
    if (readiness === "unavailable" || readiness === "unknown") {
      const installed = readInstalled(context.dataDir);
      writeAutomaticStartup(context.dataDir, readiness);
      if (!installed.service) {
        writeInstalled(context.dataDir, { ...installed, app: options.app });
        if (options.recoveryFiles) clearWorkerRecovery(context.dataDir);
      }
      return { state: readiness, retire: async () => {} };
    }
  }
  const adapter = adapterOf(context);
  const service = adapter.service(context, options.label);
  const handover = "systemctl" in context ? options.linuxHandover : undefined;
  if (
    handover &&
    "systemctl" in context &&
    !(await linuxHandoverSlot(context, service, handover.previousFolder))
  )
    return { state: "failed", retire: async () => {} };
  if ("systemctl" in context) ownLoginLink(service.file);
  const text: AgentText = {
    launcher: options.launcher,
    env: options.env,
    ...(options.preStart ? { preStart: options.preStart } : {}),
  };
  const installed = readInstalled(context.dataDir);
  const before = installed.service;
  const transactional = Boolean(signal || options.recoveryFiles);
  const nothing = async () => {};
  const sameLabel = before?.label === service.label;
  const priorSlotStillOwned = async () =>
    !handover ||
    !("systemctl" in context) ||
    !before ||
    sameLabel ||
    Boolean(await linuxHandoverSlot(context, before, handover.previousFolder));
  const priorFile =
    transactional && sameLabel && existsSync(service.file)
      ? readFileSync(service.file).toString("base64")
      : null;
  const rollback: WorkerDefinition = {
    service,
    before,
    priorFile,
    priorLogin: Boolean(
      priorFile && "systemctl" in context && systemdOf(context).startsAtLogin(service.file),
    ),
  };
  const record = () => writeInstalled(context.dataDir, { service, app: options.app });
  const journal = options.recoveryFiles;
  const clearJournal = () => {
    if (journal) rmSync(workerRecoveryPath(context.dataDir), { force: true });
  };
  const provisional = journal && {
    ...journal,
    definition: rollback,
    priorInstall: existsSync(join(context.dataDir, "installed.json")) ? installed : null,
    enrollment: workerEnrollment(context.dataDir),
  };
  if (provisional) {
    const path = workerRecoveryPath(context.dataDir);
    if (existsSync(path)) {
      const staged = workerRecoverySchema.parse(JSON.parse(readFileSync(path, "utf8")));
      const { priorInstall, definition, enrollment, pauseOnly: _pauseOnly, ...files } = staged;
      if (
        definition ||
        JSON.stringify(files) !== JSON.stringify(journal) ||
        (enrollment && JSON.stringify(enrollment) !== JSON.stringify(provisional.enrollment))
      )
        throw new BackgroundRestoreError("worker-maintenance", {});
      provisional.priorInstall = priorInstall ?? provisional.priorInstall;
      writePrivate(path, JSON.stringify(provisional));
    } else keepWorkerRecovery(context.dataDir, provisional);
  }
  const restore = async () => {
    await restoreWorkerDefinition(
      context,
      rollback,
      provisional &&
        (() => {
          restoreRecoveryArtifacts(context, provisional, options.ownsTrialSwitch);
        }),
    );
    if (provisional && before && !(await resumeRestoredService(context, before)))
      throw new BackgroundRestoreError(before.label, {}, true, rollback);
  };
  let state: InBackgroundNow;
  try {
    if (
      handover &&
      "systemctl" in context &&
      (!(await priorSlotStillOwned()) ||
        !(await linuxHandoverSlot(context, service, handover.previousFolder)))
    )
      return { state: "failed", retire: nothing };
    adapter.write(context, service, text);
    if (!transactional && !options.recordAfterLoad && (!before || sameLabel)) record();
    state = handover
      ? await systemdOf(context).load(
          service.label,
          undefined,
          signal,
          async () =>
            (await priorSlotStillOwned()) &&
            (await effectiveWorkerRoute(context, service)) === "owned",
        )
      : await adapter.load(context, service, signal);
    signal?.throwIfAborted();
    // Keep the handover's revision until the manager confirms the destination, not just the request.
    if (
      state === "running" &&
      typeof options.recordAfterLoad === "function" &&
      !(await options.recordAfterLoad(service))
    )
      state = "failed";
    if (state === "running" || state === "at-login") {
      if (
        !(handover && before && !sameLabel) &&
        (transactional || options.recordAfterLoad || (before && !sameLabel))
      )
        record();
    }
  } catch (error) {
    if (!handover && (transactional || (before && !sameLabel))) await restore();
    clearJournal();
    throw error;
  }
  if (transactional && state !== "running" && state !== "at-login") {
    await restore();
    clearJournal();
    return { state, retire: nothing };
  }
  if (!transactional && before && !sameLabel && state !== "running" && state !== "at-login") {
    if (!handover) {
      await discardDefinition(context, service);
      await adapter.resume(context, before);
    }
    clearJournal();
    return { state, retire: nothing };
  }
  clearJournal();
  if ("systemctl" in context) {
    try {
      writeAutomaticStartup(context.dataDir, state === "running" ? "available" : state);
    } catch (error) {
      // i18n-exempt: auxiliary startup status cannot roll back an installed service.
      console.warn(`[background] Could not save automatic startup status: ${String(error)}`);
    }
  }
  if (!before || sameLabel) return { state, retire: nothing };
  return {
    state,
    retire: async () => {
      if (handover && "systemctl" in context) {
        const owner = await linuxHandoverSlot(context, before, handover.previousFolder);
        if (!owner || !(await retireLinuxWorker(owner.dataDir, owner, before)))
          throw new Error(before.label);
        record();
        return;
      }
      for (const file of serviceFiles(before)) rmSync(file, { force: true });
      await adapter.unload(context, before);
    },
  };
}

/**
 * The grants an agent of this work folder may name: its own, and, once the
 * one-time move brought its data folder over from an older one, the older
 * folder's, as named and as the disk resolves it (`pathsOf`).
 */
function grantsOf(dataDir: string): string[] {
  const from = readMoveRecord(dirname(dataDir))?.from;
  return [
    join(dataDir, "home.json"),
    ...(from ? pathsOf(from).map((older) => join(older, basename(dataDir), "home.json")) : []),
  ];
}

/**
 * Writes the agent's file anew for this work folder and records it, without
 * asking the service manager, which reads the file at its next load - the
 * next login: for an agent whose own run cannot set it up anew now, after
 * the one-time move took its folder elsewhere and the agent under this app's
 * own label was refused.
 */
export function rewriteInBackground(
  context: BackgroundContext,
  service: Service,
  options: {
    launcher: Launcher;
    env: Readonly<Record<string, string>>;
    app: string | null;
    /** A watcher already armed can restore the record even if the unit never changes. */
    recordFirst?: true;
    /** A refused handover updates the launch path without consuming the moved installation. */
    definitionOnly?: true;
  },
): void {
  if ("systemctl" in context) ownLoginLink(service.file);
  const record = () => writeInstalled(context.dataDir, { service, app: options.app });
  if (options.recordFirst) record();
  adapterOf(context).write(context, service, { launcher: options.launcher, env: options.env });
  if (!options.recordFirst && !options.definitionOnly) record();
}

/**
 * Has launchd read a Mac's agent file anew and start it, from outside the
 * agent's own run: what an update that rewrote the agent of the run asking
 * does last (`./update.ts`, "Kept here first"). Taking the agent away ends
 * every process of its run but one in a session of its own, so a shell in
 * its own session takes it away and sets it up again, outliving the run; a
 * stand-in asked in this process is asked here, in the same order. Nothing
 * is waited for: run from that agent, the first step ends this process.
 */
export async function reloadInBackground(
  context: BackgroundContext,
  service: Service,
  handover = false,
): Promise<void> {
  if (handover) return reloadMovedWorker(context, service);
  if ("systemctl" in context) {
    const program = context.systemctl.program;
    const run = program && join(dirname(program), "systemd-run");
    if (!run || !existsSync(run)) throw new Error("The worker cannot hand off its own restart.");
    await runManager(run, [
      "--user",
      "--quiet",
      "--collect",
      "--",
      "/bin/sh",
      "-c",
      // i18n-exempt: the transient unit survives the restarting worker's service.
      '"$0" --user daemon-reload && "$0" --user restart "$1"',
      program as string,
      service.label,
    ]).then(({ ok }) => {
      if (!ok) throw new Error("The worker restart was not queued.");
    });
    return;
  }
  if (!("launchctl" in context))
    throw new Error("Only launchd and systemd reload a worker this way.");
  const domain = `gui/${context.uid}`;
  const { launchctl } = context;
  if (!launchctl.program) {
    await launchctl(["bootout", `${domain}/${service.label}`]);
    await launchctl(["bootstrap", domain, service.file]);
    return;
  }
  spawn(
    "/bin/sh",
    [
      "-c",
      '"$0" bootout "$1"; "$0" bootstrap "$2" "$3"',
      launchctl.program,
      `${domain}/${service.label}`,
      domain,
      service.file,
    ],
    { detached: true, stdio: "ignore", env: hostEnv() },
  ).unref();
}

/** A restart may stop its caller, so the exact handover keeps an independent retry owner. */
async function reloadMovedWorker(context: BackgroundContext, service: Service): Promise<void> {
  if ("schtasks" in context) throw new Error("The worker cannot hand off its own restart.");
  const program = "systemctl" in context ? context.systemctl.program : context.launchctl.program;
  if (!program) throw new Error("The worker has no independent service manager.");
  const profile = dirname(context.dataDir);
  const handover = join(profile, WORKER_HANDOVER);
  const record = join(context.dataDir, "installed.json");
  const stage = mkdtempSync(join(context.dataDir, ".worker-reload-"));
  try {
    linkSync(handover, join(stage, "handover"));
    cpSync(service.file, join(stage, "definition"));
    const inode = lstatSync(record, { bigint: true }).ino.toString();
    cpSync(record, join(stage, "installed"));
    const linux = "systemctl" in context;
    const prefix = join(context.dataDir, MAINTENANCE_PREFIX);
    const trial = shellWord(trialPathOf(context.dataDir));
    const recovery = shellWord(workerRecoveryPath(context.dataDir));
    const retired = shellWord(join(profile, RETIRED_PROFILE_MARKER));
    const move = shellWord(moveLockPathFor(profile));
    const app = readInstalled(context.dataDir).app;
    const identity = (path: string) => {
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      // i18n-exempt: exact records are replaced by rename rather than changed in place.
      return stat
        ? `[ "$(inode_of ${shellWord(path)})" = ${stat.ino} ]`
        : `[ ! -e ${shellWord(path)} ]`;
    };
    // i18n-exempt: the detached retry competes with installers before every manager action.
    const guard = `
      ${shellAdmission(prefix, Math.floor((bootedAt() - 2000) / 1000), linux)}
      handover=$2; definition=$3; installed=$4; saved=$1; inode=$6; mine=$saved/admission
      ticket=\${saved##*/}; owner=${shellWord(prefix)}$$-\${ticket#.}.lock
      trap 'rm -f "$owner"; rm -rf "$saved"' EXIT
      inode_of() { ls -id "$1" 2>/dev/null | awk '{print $1}'; }
      owned() {
        [ "$handover" -ef "$saved/handover" ] && cmp -s "$definition" "$saved/definition" &&
          cmp -s "$installed" "$saved/installed" && [ "$(inode_of "$installed")" = "$inode" ] &&
          ${app ? `${identity(app)} &&` : ""} ${identity(join(context.dataDir, "home.json"))} &&
          [ ! -e ${trial} ] && [ ! -e ${trial}.ending ] && [ ! -e ${trial}.going ] &&
          [ ! -e ${recovery} ] && [ ! -e ${retired} ];
      }
      moving() {
        [ -e ${move} ] || return 1
        mover=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' ${move})
        case "$mover" in ''|*[!0-9]*|0) return 0;; esac
        alive ${move} "$mover"
      }
      retry() {
        while owned; do
          code=0; claim || code=$?
          case "$code" in
            0) if ! moving; then owned || exit 0; if "$@"; then rm -f "$owner"; return 0; fi; fi;;
            2) ;;
            *) exit 1;;
          esac
          rm -f "$owner" || exit 1
          sleep 5
        done
        exit 0
      }`;
    const args = ["handover", stage, handover, service.file, record, program, inode];
    if (linux) {
      const run = join(dirname(program), "systemd-run");
      // i18n-exempt: shell retry runs outside the unit it restarts.
      const script = `${guard}
${systemdShellOwner(context.dataDir)}
restart() {
  login=${shellWord(wantedBy(service.file))}
  reload_slot_owned "$1" "$2" "$definition" "$login" && "$1" --user daemon-reload &&
    owned && unit_owned "$1" "$2" "$definition" "$login" && "$1" --user restart "$2"
}
retry restart "$5" "$7"`;
      const out = await runManager(run, [
        "--user",
        "--quiet",
        "--collect",
        "--",
        "/bin/sh",
        "-c",
        script,
        ...args,
        service.label,
      ]);
      if (!out.ok) throw new Error("The worker restart was not queued.");
      return;
    }
    const domain = `gui/${context.uid}`;
    // i18n-exempt: do not boot out a restored job again just because a retry's bootstrap refused.
    const script = `${guard}
      stop() { "$1" bootout "$2" || { "$1" print "$2"; [ "$?" -eq 113 ]; }; }
      start() {
        "$1" bootstrap "$2" "$definition" && return 0
        job=$("$1" print "$3" | sed 's/^[[:space:]]*//')
        printf '%s\\n' "$job" | grep -Fqx -- "path = $definition" && printf '%s\\n' "$job" | grep -Fqx -- "stdout path = $4"
      }
      retry stop "$5" "$8"
      retry start "$5" "$7" "$8" "$9"`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          script,
          ...args,
          domain,
          `${domain}/${service.label}`,
          join(context.dataDir, "service.log"),
        ],
        { detached: true, stdio: "ignore", env: hostEnv() },
      );
      child.once("spawn", resolve);
      child.once("error", reject);
      child.unref();
    });
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/**
 * What a move that stopped partway left beside the agent `installed.json`
 * records, taken away by the run once it holds the data folder: an agent of
 * this flavor under another of the app's labels whose file still names this
 * folder - or the older folder the one-time move brought it from - and a
 * copy of Firstmate in `app/` other than the one recorded. It reads only
 * those labels' files and that folder, so another folder's agent stays.
 * Run from such an agent, letting it go ends this process, as a retire
 * does; the recorded one then runs.
 */
export async function retireStrays(context: BackgroundContext): Promise<void> {
  if (
    workerMaintenanceActive(context.dataDir) ||
    workerRecoveryPending(context.dataDir) ||
    existsSync(join(dirname(context.dataDir), WORKER_HANDOVER))
  )
    return;
  const { service, app } = readInstalled(context.dataDir);
  if (app) {
    const kept = dirname(app);
    let entries: string[] = [];
    try {
      entries = readdirSync(kept);
    } catch {
      // Nothing kept there.
    }
    for (const entry of entries)
      if (join(kept, entry) !== app && /\.app(\.next)?$/.test(entry))
        rmSync(join(kept, entry), { recursive: true, force: true });
  }
  if (!service) return;
  const adapter = adapterOf(context);
  const grants = grantsOf(context.dataDir);
  for (const label of workLabels(context.flavor)) {
    const stray = adapter.service(context, label);
    if (stray.label === service.label) continue;
    let text = "";
    try {
      text = readFileSync(stray.file, "utf8");
    } catch {
      continue;
    }
    if (!grants.some((home) => text.includes(plistString(home)) || text.includes(unitWord(home))))
      continue;
    for (const file of serviceFiles(stray)) rmSync(file, { force: true });
    await adapter.unload(context, stray);
  }
}

/**
 * Takes the agent away: its files first, so it never starts at another
 * login, then the service manager lets it go. Run from the agent itself,
 * the second step ends this process, so it comes last.
 */
export async function stopInBackground(
  context: BackgroundContext,
  service: Service,
): Promise<void> {
  for (const file of serviceFiles(service)) rmSync(file, { force: true });
  await adapterOf(context).unload(context, service);
}

/**
 * Takes away the work's Task Scheduler task when a run finds no home joined
 * and no removal left to finish: Task Scheduler starts that task every
 * minute whatever the folder holds, where launchd starts the run only while
 * `home.json` is there and systemd only while its condition holds. A
 * removal whose `schtasks /Delete` failed leaves the task, so the next run
 * takes it away. Nothing elsewhere: their service managers already stop.
 */
export async function stopUnjoinedTask(context: BackgroundContext): Promise<void> {
  if (!("schtasks" in context)) return;
  await stopInBackground(context, AGENTS.schtasks.service(context));
}

/**
 * Work a newer Infinitary saved (docs/helper.md, "Saved by a newer
 * Infinitary"): the run that found it pauses its agent, so the service
 * manager does not start this version on it again and again; the agent's
 * file stays, so a newer copy's window or an update loads it again. An
 * update's trial still open here is left to its watcher, which goes back
 * to the copy before this one and starts it, and a run that holds the
 * folder - the newer copy's own, while this one was started by hand - is
 * left running. Run from that agent, the pause
 * ends this process, so it comes last.
 */
export async function pauseNewerWork(context: BackgroundContext): Promise<void> {
  const { service } = readInstalled(context.dataDir);
  if (!service || existsSync(trialPathOf(context.dataDir))) return;
  // A live run holds the folder: the newer copy's own, which is left running.
  const holder = folderHolder(context.dataDir);
  if (holder !== null && holder !== process.pid) return;
  await adapterOf(context).pause(context, service);
}

/** Only the pause allowed for this handover can authorize restarting that run. */
export function handoverAgentPauses(
  context: BackgroundContext,
): Pick<TakeOverDeps, "unloadAgent" | "resumeAgent"> {
  const pausedRuns = new Map<string, string>();
  return {
    unloadAgent: async (service, holder) => {
      if (!("systemctl" in context))
        return (await adapterOf(context).pause(context, service)) === "paused";
      if (!service.label.endsWith(".run")) {
        return (
          (await ownsEffectiveWorker(context, service)) &&
          (await adapterOf(context).pause(context, service)) === "paused"
        );
      }
      const definition = await pausedRunDefinition(context, service, holder);
      if (definition === null || (await adapterOf(context).pause(context, service)) !== "paused")
        return false;
      pausedRuns.set(service.file, definition);
      return true;
    },
    resumeAgent: async (service) => {
      if (!("systemctl" in context) || !service.label.endsWith(".run")) {
        await resumeInBackground(context, service);
        return;
      }
      const definition = pausedRuns.get(service.file);
      pausedRuns.delete(service.file);
      if (definition !== undefined && (await loadedRunDefinition(context, service, definition)))
        await adapterOf(context).resume(context, service);
    },
  };
}

export type WorkerPause = "paused" | "unchanged" | "refused";

/** Record the installed worker before pausing it under its maintenance claim. */
export async function pauseInstalledWorker(
  context: BackgroundContext,
  service: Service,
  signal?: AbortSignal,
): Promise<WorkerPause> {
  if (signal?.aborted) return "refused";
  const route = "systemctl" in context ? await effectiveWorkerRoute(context, service) : "owned";
  if (signal?.aborted || route === "refused") return "refused";
  if (route === "inactive" || route === "absent") return "unchanged";
  const staged = !workerRecoveryPending(context.dataDir);
  if (staged)
    keepWorkerRecovery(context.dataDir, {
      ...pauseFiles,
      pauseOnly: true,
      priorInstall: readInstalled(context.dataDir),
      enrollment: workerEnrollment(context.dataDir),
    });
  const result = await adapterOf(context).pause(context, service);
  if (result === "unchanged" && staged && workerPausePending(context.dataDir))
    clearWorkerRecovery(context.dataDir);
  return result;
}

/**
 * Restarts the agent's run (docs/helper.md, "Restarted by its home"): the
 * service manager stops it, forcing a stop that hangs, and starts it again
 * from the agent as it is, with nothing changed. Answers running, at-login
 * when nobody is logged in as this user, or failed.
 */
export async function restartInBackground(
  context: BackgroundContext,
  service: Service,
  signal?: AbortSignal,
): Promise<InBackgroundNow> {
  signal?.throwIfAborted();
  if ("systemctl" in context)
    return systemdOf(context).restart(service.label, signal, () =>
      ownsEffectiveWorker(context, service),
    );
  return adapterOf(context).restart(context, service, signal);
}

/** Starts the agent again after a pause that changed nothing. */
export async function resumeInBackground(
  context: BackgroundContext,
  service: Service,
): Promise<void> {
  if (await ownsEffectiveWorker(context, service))
    await adapterOf(context).resume(context, service);
}

/**
 * Whether the agent runs now, as the home's SSH connection asks it
 * (docs/helper.md, "Through the home's SSH"): `running` while the service
 * manager holds it in this user's session, `at-login` when this user has no
 * login session for it, and `failed` when the session is there and holds no
 * agent, which no login mends. The manager is asked, never its words read.
 */
export async function backgroundState(
  context: BackgroundContext,
  service: Service,
): Promise<InBackgroundNow> {
  return adapterOf(context).state(context, service);
}

/** The system's own launchctl, which a test never reaches. */
export const systemLaunchctl: Launchctl = launchctlAt("/bin/launchctl");

/** A development run's stand-in for launchctl or systemctl, which tests use so no real agent is ever loaded. */
export function launchctlAt(program: string): Launchctl {
  return Object.assign(
    (args: readonly string[], output?: "unicode-xml") => runManager(program, args, output),
    { program },
  );
}

/** This Linux computer's own systemctl, where its search path finds it. */
export function systemSystemctl(program: string): Systemctl {
  return launchctlAt(program);
}
