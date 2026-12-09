import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { APP_IDENTITIES, OWN_IDENTITY } from "@shared/codeNames";
import type { HandoverProcess } from "../folderMove/takeOver";
import {
  type BackgroundContext,
  readInstalledStrict,
  type Service,
  serviceUnit,
} from "./background";
import { isLinuxCheckoutLaunch, linuxPackageRunBinary, realpathSyncOrSelf } from "./launcher";
import {
  recordedTrialStart,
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
      return (
        unitStartsApp(context.dataDir, service.file, installed.app) ||
        recordedTrialStart(context.dataDir, service.file) ||
        restoredPackageUnit(context.dataDir, service.file)
      );
    }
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
    return (
      JSON.stringify(commands) === JSON.stringify(routeInUnit(generated).commands.ExecStart) ||
      restoredPackageUnit(context.dataDir, service.file) ||
      (commands.length === 1 &&
        !!start?.[0] &&
        isLinuxCheckoutLaunch(start[0], start[1]) &&
        start.slice(2).join(" ") === "--ozone-platform=x11 work run --background")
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
  const direct = !holder.command.appImage && realpathSyncOrSelf(launcher) === actual;
  const mounted = holder.command.appImage === realpathSyncOrSelf(launcher);
  const wrapped = linuxPackageRunBinary(launcher) === actual;
  const actualArgs =
    wrapped && holder.command.args[0] === "--no-sandbox"
      ? holder.command.args.slice(1)
      : holder.command.args;
  if (!(direct || wrapped || mounted) || JSON.stringify(args) !== JSON.stringify(actualArgs))
    return null;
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

async function linuxMainPid(context: LinuxBackground, service: Service): Promise<number | null> {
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
): Promise<LinuxBackground | null> {
  try {
    const label = service.label.endsWith(".service") ? service.label : `${service.label}.service`;
    if (service.file !== join(systemdUserUnits(context.configHome), label)) return null;
    ownLoginLink(service.file);
    const found =
      previousFolder && unitBelongsToFolder(previousFolder, service.file)
        ? { ...context, dataDir: previousFolder }
        : context;
    if ((await effectiveWorkerRoute(found, service, true, undefined, expected)) === "refused")
      return null;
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

/** Stop an owned unit before unlinking it, then require the manager to read the deletion. */
export async function retireLinuxWorker(
  dataDir: string,
  context: BackgroundContext | null,
  service: Service,
): Promise<boolean> {
  const exists = () => lstatSync(service.file, { throwIfNoEntry: false }) !== undefined;
  const present = exists();
  if (present && !unitBelongsToFolder(dataDir, service.file)) return false;
  if (context && "systemctl" in context) {
    const manager = await managerOf(context).readiness();
    if (manager === "unknown") return false;
    if (manager === "available") {
      if (present) {
        const pid = await linuxMainPid(context, service);
        if (!(await ownsEffectiveWorker(context, service))) return false;
        if (pid !== process.pid && (await managerOf(context).stop(service.label)).kept)
          return false;
      } else {
        const state = await effectiveLinuxUnit(context.systemctl, service);
        if (!state || (!state.absent && !state.atFile)) return false;
        // Neither the removed definition nor LoadState proves the job is stopped.
        if ((await managerOf(context).activity(service.label)) !== "stopped") return false;
      }
    }
    if (exists() && (!present || !unitBelongsToFolder(dataDir, service.file))) return false;
    if (ownLoginLink(service.file, true)) rmSync(wantedBy(service.file), { force: true });
    rmSync(service.file, { force: true });
    return manager !== "available" || managerOf(context).reload();
  }
  if (ownLoginLink(service.file, true)) rmSync(wantedBy(service.file), { force: true });
  rmSync(service.file, { force: true });
  return true;
}
