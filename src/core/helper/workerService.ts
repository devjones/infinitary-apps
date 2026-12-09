import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { APP_IDENTITIES, OWN_IDENTITY } from "@shared/codeNames";
import { writePrivate } from "../devices/identity";
import type { HandoverProcess } from "../folderMove/takeOver";
import {
  type BackgroundContext,
  readInstalledStrict,
  type Service,
  serviceUnit,
} from "./background";
import { isLinuxCheckoutLaunch, linuxPackageRunBinary, realpathSyncOrSelf } from "./launcher";
import {
  type packageRestorePairs,
  packageTrialUnit,
  restoredPackageUnit,
  unitBelongsToFolder,
  unitStartsApp,
  workerUnitTextBelongsToFolder,
} from "./packageRecoveryFiles";
import {
  effectiveLinuxUnit,
  ownLoginLink,
  systemdLifecycle,
  systemdUserUnits,
  wantedBy,
} from "./serviceLifecycle";

import { routeInUnit, safeWorkerUnitEffects, sameSystemdRoute } from "./systemdRoute";

function managerOf(context: Extract<BackgroundContext, { systemctl: unknown }>) {
  return systemdLifecycle(context.systemctl, context.uid, context.runtime);
}

type LinuxBackground = Extract<BackgroundContext, { systemctl: unknown }>;

function runServiceFile(context: LinuxBackground, service: Service): boolean {
  const identity = APP_IDENTITIES[context.spelling ?? OWN_IDENTITY].bundleId;
  const label = `${identity}${context.flavor === "dev" ? ".dev" : ""}.run`;
  return (
    service.label === label &&
    service.file === join(systemdUserUnits(context.configHome), `${label}.service`)
  );
}

export async function ownsEffectiveWorker(
  context: BackgroundContext,
  service: Service,
  restoring = false,
): Promise<boolean> {
  const route = await effectiveWorkerRoute(context, service, restoring);
  return route === "owned" || route === "absent" || (restoring && route === "inactive");
}

/** The on-disk route is not evidence of the job still loaded under the same label. */
export async function effectiveWorkerRoute(
  context: BackgroundContext,
  service: Service,
  restoring = false,
  previous?: string,
  expected?: string,
): Promise<"owned" | "absent" | "inactive" | "refused"> {
  if (!("systemctl" in context)) return "owned";
  const definition = () =>
    lstatSync(service.file, { throwIfNoEntry: false })?.isFile()
      ? readFileSync(service.file, "utf8")
      : null;
  const initial = definition();
  const installed = readInstalledStrict(context.dataDir);
  const sameInstall =
    installed.service?.label === service.label && installed.service.file === service.file;
  const ownedLaunch = () => {
    if (expected !== undefined) return initial === expected || initial === previous;
    if (sameInstall && installed.app) {
      return packageTrialUnit(context.dataDir, service, installed.app, context.systemctl.program);
    }
    if (
      !sameInstall &&
      installed.app &&
      unitStartsApp(context.dataDir, service.file, installed.app)
    )
      return true;
    const launcher =
      context.workLauncher ??
      (context.workProgram ? { executable: context.workProgram, args: [] } : undefined);
    if (!launcher || initial === null) return true;
    const generated = serviceUnit({
      dataDir: context.dataDir,
      launcher,
      env: {},
    });
    const commands = routeInUnit(initial).commands.ExecStart;
    const start = commands[0]?.map((word) => word.replace(/\$\$/g, "$"));
    const current = routeInUnit(generated).commands.ExecStart[0];
    const matches = (command: readonly string[] | undefined) =>
      commands.length === 1 && JSON.stringify(commands[0]) === JSON.stringify(command);
    return (
      matches(current) ||
      (current?.at(-1) === "--background" && matches(current.slice(0, -1))) ||
      restoredPackageUnit(context.dataDir, service.file) ||
      (commands.length === 1 &&
        !!start?.[0] &&
        isLinuxCheckoutLaunch(start[0], start[1]) &&
        [
          ["--ozone-platform=x11", "work", "run"],
          ["--ozone-platform=x11", "work", "run", "--background"],
        ].some((args) => JSON.stringify(start.slice(2)) === JSON.stringify(args)))
    );
  };
  const ownsDisk = () =>
    initial !== null &&
    workerUnitTextBelongsToFolder(context.dataDir, initial) &&
    ownedLaunch() &&
    definition() === initial;
  const absent = () => !lstatSync(service.file, { throwIfNoEntry: false });
  if (!ownsDisk() && !(restoring && absent())) return "refused";
  const state = await effectiveLinuxUnit(context.systemctl, service);
  if (!state) {
    const manager = await managerOf(context).readiness();
    return (manager === "at-login" || manager === "unavailable") &&
      (ownsDisk() || (restoring && absent()))
      ? "inactive"
      : "refused";
  }
  if (state.absent) {
    if ((await managerOf(context).activity(service.label)) !== "stopped") return "refused";
    return ownsDisk() || (restoring && absent()) ? "absent" : "refused";
  }
  if (!ownsDisk()) return "refused";
  if (!(state.loaded && state.atFile && (state.current || restoring))) return "refused";
  if (state.current && state.noOverrides) return "owned";
  const observed = await context.readRoute?.(service.label);
  if (!observed || !ownsDisk()) return "refused";
  const confirmed = await effectiveLinuxUnit(context.systemctl, service);
  if (!confirmed?.loaded || !confirmed.atFile || state.current !== confirmed.current || !ownsDisk())
    return "refused";
  const matches = (text: string) => sameSystemdRoute(observed, routeInUnit(text));
  if (initial !== null && matches(initial)) return "owned";
  if (
    !state.current &&
    previous &&
    workerUnitTextBelongsToFolder(context.dataDir, previous) &&
    matches(previous)
  )
    return "owned";
  return "refused";
}

/** The manager and the profile must name the same live run before handover takes it away. */
export async function pausedRunDefinition(
  context: LinuxBackground,
  service: Service,
  holder: HandoverProcess,
): Promise<string | null> {
  if (
    !runServiceFile(context, service) ||
    !lstatSync(service.file, { throwIfNoEntry: false })?.isFile()
  )
    return null;
  const text = readFileSync(service.file, "utf8");
  const commands = routeInUnit(text).commands.ExecStart;
  const start = commands[0]?.map((arg) => arg.replace(/\$\$/g, "$"));
  if (commands.length !== 1 || !start?.[0]) return null;
  const [launcher, ...args] = start;
  const actual = realpathSyncOrSelf(holder.command.program);
  const direct = realpathSyncOrSelf(launcher) === actual;
  const wrapped = linuxPackageRunBinary(launcher) === actual;
  const actualArgs =
    wrapped && holder.command.args[0] === "--no-sandbox"
      ? holder.command.args.slice(1)
      : holder.command.args;
  if (!(direct || wrapped) || JSON.stringify(args) !== JSON.stringify(actualArgs)) return null;
  if ((await linuxMainPid(context, service)) !== holder.pid) return null;
  return (await loadedRunDefinition(context, service, text)) ? text : null;
}

export async function loadedRunDefinition(
  context: LinuxBackground,
  service: Service,
  text: string,
): Promise<boolean> {
  if (!runServiceFile(context, service) || !safeWorkerUnitEffects(text)) return false;
  const state = await effectiveLinuxUnit(context.systemctl, service);
  if (!state?.loaded || !state.atFile || !state.current) return false;
  if (!state.noOverrides) {
    const observed = await context.readRoute?.(service.label);
    if (!observed || !sameSystemdRoute(observed, routeInUnit(text))) return false;
  }
  return (
    !!lstatSync(service.file, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(service.file, "utf8") === text
  );
}

export async function linuxMainPid(
  context: LinuxBackground,
  service: Service,
): Promise<number | null> {
  const main = await context.systemctl([
    "--user",
    "show",
    "--property=MainPID",
    "--value",
    service.label,
  ]);
  return main.ok && /^[0-9]+$/.test(main.output.trim()) ? Number(main.output.trim()) : null;
}

/** A handover can repair its old folder's definition, never a foreign unit or login link. */
export async function linuxHandoverSlot(
  context: LinuxBackground,
  service: Service,
  previousFolder?: string,
  expected?: string,
  nextLoginOnly?: true,
): Promise<LinuxBackground | null> {
  try {
    const label = service.label.endsWith(".service") ? service.label : `${service.label}.service`;
    if (service.file !== join(systemdUserUnits(context.configHome), label)) return null;
    ownLoginLink(service.file);
    const found =
      previousFolder && unitBelongsToFolder(previousFolder, service.file)
        ? { ...context, dataDir: previousFolder }
        : context;
    const route = await effectiveWorkerRoute(found, service, true, undefined, expected);
    if (nextLoginOnly ? route !== "inactive" : route === "refused") return null;
    ownLoginLink(service.file);
    return found;
  } catch {
    return null;
  }
}

export async function acknowledgeWorkerDefinition(
  context: Extract<BackgroundContext, { systemctl: unknown }>,
  service: Service,
  rewritten: boolean,
): Promise<boolean> {
  const loaded = async () => {
    const route = await effectiveWorkerRoute(context, service);
    return route === "owned" || route === "inactive";
  };
  if (!rewritten && (await loaded())) return true;
  return (await managerOf(context).reload()) && (await loaded());
}

export async function ownsPackageWriteSlot(
  context: Extract<BackgroundContext, { systemctl: unknown }>,
  service: Service,
  app: string,
  pairs: ReturnType<typeof packageRestorePairs>,
  fallback?: string,
): Promise<boolean> {
  ownLoginLink(service.file);
  const exists = lstatSync(service.file, { throwIfNoEntry: false });
  if (exists && !packageTrialUnit(context.dataDir, service, app, context.systemctl.program))
    return false;
  const saved = pairs?.find(({ to }) => to === service.file)?.from;
  let prior: string | undefined;
  try {
    const priorFile =
      saved ?? (fallback && restoredPackageUnit(context.dataDir, fallback) ? fallback : undefined);
    if (priorFile) prior = readFileSync(priorFile, "utf8");
  } catch {
    // An unreadable backup cannot vouch for the loaded route; the current unit still can.
  }
  const current = exists ? readFileSync(service.file, "utf8") : undefined;
  const route = await effectiveWorkerRoute(context, service, true, prior, current);
  ownLoginLink(service.file);
  return route !== "refused";
}

/** Stop an owned unit before unlinking it, then require the manager to read the deletion. */
export async function retireLinuxWorker(
  dataDir: string,
  context: BackgroundContext | null,
  service: Service,
  endCurrentRun = false,
  captured?: string,
): Promise<boolean> {
  const definition = () => {
    const entry = lstatSync(service.file, { throwIfNoEntry: false });
    return entry ? (entry.isFile() ? readFileSync(service.file, "utf8") : false) : null;
  };
  const prior = definition();
  if (prior === false || (prior !== null && !workerUnitTextBelongsToFolder(dataDir, prior)))
    return false;
  if (context && "systemctl" in context) {
    const manager = await managerOf(context).readiness();
    if (manager === "unknown") return false;
    const owned = async () => {
      const route = await effectiveWorkerRoute(
        context,
        service,
        manager !== "available",
        undefined,
        captured,
      );
      return (
        route === "owned" || route === "absent" || (manager !== "available" && route === "inactive")
      );
    };
    let self = false;
    if (manager === "available") {
      if (prior !== null) {
        const pid = await linuxMainPid(context, service);
        if (!(await owned()) || definition() !== prior) return false;
        self = pid === process.pid;
        if (!self && (await managerOf(context).stop(service.label)).kept) return false;
      } else {
        const state = await effectiveLinuxUnit(context.systemctl, service);
        if (!state || (!state.absent && !state.atFile)) return false;
        // Neither the removed definition nor LoadState proves the job is stopped.
        if ((await managerOf(context).activity(service.label)) !== "stopped") return false;
      }
    }
    if ((prior !== null && !(await owned())) || definition() !== prior) return false;
    if (ownLoginLink(service.file, true)) rmSync(wantedBy(service.file), { force: true });
    rmSync(service.file, { force: true });
    if (manager !== "available") return true;
    if (!(await managerOf(context).reload())) return false;
    if (captured && !self) {
      const state = await effectiveLinuxUnit(context.systemctl, service);
      if (
        !state?.absent ||
        (await managerOf(context).activity(service.label)) !== "stopped" ||
        definition() !== null
      )
        return false;
    }
    if (self && endCurrentRun) {
      // The last request may end this process before the manager answers.
      if ((await linuxMainPid(context, service)) !== process.pid || definition() !== null)
        return false;
      return (await context.systemctl(["--user", "stop", "--no-block", service.label])).ok;
    }
    return true;
  }
  if (ownLoginLink(service.file, true)) rmSync(wantedBy(service.file), { force: true });
  rmSync(service.file, { force: true });
  return true;
}

export function checkWorkerDefinitionWrite(
  context: BackgroundContext,
  to: string,
  from?: string,
): void {
  ownLoginLink(to);
  if (
    (lstatSync(to, { throwIfNoEntry: false }) && !unitBelongsToFolder(context.dataDir, to)) ||
    (from && !unitBelongsToFolder(context.dataDir, from))
  )
    throw new Error("The worker definition belongs to another folder.");
}

export function capturePredecessorUnit(context: LinuxBackground, service: Service) {
  checkWorkerDefinitionWrite(context, service.file);
  const file = lstatSync(service.file, { throwIfNoEntry: false });
  return {
    beforeUnit: file ? readFileSync(service.file, "utf8") : undefined,
    beforeLogin: managerOf(context).startsAtLogin(service.file),
  };
}

export async function restorePredecessorUnit(
  context: LinuxBackground,
  service: Service,
  expected?: string,
  login?: boolean,
): Promise<void> {
  if ((await effectiveWorkerRoute(context, service, true, undefined, expected)) === "refused")
    throw new Error(service.label);
  checkWorkerDefinitionWrite(context, service.file);
  if (expected !== undefined) {
    if (!workerUnitTextBelongsToFolder(context.dataDir, expected)) throw new Error(service.label);
    if (!lstatSync(service.file, { throwIfNoEntry: false })) writePrivate(service.file, expected);
  }
  if (login !== undefined) managerOf(context).atLogin(service.file, login);
}
