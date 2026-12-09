import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  watch,
} from "node:fs";
import { dirname, join } from "node:path";
import { writePrivate } from "../devices/identity";
import { hostEnv } from "../hostEnv";
import { ownInterval, type Repeat } from "../restClock";
import { encodedCommand, windowsPowerShell } from "../storage/ownerOnly";
import type { Launchctl, Launcher } from "./serviceLifecycle";

/**
 * The command's start entry on Windows (docs/run.md, "On Windows"; INF-4243's
 * plan, piece 5): a task in this user's own Task Scheduler that runs
 * `<app> run` as them, in their signed-in session, and whose sign-in trigger
 * is on while Start at login is. `infinitary start-at-boot` and the window's
 * starter write the same task under the run's label (`runLabelOf`), as a
 * Mac's login agent and a Linux unit are one entry for both.
 *
 * The task as it was registered is kept in the data folder
 * (`RUN_TASK_FILE`), the file `schtasks /Create /XML` reads, so whether it
 * is in place and whether it starts at sign-in are read from that file
 * without asking Task Scheduler, as a Mac's agent and a Linux unit are read
 * from theirs. Nothing here needs an administrator: a task that runs as the
 * user who registers it, only while they are signed in, is theirs to make.
 *
 * Task Scheduler starts the run at sign-in and when asked; it never starts
 * it again after it ends, so the window offers Start it here at once after
 * any end (`entryRestarts`, src/main/besideRun.ts). The work's own task
 * (`workTaskXml`, docs/helper.md "In the background") is started again
 * within a minute of any end while its account is signed in, as launchd and
 * systemd keep the work alive on a Mac and Linux.
 */

/**
 * `schtasks.exe`, asked as `launchctl` is: its arguments, then what it
 * answered; with `lookup`, Task Scheduler's own answer for one task, which
 * `schtasks.exe` cannot give, since it fails alike for a task it does not
 * hold and one it will not show, in words that follow the system's language.
 */
export type Schtasks = Launchctl & {
  lookup?: TaskLookup;
  accountSid?: () => Promise<string | null>;
  createOnly?: (task: { label: string; file: string }, account: string) => Promise<boolean>;
};

/**
 * One task in Task Scheduler's root folder, as Task Scheduler itself answers
 * for it by name: gone only on its own not-found answer; there; or unknown,
 * a refusal, a timeout or no answer at all.
 */
export type TaskLookup = (label: string) => Promise<"gone" | "there" | "unknown">;

/** The task as it was registered, in the data folder: what `schtasks /Create /XML` reads. */
export const RUN_TASK_FILE = "run-task.xml";

export function runTaskFile(dataDir: string): string {
  return join(dataDir, RUN_TASK_FILE);
}

/**
 * Who the task runs as and whose sign-in starts it, as Task Scheduler names
 * an account: `DOMAIN\user`, where the domain is this computer's own name
 * for a local account. A sign-in trigger with no account would start it at
 * everyone's sign-in, which only an administrator may set up.
 */
export function windowsAccount(env: NodeJS.ProcessEnv, username: string): string {
  const domain = env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${username}` : username;
}

/**
 * One word of a Windows command line, quoted as the program's own reading
 * of its command line (CommandLineToArgvW) reads it back: a word with a
 * space, a tab or a quote is quoted, a quote inside escaped, and the
 * backslashes before a quote doubled.
 */
export function windowsWord(word: string): string {
  if (word !== "" && !/[\s"]/.test(word)) return word;
  let quoted = '"';
  let slashes = 0;
  for (const char of word) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    quoted += "\\".repeat(char === '"' ? slashes * 2 + 1 : slashes) + char;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

function xmlText(text: string): string {
  if (/[\0\r\n]/.test(text)) throw new Error("A task's file cannot hold a line break.");
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fromXml(text: string): string {
  const named: Record<string, string> = { quot: '"', apos: "'", gt: ">", lt: "<", amp: "&" };
  return text.replace(/&(#x[\da-fA-F]+|#\d+|quot|apos|gt|lt|amp);/g, (entity, ref: string) => {
    if (ref[0] !== "#") return named[ref] ?? entity;
    const code = ref[1] === "x" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/**
 * The task: `<app> run`, with `--settings <file>` when one is named, as
 * `account`, in their signed-in session only (`InteractiveToken`), never
 * with more than their own rights, at the priority of an app the person
 * started (4; Task Scheduler's own default, 7, is below it), with no time
 * limit, on battery too, and one run at a time. Its sign-in trigger is on
 * while `atLogin` holds.
 */
export function runTaskXml(options: {
  launcher: Launcher;
  account: string;
  atLogin: boolean;
  settings?: string;
  /**
   * The label of this app's own agent the task is, which its run reads as
   * Task Scheduler sets no variable (`--agent`, src/main/runCommand.ts).
   */
  agent?: string;
}): string {
  return taskXml({
    launcher: options.launcher,
    account: options.account,
    atLogin: options.atLogin,
    words: [
      "run",
      ...(options.settings ? ["--settings", options.settings] : []),
      ...(options.agent ? ["--agent", options.agent] : []),
    ],
    description: "Starts Infinitary with no window (docs/run.md).",
    again: false,
  });
}

/**
 * How often Task Scheduler starts the work's task again while its account is
 * signed in: its shortest repetition. A run going already is left alone
 * (`IgnoreNew`), so this only starts one that ended - a crash, or an update
 * that ended it to start again (exit 75) - as launchd and systemd keep theirs
 * alive. Task Scheduler's own restart on failure counts only a task it could
 * not start, never a program that ended.
 */
export const WORK_TASK_AGAIN = "PT1M";

/**
 * The work's task (docs/helper.md, "In the background", "On Windows"):
 * `<app> work run` as `account`, at each of their sign-ins and, while they
 * are signed in, started again within a minute after any end. Otherwise
 * as the command's task (`runTaskXml`): their own session and rights, an
 * app's priority, no time limit and one run at a time.
 */
export function workTaskXml(options: { launcher: Launcher; account: string }): string {
  return taskXml({
    launcher: options.launcher,
    account: options.account,
    atLogin: true,
    words: ["work", "run", "--background"],
    description: "Runs Infinitary's work for its home (docs/helper.md).",
    again: true,
  });
}

function taskXml(options: {
  launcher: Launcher;
  account: string;
  atLogin: boolean;
  words: readonly string[];
  description: string;
  again: boolean;
}): string {
  const [executable, ...rest] = [
    options.launcher.executable,
    ...options.launcher.args,
    ...options.words,
  ];
  const account = xmlText(options.account);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${xmlText(options.description)}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    `      <Enabled>${options.atLogin}</Enabled>`,
    `      <UserId>${account}</UserId>`,
    "    </LogonTrigger>",
    // A time trigger that repeats with no end: with the account's own
    // session as the task's only one, it fires only while they are signed in.
    ...(options.again
      ? [
          "    <TimeTrigger>",
          "      <Repetition>",
          `        <Interval>${WORK_TASK_AGAIN}</Interval>`,
          "        <StopAtDurationEnd>false</StopAtDurationEnd>",
          "      </Repetition>",
          "      <StartBoundary>2000-01-01T00:00:00</StartBoundary>",
          "      <Enabled>true</Enabled>",
          "    </TimeTrigger>",
        ]
      : []),
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${account}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>false</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings>",
    "      <StopOnIdleEnd>false</StopOnIdleEnd>",
    "      <RestartOnIdle>false</RestartOnIdle>",
    "    </IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>false</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>4</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlText(executable ?? "")}</Command>`,
    `      <Arguments>${xmlText(rest.map(windowsWord).join(" "))}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

/** What a registered task's file keeps for the next one: its settings file, and whether its sign-in starts it. */
export type RunTaskKept = { settings?: string; atLogin: boolean };

/** The words of a Windows command line, read as `windowsWord` writes them. */
function windowsWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  let slashes = 0;
  for (const char of line) {
    if (char === "\\") {
      slashes += 1;
      inWord = true;
      continue;
    }
    if (char === '"') {
      word += "\\".repeat(Math.floor(slashes / 2));
      if (slashes % 2 === 1) word += '"';
      else quoted = !quoted;
      slashes = 0;
      inWord = true;
      continue;
    }
    word += "\\".repeat(slashes);
    slashes = 0;
    if (/\s/.test(char) && !quoted) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      continue;
    }
    word += char;
    inWord = true;
  }
  word += "\\".repeat(slashes);
  if (inWord) words.push(word);
  return words;
}

export function readRunTask(file: string): RunTaskKept | null {
  let text: string;
  try {
    text = readFileSync(file).toString("utf16le").replace(/^﻿/, "");
  } catch {
    return null;
  }
  const trigger = /<LogonTrigger>\s*<Enabled>(true|false)<\/Enabled>/.exec(text)?.[1];
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1];
  if (trigger === undefined || args === undefined) return null;
  const words = windowsWords(fromXml(args));
  const at = words.indexOf("--settings");
  const settings = at >= 0 ? words[at + 1] : undefined;
  return { atLogin: trigger === "true", ...(settings === undefined ? {} : { settings }) };
}

/**
 * Writes the task's file and registers it under `label`, replacing the one
 * there: true once Task Scheduler took it. The file is UTF-16, which
 * `schtasks /XML` reads; it stays as the record of what was registered.
 */
export async function registerRunTask(
  schtasks: Schtasks,
  options: { label: string; file: string; xml: string },
): Promise<boolean> {
  writeTaskFile(options.file, options.xml);
  return createTask(schtasks, options);
}

/** Writes a task's file as `schtasks /XML` reads it: UTF-16 with its mark. */
export function writeTaskFile(file: string, xml: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writePrivate(file, Buffer.from(`﻿${xml}`, "utf16le"));
}

/** Registers the task its file holds under `label`, replacing the one there: true once Task Scheduler took it. */
export async function createTask(
  schtasks: Schtasks,
  options: { label: string; file: string },
): Promise<boolean> {
  return (await schtasks(["/Create", "/TN", options.label, "/XML", options.file, "/F"])).ok;
}

export function workTaskStarts(xml: string, account: string, sid?: string | null): boolean {
  const section = (text: string, tag: string) =>
    new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(text)?.[1] ?? "";
  // i18n-exempt: these are tags in Task Scheduler's XML schema.
  const tags = {
    enabled: "Enabled",
    userId: "UserId",
    triggers: "Triggers",
    logon: "LogonTrigger",
    time: "TimeTrigger",
    repeat: "Repetition",
    principals: "Principals",
    principal: "Principal",
    settings: "Settings",
    start: "StartBoundary",
    end: "EndBoundary",
    interval: "Interval",
    duration: "Duration",
    logonType: "LogonType",
  };
  const enabled = (text: string) => {
    const value = section(text, tags.enabled).trim();
    return text !== "" && (value === "" || value === "true" || value === "1");
  };
  const matchesAccount = (text: string) => {
    const actual = fromXml(section(text, tags.userId).trim()).toLowerCase();
    return actual === account.toLowerCase() || actual === sid?.toLowerCase();
  };
  const started = (boundary: string) => Date.parse(boundary.trim()) <= Date.now();
  const triggers = section(xml, tags.triggers);
  const logon = section(triggers, tags.logon);
  const time = section(triggers, tags.time);
  const repeat = section(time, tags.repeat);
  const principal = section(section(xml, tags.principals), tags.principal);
  const logonStart = section(logon, tags.start);
  return (
    enabled(section(xml, tags.settings)) &&
    enabled(logon) &&
    matchesAccount(logon) &&
    (!logonStart || started(logonStart)) &&
    !section(logon, tags.end) &&
    enabled(time) &&
    started(section(time, tags.start)) &&
    !section(time, tags.end) &&
    section(repeat, tags.interval).trim() === WORK_TASK_AGAIN &&
    !section(repeat, tags.duration) &&
    matchesAccount(principal) &&
    section(principal, tags.logonType).trim() === "InteractiveToken"
  );
}

export function taskAction(xml: string) {
  const execs = [...xml.matchAll(/<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/g)];
  if (execs.length !== 1) return null;
  const exec = execs[0];
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(exec?.[1] ?? "");
  const command = /<Command>([^<]*)<\/Command>/.exec(exec?.[1] ?? "")?.[1];
  if (!args?.[1] || !command || exec?.index === undefined) return null;
  const end =
    exec.index + exec[0].indexOf(">") + 1 + args.index + args[0].length - "</Arguments>".length;
  return { command: fromXml(command), args: fromXml(args[1]), end };
}

/** Upgrades the action of a kept legacy work task without restarting it or changing its triggers. */
export async function markLegacyWorkTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
): Promise<void> {
  let kept: string;
  try {
    kept = readFileSync(task.file)
      .toString("utf16le")
      .replace(/^\uFEFF/, "");
  } catch {
    return;
  }
  const before = taskAction(kept);
  if (!before || !/(^| )work run$/.test(before.args)) return;
  const read = await registeredWorkerTask(schtasks, task, account);
  if (read.kind !== "owned") return;
  const xml = read.xml.replace(/^\uFEFF/, "");
  const registered = taskAction(xml);
  if (!registered || !/(^| )work run$/.test(registered.args)) return;
  const marked = `${xml.slice(0, registered.end)} --background${xml.slice(registered.end)}`;
  const staged = `${task.file}.${process.pid}.background`;
  try {
    writeTaskFile(staged, marked);
    if (await createTask(schtasks, { label: task.label, file: staged }))
      writeTaskFile(task.file, marked);
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Asks Task Scheduler to start the task now: true once it took the request. */
export async function startRunTask(schtasks: Schtasks, label: string): Promise<boolean> {
  return (await schtasks(["/Run", "/TN", label])).ok;
}

/**
 * Takes the task away and its file with it. A run it started keeps going
 * until it stops: Task Scheduler's own end of a task ends its program at
 * once, with no clean stop, so a stop is asked of the run itself instead.
 * A task Task Scheduler would not take away keeps its file for a later
 * removal and rejects, so its caller says so, unless Task Scheduler answers
 * that it holds no task by that name (`Schtasks.lookup`): a list of tasks
 * leaves out one this account cannot read, and a task still registered may
 * or may not start at sign-in.
 */
export async function removeRunTask(
  schtasks: Schtasks,
  options: { label: string; file: string },
): Promise<boolean> {
  const was = existsSync(options.file);
  const out = await schtasks(["/Delete", "/TN", options.label, "/F"]);
  const record = out.ok
    ? "gone"
    : await (schtasks.lookup?.(options.label) ?? Promise.resolve("unknown" as const)).catch(
        () => "unknown" as const,
      );
  if (record === "there")
    throw new Error(
      `Task Scheduler did not take Infinitary's task away, so it is still registered: ${out.output}`,
    );
  if (record === "unknown")
    throw new Error(
      `Task Scheduler did not take Infinitary's task away, and could not say whether it is still registered: ${out.output}`,
    );
  rmSync(options.file, { force: true });
  return was;
}

function workerTaskPrincipal(xml: string): { user: string; level: string } | null {
  // i18n-exempt: Task Scheduler XML fields.
  const actions = /<Actions(?:\s([^>]*))?>\s*<Exec(?:\s[^>]*)?>[\s\S]*?<\/Exec>\s*<\/Actions>/.exec(
    xml,
  );
  const principals =
    /<Principals(?:\s[^>]*)?>\s*<Principal(?:\s([^>]*))?>([\s\S]*?)<\/Principal>\s*<\/Principals>/.exec(
      xml,
    );
  const principal = principals?.[2] ?? "";
  const context = /\bContext="([^"]+)"/.exec(actions?.[1] ?? "")?.[1];
  const id = /\bid="([^"]+)"/.exec(principals?.[1] ?? "")?.[1];
  const field = (tag: string) =>
    fromXml(new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(principal)?.[1]?.trim() ?? "");
  const user = field("UserId").toLowerCase();
  const level = field("RunLevel") || "LeastPrivilege";
  if (!actions || !user || (context && context !== id) || field("LogonType") !== "InteractiveToken")
    return null;
  return { user, level };
}

async function registeredWorkerTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  definitions?: readonly (string | undefined)[],
  needsSchedule = false,
) {
  const unknown = { kind: "unknown" } as const;
  const sid = (await schtasks.accountSid?.())?.toLowerCase();
  const registered = await schtasks(["/Query", "/TN", task.label, "/XML"], "unicode-xml");
  if (!registered.ok)
    return { kind: (await schtasks.lookup?.(task.label)) === "gone" ? "gone" : "unknown" } as const;
  const allowed = definitions ?? [
    existsSync(task.file) ? readFileSync(task.file).toString("utf16le") : undefined,
  ];
  const found = taskAction(registered.output);
  const actual = workerTaskPrincipal(registered.output);
  const own = (user: string) => user === account.toLowerCase() || user === sid;
  if (
    !actual ||
    !own(actual.user) ||
    !found ||
    /<WorkingDirectory(?:\s|>)/.test(registered.output) ||
    (needsSchedule && !workTaskStarts(registered.output, account, sid))
  )
    return unknown;
  const matches = (xml: string | undefined) => {
    if (!xml) return false;
    const principal = workerTaskPrincipal(xml);
    const action = taskAction(xml);
    return (
      principal &&
      own(principal.user) &&
      principal.level === actual.level &&
      action?.command === found.command &&
      action.args === found.args
    );
  };
  return allowed.some(matches) ? ({ kind: "owned", xml: registered.output } as const) : unknown;
}

export async function ownsScheduledWorkerTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  launcher: Launcher,
): Promise<boolean> {
  const expected = workTaskXml({ launcher, account });
  return (await registeredWorkerTask(schtasks, task, account, [expected], true)).kind === "owned";
}

export async function canRestoreWorkTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  definitions: readonly (string | undefined)[],
): Promise<boolean> {
  return (await registeredWorkerTask(schtasks, task, account, definitions)).kind !== "unknown";
}

type WorkerSlot = { label: string; file: string };

export type WorkerRegistration = { previous?: string; expected: string; vacant: boolean };

export async function prepareWorkerRegistration(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
  prior: string | null,
  launcher: Launcher,
): Promise<WorkerRegistration | null> {
  const previous = prior === null ? undefined : Buffer.from(prior, "base64").toString("utf16le");
  const live = await registeredWorkerTask(schtasks, task, account, [previous]);
  if (live.kind === "unknown") return null;
  return { previous, vacant: live.kind === "gone", expected: workTaskXml({ launcher, account }) };
}

export async function startRegisteredWorkerTask(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
  registration: WorkerRegistration,
  signal?: AbortSignal,
): Promise<boolean> {
  const { previous, expected, vacant } = registration;
  if (!(await registerWorkerTask(schtasks, task, account, [previous], expected, signal, vacant)))
    return false;
  signal?.throwIfAborted();
  return startRunTask(schtasks, task.label);
}

export async function restoreRegisteredWorkerTask(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
  prior: string,
  staged?: string,
): Promise<boolean> {
  const bytes = Buffer.from(prior, "base64");
  const expected = bytes.toString("utf16le");
  const allowed = [expected, staged];
  if (!(await canRestoreWorkTask(schtasks, task, account, allowed))) return false;
  writePrivate(task.file, bytes);
  return registerWorkerTask(schtasks, task, account, allowed, expected);
}

async function registerWorkerTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  allowed: readonly (string | undefined)[],
  expected: string,
  signal?: AbortSignal,
  vacant = false,
): Promise<boolean> {
  const live = await registeredWorkerTask(schtasks, task, account, allowed);
  if (live.kind === "unknown" || (vacant && live.kind !== "gone")) return false;
  signal?.throwIfAborted();
  if (
    readFileSync(task.file)
      .toString("utf16le")
      .replace(/^\uFEFF/, "") !== expected.replace(/^\uFEFF/, "")
  )
    return false;
  const created =
    live.kind === "gone"
      ? await (schtasks.createOnly?.(task, account) ??
          schtasks(["/Create", "/TN", task.label, "/XML", task.file]).then((result) => result.ok))
      : await createTask(schtasks, task);
  if (!created) return false;
  return (await registeredWorkerTask(schtasks, task, account, [expected])).kind === "owned";
}

export async function resumeWorkTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  definitions?: readonly (string | undefined)[],
): Promise<boolean> {
  if ((await registeredWorkerTask(schtasks, task, account, definitions)).kind !== "owned")
    return false;
  if (!(await schtasks(["/Change", "/TN", task.label, "/ENABLE"])).ok) return false;
  if ((await registeredWorkerTask(schtasks, task, account, definitions)).kind !== "owned")
    return false;
  return startRunTask(schtasks, task.label);
}

const taskSettings = /(<Settings(?:\s[^>]*)?>)([\s\S]*?)(<\/Settings>)/;
const enabledSetting = /<Enabled>\s*([^<]*)\s*<\/Enabled>/;

function registeredTaskEnabled(xml: string): boolean | null {
  const settings = taskSettings.exec(xml)?.[2];
  if (settings === undefined) return null;
  const value = enabledSetting.exec(settings)?.[1]?.trim();
  return value === undefined || value === "true" || value === "1"
    ? true
    : value === "false" || value === "0"
      ? false
      : null;
}

/** The saved file can say enabled while Task Scheduler has disabled its registration. */
export async function disabledWorkerDefinition(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
): Promise<string | null> {
  const found = await registeredWorkerTask(schtasks, task, account);
  if (found.kind === "gone") return null;
  if (found.kind !== "owned") throw new Error(task.label);
  const enabled = registeredTaskEnabled(found.xml);
  if (enabled === null) throw new Error(task.label);
  if (enabled) return null;
  const saved = readFileSync(task.file).toString("utf16le");
  if (!taskSettings.test(saved)) throw new Error(task.label);
  return Buffer.from(
    saved.replace(taskSettings, (_tag, open: string, settings: string, close: string) => {
      // i18n-exempt: preserve Task Scheduler's effective task setting in its restore XML.
      const disabled = "<Enabled>false</Enabled>";
      return (
        open +
        (enabledSetting.test(settings)
          ? settings.replace(enabledSetting, disabled)
          : settings + disabled) +
        close
      );
    }),
    "utf16le",
  ).toString("base64");
}

export type WindowsPredecessor = {
  file: string | null;
  definition: string | null;
  enabled: boolean;
};

function storedTask(task: WorkerSlot): string | null {
  const entry = lstatSync(task.file, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(task.label);
  return readFileSync(task.file).toString("base64");
}

function workerPredecessorSchedule(xml: string, account: string, sid?: string | null): boolean {
  // i18n-exempt: check the schedule without treating its disabled setting as a different route.
  const enabled = xml.replace(
    taskSettings,
    (_tag, open: string, settings: string, close: string) =>
      open + settings.replace(enabledSetting, "<Enabled>true</Enabled>") + close,
  );
  return workTaskStarts(enabled, account, sid);
}

export async function captureWindowsPredecessor(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
): Promise<WindowsPredecessor> {
  const file = storedTask(task);
  const saved = file ? Buffer.from(file, "base64").toString("utf16le") : undefined;
  const sid = await schtasks.accountSid?.();
  const live = await registeredWorkerTask(schtasks, task, account, [saved]);
  if (live.kind === "gone" && storedTask(task) === file)
    return { file, definition: null, enabled: false };
  if (live.kind !== "owned" || storedTask(task) !== file) throw new Error(task.label);
  const enabled = registeredTaskEnabled(live.xml);
  if (enabled === null || !workerPredecessorSchedule(live.xml, account, sid))
    throw new Error(task.label);
  return { file, definition: Buffer.from(live.xml, "utf16le").toString("base64"), enabled };
}

export function predecessorXml(saved: WindowsPredecessor): string | undefined {
  return saved.definition ? Buffer.from(saved.definition, "base64").toString("utf16le") : undefined;
}

export async function retireWindowsPredecessor(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
  saved: WindowsPredecessor,
): Promise<boolean> {
  const sid = await schtasks.accountSid?.();
  const live = await registeredWorkerTask(schtasks, task, account, [predecessorXml(saved)]);
  if (storedTask(task) !== saved.file || live.kind === "unknown") return false;
  if (live.kind === "owned") {
    if (
      registeredTaskEnabled(live.xml) !== saved.enabled ||
      !workerPredecessorSchedule(live.xml, account, sid)
    )
      return false;
    await schtasks(["/Delete", "/TN", task.label, "/F"]);
  }
  if (
    (await registeredWorkerTask(schtasks, task, account, [])).kind !== "gone" ||
    storedTask(task) !== saved.file
  )
    return false;
  rmSync(task.file, { force: true });
  return true;
}

export async function restoreWindowsPredecessor(
  schtasks: Schtasks,
  task: WorkerSlot,
  account: string,
  saved: WindowsPredecessor,
): Promise<boolean> {
  const xml = predecessorXml(saved);
  const sid = await schtasks.accountSid?.();
  const live = await registeredWorkerTask(schtasks, task, account, [xml]);
  const file = storedTask(task);
  if (
    live.kind === "unknown" ||
    (file !== null && file !== saved.file && file !== saved.definition)
  )
    return false;
  if (
    live.kind === "owned" &&
    (registeredTaskEnabled(live.xml) !== saved.enabled ||
      !workerPredecessorSchedule(live.xml, account, sid))
  )
    return false;
  if (live.kind === "gone" && xml && saved.definition) {
    writePrivate(task.file, Buffer.from(saved.definition, "base64"));
    if (!(await registerWorkerTask(schtasks, task, account, [xml], xml, undefined, true)))
      return false;
    const restored = await registeredWorkerTask(schtasks, task, account, [xml]);
    if (
      restored.kind !== "owned" ||
      registeredTaskEnabled(restored.xml) !== saved.enabled ||
      !workerPredecessorSchedule(restored.xml, account, sid) ||
      storedTask(task) !== saved.definition
    )
      return false;
  }
  if (saved.file && storedTask(task) !== saved.file)
    writePrivate(task.file, Buffer.from(saved.file, "base64"));
  return true;
}

/** Preserve a disabled task: a successful second disable did not pause it. */
export async function pauseWorkTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  signal?: AbortSignal,
  beforeStop?: () => void,
  definitions?: readonly (string | undefined)[],
): Promise<"paused" | "unchanged" | "refused"> {
  const found = await registeredWorkerTask(schtasks, task, account, definitions).catch(
    () => ({ kind: "unknown" }) as const,
  );
  if (found.kind === "gone") return "unchanged";
  if (found.kind !== "owned") return "refused";
  const enabled = registeredTaskEnabled(found.xml);
  if (enabled === false) return "unchanged";
  if (enabled === null) return "refused";
  if (signal?.aborted) return "refused";
  beforeStop?.();
  const disabled = await schtasks(["/Change", "/TN", task.label, "/DISABLE"]);
  return disabled.ok
    ? "paused"
    : (await schtasks.lookup?.(task.label)) === "gone"
      ? "unchanged"
      : "refused";
}

/** Retire only the task whose registered action matches this worker's saved definition. */
export async function retireWorkTask(
  schtasks: Schtasks,
  task: { label: string; file: string },
  account: string,
  definitions?: readonly (string | undefined)[],
): Promise<boolean> {
  const registered = await registeredWorkerTask(schtasks, task, account, definitions);
  if (registered.kind === "unknown") return false;
  if (registered.kind === "owned") await removeRunTask(schtasks, task);
  else rmSync(task.file, { force: true });
  return true;
}

/**
 * Task Scheduler's own answer for one task in its root folder, through its
 * scripting interface in Windows' own PowerShell: its not-found error
 * (0x80070002) for that exact task is gone, and any other error, a PowerShell that cannot start
 * included, is unknown (`TaskLookup`).
 */
export function powerShellTaskLookup(
  env: NodeJS.ProcessEnv,
  label: string,
): Promise<"gone" | "there" | "unknown"> {
  return new Promise((resolve) => {
    execFile(
      windowsPowerShell(env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        encodedCommand(TASK_LOOKUP_SCRIPT),
      ],
      { env: { ...hostEnv(), INFINITARY_TASK_LABEL: label }, timeout: 15_000, windowsHide: true },
      (error, stdout) => {
        const answer = String(stdout).trim();
        resolve(!error && (answer === "gone" || answer === "there") ? answer : "unknown");
      },
    );
  });
}

export function createVacantWorkTask(
  env: NodeJS.ProcessEnv,
  task: { label: string; file: string },
  account: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      windowsPowerShell(env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        encodedCommand(TASK_CREATE_SCRIPT),
      ],
      {
        env: {
          ...hostEnv(),
          INFINITARY_TASK_LABEL: task.label,
          INFINITARY_TASK_FILE: task.file,
          INFINITARY_TASK_ACCOUNT: account,
        },
        timeout: 15_000,
        windowsHide: true,
      },
      (error) => resolve(!error),
    );
  });
}

// TASK_CREATE (2) never replaces an existing registration; INTERACTIVE_TOKEN (3) needs no password.
const TASK_CREATE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$root = $service.GetFolder('\')
$xml = [IO.File]::ReadAllText($env:INFINITARY_TASK_FILE)
[void]$root.RegisterTask($env:INFINITARY_TASK_LABEL, $xml, 2, $env:INFINITARY_TASK_ACCOUNT, $null, 3, $null)
`;

/**
 * Asks Task Scheduler for the task its setting names. Only the exact task's
 * lookup can answer gone: an error reaching the service or its root folder,
 * not-found included, is unknown. Each wrapped error is followed to its own code.
 */
const TASK_LOOKUP_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $service = New-Object -ComObject Schedule.Service
  $service.Connect()
  $root = $service.GetFolder('\')
} catch {
  'unknown'
  exit 0
}
try {
  [void]$root.GetTask($env:INFINITARY_TASK_LABEL)
  'there'
} catch {
  $e = $_.Exception
  while ($e) {
    if ($e.HResult -eq -2147024894) { 'gone'; exit 0 }
    $e = $e.InnerException
  }
  'unknown'
}
`;

/**
 * A stop asked of the run on this data folder where no signal can ask it
 * (docs/run.md, "On Windows"): Windows ends a program another one signals at
 * once, with no clean stop, so Stop and Ctrl-C's equivalent from another
 * program write this file instead, and the run stops as a signal stops it on
 * a Mac or Linux (`watchRunStop`).
 */
export const RUN_STOP_FILE = "run-stop.json";

/**
 * A stop asked of one run alone, by its process and start, on every system:
 * a signal goes to a process number, which another program may have taken by
 * the time it arrives. A file of its own, which a run from an earlier version
 * never reads, so only the run it names acts on it (`watchRunStop`).
 */
export const RUN_STOP_FOR_FILE = "run-stop-for.json";

/** The run's own record in its data folder, which the window reads as the command's status. */
export const RUN_RECORD_FILE = "run.json";

/**
 * Whether a program holds Windows' lock file: Chromium opens it for writing
 * and lets others only read it, so opening it for writing fails while it is
 * held. A file no program holds is opened and closed again, changed in nothing.
 */
export function windowsLockHeld(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r+");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
  }
  closeSync(fd);
  return false;
}

/** One run on a data folder: its process and the start its own note keeps, so a reused process number is another run. */
export type RunInstance = { pid: number; startedAt: string };

/**
 * Asks the run on this data folder to stop cleanly; with `run`, only that
 * run, in a file only a run that knows itself reads, so another there, a
 * process number reused or an earlier version included, leaves it alone.
 * False where the request could not be written.
 */
export function requestRunStop(
  dataDir: string,
  now: Date = new Date(),
  run?: RunInstance,
): boolean {
  try {
    if (run)
      writePrivate(
        join(dataDir, RUN_STOP_FOR_FILE),
        `${JSON.stringify({ at: now.toISOString(), pid: run.pid, startedAt: run.startedAt })}\n`,
      );
    else
      writePrivate(join(dataDir, RUN_STOP_FILE), `${JSON.stringify({ at: now.toISOString() })}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * How often a run reads whether a stop was asked of it through its folder
 * where the system cannot tell it of a change there.
 */
export const RUN_STOP_READ_MS = 1_000;

/**
 * How often a run reads its folder while the system tells it of changes
 * there: a Mac's file change service can drop a change, as when it starts
 * again, and tells the watch nothing of it, so a stop written then is still
 * read within ten seconds.
 */
export const RUN_STOP_BACKUP_READ_MS = 10_000;

/**
 * A run reads whether a stop was asked of it through its folder as it
 * starts, at each change the system tells it of there and every ten seconds
 * besides (`RUN_STOP_BACKUP_READ_MS`), or once a second (`every`) while the
 * system cannot tell it, and stops once one written
 * after its own start is there: with
 * `anyRun`, on Windows, where no signal asks it, one for whichever
 * runs here (`RUN_STOP_FILE`), and everywhere one naming this run, `run`, by
 * its process and start (`RUN_STOP_FOR_FILE`). On a Mac or Linux a signal
 * asks a stop of whichever runs, so the file for any run is never read
 * there. A request left from before it started, one
 * naming another run, one naming a run when this one knows no identity, and
 * a file that holds no request are taken away. The ten-second read repeats
 * on `backup`: the app's rest clock in a run, its own interval unless told.
 * Answers what ends the reading.
 */
export function watchRunStop(
  dataDir: string,
  startedAt: Date,
  stop: () => void,
  every: number = RUN_STOP_READ_MS,
  run?: RunInstance,
  anyRun = true,
  backup: Repeat = ownInterval,
): () => void {
  /** The request in `name`, taken away once read; null where there is none. */
  const take = (name: string): Record<string, unknown> | null => {
    const file = join(dataDir, name);
    let request: unknown;
    try {
      request = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
    // A request that cannot be taken away still counts; the next reading meets it again.
    try {
      rmSync(file, { force: true });
    } catch {}
    return typeof request === "object" && request !== null
      ? (request as Record<string, unknown>)
      : null;
  };
  const after = (request: Record<string, unknown>): boolean => {
    const when = typeof request.at === "string" ? Date.parse(request.at) : Number.NaN;
    return Number.isFinite(when) && when >= startedAt.getTime();
  };
  const asked = (): boolean => {
    const forAny = anyRun ? take(RUN_STOP_FILE) : null;
    const named = take(RUN_STOP_FOR_FILE);
    const forThis =
      named !== null &&
      run !== undefined &&
      named.pid === run.pid &&
      named.startedAt === run.startedAt &&
      after(named);
    return forThis || (forAny !== null && after(forAny));
  };
  if (asked()) {
    stop();
    return () => {};
  }
  let ended = false;
  let watcher: FSWatcher | null = null;
  let stopReads = () => {};
  let polling = false;
  const clock = (repeat: Repeat, ms: number) => {
    stopReads();
    stopReads = repeat(ms, read);
  };
  const end = () => {
    ended = true;
    watcher?.close();
    stopReads();
  };
  const read = () => {
    if (ended || !asked()) return;
    end();
    stop();
  };
  // A run at rest wakes only for its backup read: the folder's changes are
  // told to it, and only where the system cannot tell them is the folder read
  // once a second.
  const poll = () => {
    watcher?.close();
    watcher = null;
    if (ended || polling) return;
    polling = true;
    clock(ownInterval, every);
  };
  const names = anyRun ? [RUN_STOP_FILE, RUN_STOP_FOR_FILE] : [RUN_STOP_FOR_FILE];
  try {
    // A request is written beside the folder's other files under a passing
    // name and then renamed (`writePrivate`), and a system may tell either
    // name, or none, so any of them is read as a possible request.
    watcher = watch(dataDir, { persistent: false }, (_event, name) => {
      if (name === null || names.some((stopName) => String(name).startsWith(stopName))) read();
    });
    watcher.on("error", poll);
    if (!polling) clock(backup, RUN_STOP_BACKUP_READ_MS);
  } catch {
    poll();
  }
  // A Mac tells a watch only of changes from a moment after it is made, so a
  // request written meanwhile is read once more when that moment is surely past.
  read();
  const settle = setTimeout(read, every);
  settle.unref?.();
  return () => {
    clearTimeout(settle);
    end();
  };
}
