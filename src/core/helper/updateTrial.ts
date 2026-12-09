import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { UPDATE_RETURN_MS } from "@shared/workUpdate";
import { z } from "zod";
import { writePrivate } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { shellWord } from "../devices/shellWord";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { isProfileRetired } from "../storage/retiredProfile";
import type { BackgroundContext, Service } from "./background";
import {
  workerMaintenanceActive,
  workerMaintenanceClaim,
  workerRecoveryPending,
} from "./workerMaintenance";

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
const SET_ASIDE = "before-update";

const restoreSchema = z.strictObject({
  restore: z.array(
    z.strictObject({ from: z.string(), to: z.string(), copy: z.literal(true).optional() }),
  ),
  remove: z.array(z.string()),
  commands: z.array(z.array(z.string()).min(1)),
});

const trialSchema = z.strictObject({
  version: z.literal(1),
  id: z.uuid().optional(),
  packageInstaller: z.number().int().positive().optional(),
  macRollback: z.strictObject({ due: z.number().int(), restore: restoreSchema }).optional(),
  /** The copy the background starts: the new one while the trial lasts. */
  app: z.string().min(1),
  /** The copy it replaced, kept until the new one reached the home. */
  previous: z.string().min(1),
});
type Trial = z.infer<typeof trialSchema>;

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
): void {
  if (trialInProgress(dataDir, holdsMaintenance, ownsRecovery))
    throw new Error("An update is already on trial.");
  const trial: Trial = { version: 1, id: randomUUID(), app, previous, packageInstaller };
  const path = trialPath(dataDir);
  const claim = claimPath(path, trial);
  const text = `${JSON.stringify(trial, null, 2)}\n`;
  writePrivate(claim, text);
  try {
    writePrivate(path, text);
  } catch (error) {
    rmSync(claim, { force: true });
    throw error;
  }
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
  const claim = claimPath(path, trial);
  const ending = `${claim}.ending`;
  try {
    renameSync(claim, ending);
  } catch {
    if (!existsSync(ending)) {
      if (!ownsSwitch || !trial?.packageInstaller) return "restoring";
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
  if (trial?.macRollback) rmSync(`${claim}.watch`, { force: true });
  return "ended";
}

/** A synchronous rollback owns the trial but still needs its backup. */
export function disarmTrial(dataDir: string, ownsSwitch = false): boolean {
  return takeTrial(dataDir, undefined, ownsSwitch) !== "restoring";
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
  if (trial.packageInstaller && existsSync(`${claimPath(path, trial)}.going`))
    return packageWatcherUnit(trial);
}

/** A restarted package holds the worker lock: its prior installer cannot still write. */
export async function recoverPackageTrial(
  dataDir: string,
  unit: string,
  reload: () => Promise<boolean>,
  abandonedRollback = false,
): Promise<boolean> {
  const release = workerMaintenanceClaim(dataDir);
  if (!release) return false;
  try {
    const path = trialPath(dataDir);
    if (!existsSync(path)) return false;
    const trial = readTrial(path);
    if (!trial.packageInstaller) return false;
    const claim = claimPath(path, trial);
    const ending = `${claim}.ending`;
    if (!existsSync(ending)) {
      const available = [
        claim,
        `${claim}.switching`,
        ...(abandonedRollback ? [`${claim}.going`] : []),
      ];
      const owned = available.find((at) => existsSync(at));
      if (!owned) return false;
      try {
        renameSync(owned, ending);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    const pairs = savedFiles(trial.previous, [unit, join(dataDir, "installed.json")]);
    if (pairs.some(({ from }) => !existsSync(from)))
      throw new Error("The trial backup is incomplete.");
    putBack(pairs);
    rmSync(trial.app, { force: true });
    writePrivate(wentBackPath(dataDir), readFileSync(ending));
    if (!(await reload()))
      throw new Error("The package unit is back on disk, but systemd could not reload it.");
    discardBackup(trial);
    rmSync(path, { force: true });
    rmSync(ending, { force: true });
    return true;
  } finally {
    release();
  }
}

export function endTrial(dataDir: string): boolean {
  if (workerMaintenanceActive(dataDir) || workerRecoveryPending(dataDir)) return false;
  return takeTrial(dataDir, discardBackup) === "ended";
}

/** Do not remove units while a watcher that won the claim can still restore them. */
export function cancelTrialForRemoval(dataDir: string): boolean {
  if (takeTrial(dataDir, discardBackup) === "restoring") return false;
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
type RestorePair = { from: string; to: string; copy?: true };

export type TrialRestore = {
  restore: readonly RestorePair[];
  remove: readonly string[];
  commands: readonly (readonly string[])[];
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
  },
  restore: TrialRestore,
): string {
  const q = shellWord;
  const trial = q(at.trial);
  const claim = q(at.claim);
  const going = q(`${at.claim}.going`);
  const switching = q(`${at.claim}.switching`);
  const restored = q(`${at.claim}.restored`);
  // i18n-exempt: shell cleanup after the manager accepts the restored worker.
  const finished = `rm -rf ${q(at.previous)} && rm -f ${trial} ${restored} ${q(`${at.claim}.watch`)}`;
  // i18n-exempt: shell condition; the second claim check covers a switch that just released it.
  const pending = at.packageInstaller
    ? `{ [ -e ${claim} ] || [ -e ${switching} ] || [ -e ${claim} ]; }`
    : `[ -e ${claim} ]`;
  // i18n-exempt: a shell script for the system's own shell, never words a person reads.
  const lines = [
    ...(at.macWatcher ? [`if [ -e ${restored} ]; then ${finished}; exit $?; fi`] : []),
    "i=0",
    `while ${pending} && [ "$i" -lt ${Math.max(0, Math.floor(at.seconds))} ]; do sleep 1; i=$((i+1)); done`,
    ...(at.lostWatcher
      ? [
          `[ -e ${going} ] || mv ${claim} ${going} 2>/dev/null || mv ${switching} ${going} 2>/dev/null || exit 0`,
        ]
      : at.packageInstaller
        ? [
            `while ! mv ${claim} ${going} 2>/dev/null; do`,
            `  if [ ! -e ${switching} ]; then mv ${claim} ${going} 2>/dev/null || exit 0; break; fi`,
            `  if ! kill -0 ${at.packageInstaller} 2>/dev/null; then mv ${switching} ${going} 2>/dev/null || exit 0; break; fi`,
            "  sleep 1",
            "done",
          ]
        : at.macWatcher
          ? [`[ -e ${going} ] || mv ${claim} ${going} 2>/dev/null || exit 0`]
          : [`mv ${claim} ${going} 2>/dev/null || exit 0`]),
  ];
  const launchdStops = restore.commands.filter((command) => command[1] === "bootout");
  for (const [program, , job] of launchdStops) {
    // i18n-exempt: launchctl print's 113 is the same confirmed absence as launchdKeeps.
    lines.push(
      `until ${q(program as string)} bootout ${q(job as string)} || { ${q(program as string)} print ${q(job as string)}; [ "$?" -eq 113 ]; }; do sleep 5; done`,
    );
  }
  if (launchdStops.length) {
    const lock = q(join(dirname(dirname(at.trial)), "running.lock"));
    // i18n-exempt: a live holder, including a manual run, must release the folder first.
    lines.push(
      `while [ -e ${lock} ]; do`,
      `  pid=$(cat ${lock}) || { sleep 1; continue; }`,
      `  case "$pid" in ''|*[!0-9]*|0) sleep 1; continue;; esac`,
      `  if ! kill -0 "$pid" 2>/dev/null && ! ps -p "$pid" >/dev/null 2>&1; then break; fi`,
      `  sleep 1`,
      "done",
    );
  }
  for (const { from, to } of restore.restore) {
    // i18n-exempt: shell commands; displace into the directory this attempt owns.
    lines.push(
      `[ -e ${q(from)} ] || exit 1`,
      `tmp=$(mktemp -d ${q(join(dirname(to), ".infinitary-restore.XXXXXX"))}) || exit 1`,
      `if ! cp -pPR ${q(from)} "$tmp/restored"; then rm -rf "$tmp"; exit 1; fi`,
      `if [ -e ${q(to)} ] || [ -L ${q(to)} ]; then mv ${q(to)} "$tmp/displaced" || exit 1; fi`,
      `mv "$tmp/restored" ${q(to)} || { if [ -e "$tmp/displaced" ] || [ -L "$tmp/displaced" ]; then mv "$tmp/displaced" ${q(to)} || exit 1; fi; rm -rf "$tmp"; exit 1; }`,
      `rm -rf "$tmp"`,
    );
  }
  // i18n-exempt: shell lines.
  for (const path of restore.remove) lines.push(`rm -rf ${q(path)}`);
  // i18n-exempt: publish the notification before any command can start the restored worker.
  lines.push(
    `notice=$(mktemp ${q(join(dirname(at.back), ".infinitary-notice.XXXXXX"))}) || exit 1`,
    `cp ${going} "$notice" && mv "$notice" ${q(at.back)} || { rm -f "$notice"; exit 1; }`,
  );
  const resume = restore.commands
    .filter((command) => !launchdStops.includes(command))
    .map((command) => command.map(q).join(" "));
  if (resume.length) {
    // i18n-exempt: a failed manager start leaves the trial claimed and its backup intact.
    if (at.lostWatcher) lines.push(`${resume.join(" && ")} || exit 1`);
    else lines.push(`until ${resume.join(" && ")}; do sleep 5; done`);
  }
  // i18n-exempt: shell cleanup runs only after the restored service starts.
  if (at.macWatcher) lines.push(`mv ${going} ${restored} && ${finished}`);
  else lines.push(`rm -rf ${q(at.previous)}`, `rm -f ${trial}`, `rm -f ${going}`);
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
      lostWatcher: true,
    },
    restore,
  );
  return {
    watch: { ...watch, wrap: [...watch.wrap.slice(0, -1), `--unit=${unit}`, "--"] },
    // i18n-exempt: the transient unit can wait for a restart that would stop this guard.
    guard: `if [ -e "$1" ] || [ -e "$1.switching" ] || [ -e "$1.going" ]; then "$2" --user --quiet is-active "$3"; state=$?; case "$state" in 0) ;; 3|4) "$5" --user --collect --quiet --unit="$3" -- /bin/sh -c "$(printf '%b' "$4")"; exit 1;; *) exit 1;; esac; if [ -e "$1.going" ]; then exit 1; fi; fi; shift 5;`,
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

type WatchOptions = { seconds?: number; restore?: TrialRestore; required?: boolean };

/** Save the plan while the installer still owns the files, before returning a deferred callback. */
export function prepareTrialWatch(
  dataDir: string,
  watch: TrialWatch,
  options: WatchOptions = {},
): () => Promise<void> {
  if (watch.wrap.length === 0 && hostPlatform() === "darwin") {
    const path = trialPath(dataDir);
    const trial = readTrial(path);
    const restore = options.restore ?? {
      restore: [{ from: trial.previous, to: trial.app }],
      remove: [],
      commands: watch.restart,
    };
    trial.macRollback = {
      due: Date.now() + (options.seconds ?? Math.ceil(UPDATE_RETURN_MS / 1000)) * 1000,
      restore: restoreSchema.parse(restore),
    };
    writePrivate(path, `${JSON.stringify(trial)}\n`);
  }
  return () => watchTrial(dataDir, watch, options);
}

/** A new run can recover even when the installer never reached its deferred callback. */
export function resumeMacTrial(dataDir: string): void {
  if (
    hostPlatform() !== "darwin" ||
    workerMaintenanceActive(dataDir) ||
    workerRecoveryPending(dataDir) ||
    isProfileRetired(dirname(dataDir))
  )
    return;
  const path = trialPath(dataDir);
  if (!existsSync(path)) return;
  const trial = readTrial(path);
  if (trial.macRollback) startMacWatcher(dataDir, trial);
}

function startMacWatcher(dataDir: string, trial: Trial): void {
  const saved = trial.macRollback;
  if (!saved) return;
  const path = trialPath(dataDir);
  const claim = claimPath(path, trial);
  const lock = `${claim}.watch`;
  const script = watcherScript(
    {
      trial: path,
      claim,
      previous: trial.previous,
      back: wentBackPath(dataDir),
      seconds: Math.max(0, Math.ceil((saved.due - Date.now()) / 1000)),
      macWatcher: true,
    },
    saved.restore,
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
  if (trial.macRollback) {
    startMacWatcher(dataDir, trial);
    return;
  }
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
      packageInstaller: trial.packageInstaller,
    },
    restore,
  );
  const args = ["/bin/sh", "-c", script, "infinitary-update-watch"];
  const [program, ...rest] = [...watch.wrap, ...args] as [string, ...string[]];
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

/**
 * Where an update that rewrites the agent, or keeps a copy under another
 * path, sets aside what it replaces until the new copy reached the home:
 * the trial's previous, which ending the trial takes away whole.
 */
export function setAsidePath(dataDir: string): string {
  return join(dataDir, "app", SET_ASIDE);
}

/**
 * Sets aside what an update is about to replace, inside `previous`: a file
 * copied (an agent's file, the record), or a copy of the app moved, in
 * order. Answers where each goes back. A path that is not there is skipped,
 * so nothing is put back in its place.
 */
export function setAside(
  previous: string,
  items: readonly { path: string; move?: boolean }[],
): RestorePair[] {
  mkdirSync(previous, { recursive: true, mode: 0o700 });
  const pairs: RestorePair[] = [];
  items.forEach(({ path, move }, index) => {
    if (!existsSync(path)) return;
    const from = join(previous, `${index}-${basename(path)}`);
    rmSync(from, { recursive: true, force: true });
    if (move) renameSync(path, from);
    else cpSync(path, from, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    pairs.push({ from, to: path, ...(move ? {} : { copy: true as const }) });
  });
  return pairs;
}

function savedFiles(previous: string, paths: readonly string[]): RestorePair[] {
  return paths.map((to, index) => ({
    from: join(previous, `${index}-${basename(to)}`),
    to,
    copy: true,
  }));
}

/** Puts back at once what `setAside` set aside, for an update that stopped before its trial began. */
export function putBack(pairs: readonly RestorePair[], previous?: string): void {
  for (const { from, to, copy } of pairs) {
    if (!existsSync(from)) continue;
    if (copy) {
      const temp = mkdtempSync(join(dirname(to), ".infinitary-restore-"));
      const staged = join(temp, basename(to));
      try {
        cpSync(from, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        const displaced = join(temp, "displaced");
        if (existsSync(to)) renameSync(to, displaced);
        try {
          renameSync(staged, to);
        } catch (error) {
          if (existsSync(displaced)) renameSync(displaced, to);
          throw error;
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    } else {
      rmSync(to, { recursive: true, force: true });
      renameSync(from, to);
    }
  }
  if (previous) rmSync(previous, { recursive: true, force: true });
}
