import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { OWN_IDENTITY, workLabelOf } from "@shared/codeNames";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { UPDATE_SAVE_LIMIT_MS } from "@shared/workUpdate";
import { afterEach, expect, it, vi } from "vitest";
import { HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";
import { deferred } from "../../../tests/helpers/deferred";
import { firstCopyUnit } from "../../../tests/helpers/legacyPackageUnit";
import { packageProgram } from "../../../tests/helpers/packageProgram";
import {
  pendingPackageReload,
  recoverPackageFixture,
} from "../../../tests/helpers/packageRecovery";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { execStart, showUnitSlots } from "../../../tests/helpers/unitExecStart";
import { MADE_LOGIN_FILE } from "../claude/claudeAuth";
import {
  type BackgroundContext,
  backgroundService,
  ownsEffectiveWorker,
  readInstalled,
  rewriteInBackground,
  serviceUnit,
  writeInstalled,
} from "../helper/background";
import { cleanUp } from "../helper/cleanUp";
import { runCli } from "../helper/cli";
import { removeFromHome } from "../helper/fromHome";
import { lockFolder } from "../helper/lock";
import * as packageCopy from "../helper/packageCopy";
import * as packageKind from "../helper/packageInstall";
import { packagePublication } from "../helper/packagePublication";
import { wantedBy } from "../helper/serviceLifecycle";
import {
  beginTrial,
  endTrial,
  finishTrialAcceptance,
  previousOf,
  putBack,
  recoverRunningPackageTrial,
  reservePackageSwitch,
  setAside,
  setAsidePath,
  trialIdentity,
  trialPathOf,
  wentBackForHello,
} from "../helper/updateTrial";
import { workerMaintenanceClaim } from "../helper/workerMaintenance";
import { hostEnv } from "../hostEnv";
import * as platform from "../platform";
import * as managed from "../policy/managedPolicy";
import { createManagedPolicy, type ManagedPolicyOwner } from "../policy/managedPolicy";
import { JoinedHome } from "./joinedHome";

const mounts = vi.hoisted(() => ({ paths: null as { work: string; config: string } | null }));
const coarseClock = vi.hoisted(() => ({ entry: "", ctimeNs: 0n, inaccessible: "" }));
const interrupted = vi.hoisted(() => ({ backup: "", replace: "", attempts: 0 }));
const unreadableTrial = vi.hoisted(() => ({ path: "", reads: [] as number[] }));
const appImageProbe = vi.hoisted(() => ({ supported: false }));
vi.mock("node:child_process", async (actual) => {
  const cp = await actual<typeof import("node:child_process")>();
  return {
    ...cp,
    execFile: (...args: unknown[]) => {
      if (
        appImageProbe.supported &&
        args[0] === "/bin/sh" &&
        Array.isArray(args[1]) &&
        String(args[1][1]).includes("/dev/fuse")
      ) {
        const done = args[3];
        if (typeof done === "function") queueMicrotask(() => done(null, "", ""));
        return;
      }
      return Reflect.apply(cp.execFile, undefined, args);
    },
  };
});
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: (
      path: Parameters<typeof fs.lstatSync>[0],
      options?: Parameters<typeof fs.lstatSync>[1],
    ) => {
      if (String(path) === coarseClock.inaccessible)
        throw Object.assign(new Error("Cannot inspect AppImage target"), { code: "EACCES" });
      const stat = fs.lstatSync(path, options);
      if (String(path) === coarseClock.entry && stat && "ctimeNs" in stat)
        stat.ctimeNs = coarseClock.ctimeNs;
      return stat;
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === unreadableTrial.path) {
        unreadableTrial.reads.push(performance.now());
        throw Object.assign(new Error("Cannot read trial"), { code: "EIO" });
      }
      return fs.readFileSync(...args);
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]) === interrupted.backup) {
        interrupted.backup = "";
        fs.rmSync(join(String(args[0]), "1-installed.json"));
        throw new Error("Backup disposal interrupted");
      }
      return fs.rmSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (
        String(args[1]) === interrupted.replace &&
        /\.infinitary-restore-/.test(String(args[0]))
      ) {
        interrupted.replace = "";
        if (fs.existsSync(args[1])) interrupted.attempts++;
        throw new Error("Atomic replacement interrupted");
      }
      const paths = mounts.paths;
      if (
        paths &&
        String(args[0]).startsWith(`${paths.work}/`) &&
        !String(args[0]).startsWith(`${paths.config}/`) &&
        String(args[1]).startsWith(`${paths.config}/`)
      )
        throw Object.assign(new Error("Invalid cross-device link"), { code: "EXDEV" });
      return fs.renameSync(...args);
    },
  };
});

vi.setConfig({ testTimeout: 10_000 });
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  mounts.paths = null;
  coarseClock.entry = "";
  coarseClock.inaccessible = "";
  appImageProbe.supported = false;
  interrupted.backup = "";
  interrupted.replace = "";
  interrupted.attempts = 0;
  unreadableTrial.path = "";
  unreadableTrial.reads.length = 0;
  vi.restoreAllMocks();
});

const oldVersion = "0.1.20";
const build = "#!/bin/sh\nexit 1\n";

// INF-7881's kept-copy route: the real home connection and watcher shell,
// with a controllable Linux probe and user's service manager on test hosts.
async function joinedPackage(
  eligible: boolean,
  nudge: boolean,
  trialSeconds = 1,
  workSave: Pick<NonNullable<Parameters<typeof world>[0]>, "schedule" | "pauseTasks"> = {},
  managedPolicy?: ManagedPolicyOwner,
) {
  vi.spyOn(platform, "hostPlatform").mockReturnValue("linux");
  vi.spyOn(platform, "thisDeviceSystem").mockReturnValue({ system: "linux", chip: "x64" });
  const eligibility = vi.spyOn(packageCopy, "canKeepPackageCopy").mockResolvedValue(eligible);
  const linuxAppImage = join(scratchDir("infinitary-image-source-"), "infinitary.AppImage");
  writeFileSync(linuxAppImage, build, { mode: 0o700 });
  const at = await world({ linuxAppImage, nudge, fromAnotherMac: true, ...workSave });
  const sys = scratchDir("infinitary-systemd-");
  const unitFile = join(sys, "systemd", "user", `${workLabelOf(OWN_IDENTITY, "release")}.service`);
  const request = join(sys, "systemd-request");
  const commands = join(sys, "systemctl-log");
  const systemctl = join(sys, "systemctl");
  const transientUnit = join(sys, "transient-unit");
  writeFileSync(
    systemctl,
    `#!/bin/sh\n${showUnitSlots([unitFile])}\nprintf '%s\\n' "$*" >> '${commands}'\nif [ "$3" = is-active ]; then test -f '${transientUnit}' && test "$(cat '${transientUnit}')" = "$4" && exit 0; exit 3; fi\n`,
    { mode: 0o700 },
  );
  const systemdRun = join(sys, "systemd-run");
  const armedFrom = join(sys, "armed-from.service");
  writeFileSync(
    systemdRun,
    `#!/bin/sh\nshift 3\nprintf '%s' "\${1#--unit=}" > '${transientUnit}'\nshift 2\nprintf '%s' "$3" > '${request}'\ncp '${unitFile}' '${armedFrom}'\n`,
    { mode: 0o700 },
  );
  let onReload = () => Promise.resolve();
  let onStart = () => Promise.resolve();
  const holdStart = (start: () => Promise<void>) => {
    onStart = start;
  };
  const holdReload = (hold: () => Promise<void>) => {
    onReload = hold;
  };
  const { executable } = packageProgram(oldVersion);
  const context: BackgroundContext = {
    flavor: "release",
    dataDir: at.dataDir,
    uid: 1000,
    homeDir: sys,
    configHome: sys,
    workProgram: executable,
    runtime: () => "systemd",
    systemctl: Object.assign(
      async (args: readonly string[]) => {
        if (args.includes("--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths"))
          return {
            ok: true,
            output: `LoadState=loaded\nFragmentPath=${service.file}\nNeedDaemonReload=no\nDropInPaths=\n`,
          };
        if (args.includes("daemon-reload")) await onReload();
        if (args.includes("start")) await onStart();
        if (args.includes("show") && args.at(-1)?.startsWith("infinitary-update-")) {
          const active =
            existsSync(transientUnit) && readFileSync(transientUnit, "utf8") === args.at(-1);
          return { ok: true, output: active ? "deactivating" : "inactive" };
        }
        if (args.includes("--property=ActiveState"))
          return { ok: true, output: existsSync(service.file) ? "active" : "inactive" };
        return { ok: true, output: args.includes("show") ? "active" : "" };
      },
      { program: systemctl },
    ),
  };
  const service = backgroundService(context, workLabelOf(OWN_IDENTITY, "release"));
  rewriteInBackground(context, service, { launcher: { executable, args: [] }, app: null, env: {} });
  const unit = readFileSync(service.file, "utf8");
  const record = readFileSync(join(at.dataDir, "installed.json"), "utf8");
  const old = () =>
    at.start(
      {
        appVersion: oldVersion,
        readsInstallation: true,
        packageKind: "deb",
        trialSeconds,
        ...(managedPolicy ? { managedPolicy } : {}),
        system: { system: "linux", chip: "x64" },
      },
      context,
    );
  const run = old();
  // Read from every list the home pushed, not the list as it reads now: with
  // the nudge on, an eligible package's update starts as the home hears its
  // version, and its run can end, leaving the list, between two of a poll's looks.
  const listedVersion = () =>
    at.pushed.flat().find((device) => device.id === at.deviceId && device.otherVersion)
      ?.otherVersion?.app;
  await expect.poll(listedVersion).toBe(oldVersion);
  return {
    at,
    run,
    old,
    service,
    executable,
    unit,
    record,
    request,
    commands,
    context,
    armedFrom,
    systemdRun,
    transientUnit,
    eligibility,
    holdReload,
    holdStart,
  };
}

it("automatically fetches the Mac's AppImage before stopping the package and reports the kept copy when back", async () => {
  const { at, run, service, executable, context, armedFrom, unit } = await joinedPackage(
    true,
    true,
  );
  expect(await run.ended).toBe("updated");
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  expect(readInstalled(at.dataDir)).toEqual({ service, app: kept });
  expect(readFileSync(kept, "utf8")).toBe(build);
  expect(readFileSync(armedFrom, "utf8")).toBe(unit);
  expect(readFileSync(service.file, "utf8")).toContain(kept);
  expect(readFileSync(service.file, "utf8")).not.toContain(`"${executable}"`);
  expect(execFileSync(executable, { env: hostEnv(), encoding: "utf8" }).trim()).toBe(oldVersion);
  expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
  at.start({ appVersion: HOME_APP, system: { system: "linux", chip: "x64" } }, context);
  await expect.poll(() => at.view()).toMatchObject({ workVersion: HOME_APP, keepsOwnCopy: true });
  await expect.poll(() => existsSync(trialPathOf(at.dataDir))).toBe(false);
  expect(at.nudged.updates).toEqual([at.deviceId]);
});

it("accepts a connected replacement after maintenance releases without another welcome", async () => {
  const { at, run, context } = await joinedPackage(true, false);
  const update = at.computers.update(at.deviceId);
  void update.catch(() => {});
  expect(await run.ended).toBe("updated");
  const trial = trialPathOf(at.dataDir);
  const release = workerMaintenanceClaim(at.dataDir);
  if (!release) throw new Error("Expected to own worker maintenance");
  const replacement = at.start(
    { appVersion: HOME_APP, system: { system: "linux", chip: "x64" } },
    context,
  );
  try {
    await expect.poll(() => replacement.state().contact).toBe("in-reach");
    expect(existsSync(trial)).toBe(true);
  } finally {
    release();
  }
  await expect.poll(() => existsSync(trial)).toBe(false);
  expect(replacement.state().contact).toBe("in-reach");
  await update;
});

it("puts back the package unit and record when the trial expires without contact", async () => {
  const { at, run, old, service, unit, record, request, commands } = await joinedPackage(
    true,
    false,
  );
  const update = at.computers.update(at.deviceId);
  void update.catch(() => {});
  expect(await run.ended).toBe("updated");
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  execFileSync("/bin/sh", ["-c", readFileSync(request, "utf8")], { env: hostEnv() });
  expect(existsSync(kept)).toBe(false);
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
  expect(readFileSync(commands, "utf8").trim().split("\n")).toEqual([
    "--user daemon-reload",
    `--user restart ${service.label}`,
  ]);
  old();
  await expect.poll(() => at.view()?.otherVersion?.app).toBe(oldVersion);
  await update;
});

it("leaves an ineligible package alone and asks for its password only after a click", async () => {
  const { at, service, unit } = await joinedPackage(false, true);
  await expect.poll(() => at.nudged.raised.length).toBeGreaterThan(0);
  expect(at.nudged.updates).toEqual([]);
  expect(
    await at.computers.update(at.deviceId, { connection: true, packageFallback: true }),
  ).toMatchObject({ asks: "password", connection: true });
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(readInstalled(at.dataDir)).toEqual({ service, app: null });
});

it.each([false, true])(
  "leaves the original package selected when the watcher cannot arm (later occupant: %s)",
  async (replaced) => {
    const { at, service, unit, record, systemdRun } = await joinedPackage(true, false);
    const kept = join(at.dataDir, "app", "infinitary.AppImage");
    writeFileSync(
      systemdRun,
      replaced
        ? `#!/bin/sh\nmv '${kept}' '${kept}.displaced'\nprintf '%s' 'another build' > '${kept}'\nexit 1\n`
        : "#!/bin/sh\nexit 1\n",
    );
    await expect(at.computers.update(at.deviceId)).rejects.toThrow();
    expect(readFileSync(service.file, "utf8")).toBe(unit);
    expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
    if (replaced) expect(readFileSync(kept, "utf8")).toBe("another build");
    else expect(existsSync(kept)).toBe(false);
    expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  },
);

it("cannot let a first-copy watcher claim a later trial, and removes an outstanding trial before its service", async () => {
  const { at, run, service, request, executable } = await joinedPackage(true, false);
  const update = at.computers.update(at.deviceId);
  void update.catch(() => {});
  expect(await run.ended).toBe("updated");
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  const oldWatcher = readFileSync(request, "utf8");
  expect(endTrial(at.dataDir)).toBe(true);
  const previous = previousOf(kept);
  writeFileSync(previous, build, { mode: 0o700 });
  beginTrial(at.dataDir, kept, previous);
  execFileSync("/bin/sh", ["-c", oldWatcher], { env: hostEnv() });
  expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
  expect(readFileSync(previous, "utf8")).toBe(build);
  expect(await cleanUp({ dataDir: at.dataDir, background: null })).toEqual({ kept: [] });
  expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  expect(existsSync(previous)).toBe(false);
  expect(existsSync(kept)).toBe(false);
  expect(existsSync(service.file)).toBe(false);
  expect(execFileSync(executable, { env: hostEnv(), encoding: "utf8" }).trim()).toBe(oldVersion);
  await update;
});

it("installs the package's first copy when app is a separately mounted directory", async () => {
  const { at, run, service, context } = await joinedPackage(true, false);
  mounts.paths = { work: at.dataDir, config: join(at.dataDir, "app") };
  const update = at.computers.update(at.deviceId);
  expect(await Promise.race([run.ended, update])).toBe("updated");
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  expect(readFileSync(kept, "utf8")).toBe(build);
  expect(readInstalled(at.dataDir)).toEqual({ service, app: kept });
  at.start({ appVersion: HOME_APP, system: { system: "linux", chip: "x64" } }, context);
  await expect(update).resolves.toMatchObject({ workVersion: HOME_APP });
  await expect.poll(() => existsSync(setAsidePath(at.dataDir))).toBe(false);
  await expect(ownsEffectiveWorker(context, service)).resolves.toBe(true);
});

it("restores a saved unit without renaming it across mounts", () => {
  const work = scratchDir("infinitary-work-mount-");
  const config = scratchDir("infinitary-config-mount-");
  const unit = join(config, "infinitary-work.service");
  writeFileSync(unit, "[Service]\nExecStart=/opt/infinitary/infinitary work run\n");
  const previous = setAsidePath(work);
  const pairs = setAside(previous, [{ path: unit }]);
  writeFileSync(unit, "[Service]\nExecStart=/home/sam/app/infinitary.AppImage work run\n");
  mounts.paths = { work, config };
  putBack(pairs, previous);
  expect(readFileSync(unit, "utf8")).toBe(
    "[Service]\nExecStart=/opt/infinitary/infinitary work run\n",
  );
  expect(existsSync(previous)).toBe(false);
});

it.each([
  "legacy copy without a receipt",
  "published copy",
  "later occupant",
  "ambiguous legacy copy",
])("recovers an interrupted unarmed first copy without confusing its %s", async (occupant) => {
  const { at, run, old, service, unit, record, context } = await joinedPackage(true, false);
  await run.stop();
  await run.ended;
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
  writeFileSync(kept, build, { mode: 0o700 });
  if (occupant === "published copy" || occupant === "later occupant") {
    const stat = statSync(kept, { bigint: true });
    writeFileSync(packagePublication(previous), `${stat.dev}:${stat.ino}`);
  }
  beginTrial(at.dataDir, kept, previous, process.pid);
  if (occupant === "later occupant" || occupant === "ambiguous legacy copy") {
    renameSync(kept, join(at.dataDir, "unused-copy"));
    writeFileSync(kept, "unrelated AppImage");
    if (occupant === "ambiguous legacy copy") {
      coarseClock.entry = kept;
      coarseClock.ctimeNs = statSync(trialPathOf(at.dataDir), { bigint: true }).mtimeNs;
    }
  }
  const restarted = old();
  await expect.poll(() => restarted.state().contact).toBe("in-reach");
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
  expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  expect(existsSync(previous)).toBe(false);
  expect(wentBackForHello(at.dataDir)).toBeUndefined();
  if (occupant === "later occupant" || occupant === "ambiguous legacy copy") {
    expect(readFileSync(kept, "utf8")).toBe("unrelated AppImage");
    return;
  }
  expect(existsSync(kept)).toBe(false);
  const update = at.computers.update(at.deviceId);
  expect(await Promise.race([restarted.ended, update])).toBe("updated");
  at.start({ appVersion: HOME_APP, system: { system: "linux", chip: "x64" } }, context);
  await expect(update).resolves.toMatchObject({ workVersion: HOME_APP });
});

it.each([
  "occupied",
  "unreadable",
  "personal launcher",
  "foreign preparation receipt",
  "foreign login link",
])("offers the package fallback before starting a copy: %s", async (state) => {
  const { at, run, old, service, context, request, eligibility, executable } = await joinedPackage(
    true,
    false,
  );
  appImageProbe.supported = true;
  eligibility.mockRestore();
  await expect(packageCopy.canKeepPackageCopy(context, service)).resolves.toBe(true);
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  if (state === "personal launcher") {
    const launcher = join(dirname(executable), "resources", "launcher", "infinitary");
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(launcher, `#!/bin/sh\nexec "${executable}" --no-sandbox "$@"\n`, {
      mode: 0o700,
    });
    rewriteInBackground(context, service, {
      launcher: { executable: launcher, args: [] },
      app: null,
      env: {},
    });
    await run.stop();
    const restarted = old();
    await expect.poll(() => restarted.state().contact).toBe("in-reach");
  } else if (state === "foreign login link") {
    const login = wantedBy(service.file);
    rmSync(login, { force: true });
    mkdirSync(dirname(login), { recursive: true });
    symlinkSync(join(dirname(service.file), "other-work.service"), login);
  } else if (state === "foreign preparation receipt") {
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(`${setAsidePath(at.dataDir)}.preparing`, "retained preparation notes");
  } else {
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(app, "unrelated AppImage");
  }
  if (state === "unreadable") {
    await run.stop();
    coarseClock.inaccessible = app;
    const restarted = old();
    await expect.poll(() => restarted.state().contact).toBe("in-reach");
  }
  await expect(at.computers.update(at.deviceId, { packageFallback: true })).resolves.toMatchObject({
    asks: "package-address",
  });
  if (state === "foreign preparation receipt") {
    expect(existsSync(app)).toBe(false);
    expect(readFileSync(`${setAsidePath(at.dataDir)}.preparing`, "utf8")).toBe(
      "retained preparation notes",
    );
  } else if (state === "foreign login link") {
    expect(readlinkSync(wantedBy(service.file))).toBe(
      join(dirname(service.file), "other-work.service"),
    );
    expect(existsSync(app)).toBe(false);
  } else if (state === "personal launcher") expect(existsSync(app)).toBe(false);
  else expect(readFileSync(app, "utf8")).toBe("unrelated AppImage");
  expect(existsSync(request)).toBe(false);
});

it.each(["owned", "replacement", "legacy", "abandoned", "acknowledged"])(
  "retains the runnable copy through removal's sign-out (publication: %s)",
  async (state) => {
    const { at, run, service, context, transientUnit } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    writeFileSync(app, build, { mode: 0o700 });
    const inode = statSync(app, { bigint: true });
    if (state !== "legacy")
      writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    beginTrial(at.dataDir, app, previous, process.pid);
    const id = trialIdentity(at.dataDir);
    const path = trialPathOf(at.dataDir);
    if (state === "legacy") {
      coarseClock.entry = app;
      coarseClock.ctimeNs = statSync(path, { bigint: true }).mtimeNs - 1n;
    }
    if (state === "replacement") {
      renameSync(app, join(at.dataDir, "former-copy"));
      writeFileSync(app, "unrelated AppImage");
    }
    if (state === "abandoned" || state === "acknowledged") {
      renameSync(`${path}.${id}`, `${path}.${id}.going`);
      if (state === "acknowledged") {
        rmSync(`${path}.${id}.going`);
        writeFileSync(`${path}.${id}.restored`, "");
      }
      writeFileSync(transientUnit, `infinitary-update-${id}.service`);
      await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
        unremoved: [path],
      });
      rmSync(transientUnit);
      new JoinedHome(at.dataDir, () => {}).leave(
        { name: "Mac mini", reason: "removed", at: Date.now() },
        [path],
      );
    }
    if (state !== "legacy")
      rewriteInBackground(context, service, {
        launcher: { executable: app, args: [] },
        app,
        env: {},
      });
    const account = join(at.dataDir, "accounts", CLAUDE_PROVIDER_ID, "removed-account");
    mkdirSync(account, { recursive: true });
    writeFileSync(join(account, MADE_LOGIN_FILE), "{}");
    await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
      claude: "later",
    });
    expect(existsSync(app)).toBe(true);
    expect(existsSync(service.file)).toBe(true);
    await expect(
      cleanUp({
        dataDir: at.dataDir,
        background: context,
        signOutClaude: async () => {
          expect(existsSync(app)).toBe(true);
          return "signed-out";
        },
      }),
    ).resolves.toMatchObject({ claude: "signed-out" });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(service.file)).toBe(false);
    if (state === "replacement") expect(readFileSync(app, "utf8")).toBe("unrelated AppImage");
    else expect(existsSync(app)).toBe(false);
  },
);

it("starts deferred sign-out from the verified package unit, never the replaced AppImage", async () => {
  const { at, run, service, context, executable, holdStart } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
  writeFileSync(app, build, { mode: 0o700 });
  const inode = statSync(app, { bigint: true });
  writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
  beginTrial(at.dataDir, app, previous, process.pid);
  renameSync(app, join(at.dataDir, "former-copy"));
  writeFileSync(app, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  rewriteInBackground(context, service, { launcher: { executable: app, args: [] }, app, env: {} });
  const account = join(at.dataDir, "accounts", CLAUDE_PROVIDER_ID, "removed-account");
  mkdirSync(account, { recursive: true });
  writeFileSync(join(account, MADE_LOGIN_FILE), "{}");
  const entry = deferred<{ program: string; result: string }>();
  holdStart(async () => {
    const [program, ...args] = execStart(readFileSync(service.file, "utf8"));
    if (!program) throw new Error("The removed worker lost its launcher");
    const launched = spawnSync(program, args, {
      encoding: "utf8",
      env: hostEnv(),
    });
    entry.resolve({ program, result: launched.stdout.trim() });
  });
  const joined = new JoinedHome(at.dataDir, () => {}).readStrict();
  if (!joined) throw new Error("Expected the enrolled worker");
  await expect(
    removeFromHome({
      dataDir: at.dataDir,
      background: context,
      backgroundEnv: {},
      expected: { homeKey: joined.grant.homeKey, deviceId: joined.grant.deviceId },
    }),
  ).resolves.toMatchObject({ firstmate: "removed" });
  await expect(entry.promise).resolves.toEqual({ program: executable, result: oldVersion });
  expect(readFileSync(app, "utf8")).toBe("#!/bin/sh\nexit 99\n");
});

it.each([false, true])(
  "disposes a published package copy during removal (abandoned switch: %s)",
  async (switching) => {
    const { at, run, service, context } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    writeFileSync(app, build, { mode: 0o700 });
    const stat = statSync(app, { bigint: true });
    writeFileSync(packagePublication(previous), `${stat.dev}:${stat.ino}`);
    beginTrial(at.dataDir, app, previous, spawnSync("/bin/sh", ["-c", "exit 0"]).pid);
    if (switching) reservePackageSwitch(at.dataDir);
    await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toEqual({
      kept: [],
    });
    expect(existsSync(app)).toBe(false);
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
    expect(existsSync(service.file)).toBe(false);
  },
);

function installedPackageCli(
  dataDir: string,
  context: BackgroundContext,
  stop: Promise<void>,
  stdout = new PassThrough(),
  args = ["run", "--background"],
  env: NodeJS.ProcessEnv = {},
) {
  return runCli(args, {
    version: oldVersion,
    place: {
      packaged: true,
      flavor: "release",
      spelling: OWN_IDENTITY,
      dataDir,
      folderSpelling: OWN_IDENTITY,
      move: null,
      retired: false,
    },
    launcher: { executable: process.execPath, args: [] },
    serviceManager: context,
    backgroundEnv: {},
    env,
    stdin: new PassThrough(),
    stdout,
    stopSignal: () => stop,
  });
}

it.each(["package trial", "ordinary removal"])(
  "finishes a departed worker under restriction: %s",
  async (kind) => {
    const { at, run, service, context } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    const path = trialPathOf(at.dataDir);
    if (kind === "package trial") {
      setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
      writeFileSync(app, build, { mode: 0o700 });
      const inode = statSync(app, { bigint: true });
      writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
      beginTrial(at.dataDir, app, previous, process.pid);
      const claim = `${path}.${trialIdentity(at.dataDir)}`;
      renameSync(claim, `${claim}.going`);
    }
    new JoinedHome(at.dataDir, () => {}).leave(
      { name: "Mac mini", reason: "removed", at: Date.now() },
      [path],
    );
    const policyDir = scratchDir("infinitary-departed-package-");
    writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
    const owner = await createManagedPolicy({ standIns: { policyDir } });
    vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
    const stop = deferred<void>();
    const cli = installedPackageCli(at.dataDir, context, stop.promise);
    try {
      await expect.poll(() => existsSync(service.file), { timeout: 3_000 }).toBe(false);
      await expect(cli).resolves.toBe(0);
      expect(existsSync(app)).toBe(false);
      expect(existsSync(service.file)).toBe(false);
      expect(at.work.inReach(at.deviceId)).toBe(false);
    } finally {
      stop.resolve();
      await cli;
    }
  },
);

const packageFixtureUnit = (dataDir: string, executable: string) =>
  serviceUnit({ dataDir, launcher: { executable, args: [] }, env: {} });

it.each(["current claim", "legacy ending", "guarded first-copy launcher"])(
  "retains a package trial through refused daemon-reload and retries from its %s",
  async (state) => {
    const dataDir = scratchDir("infinitary-package-recovery-");
    const unit = join(dataDir, "infinitary-work.service");
    const record = join(dataDir, "installed.json");
    const previous = setAsidePath(dataDir);
    const app = join(dataDir, "app", "infinitary.AppImage");
    const { executable, alias } = packageProgram();
    const oldUnit =
      state === "legacy ending"
        ? packageFixtureUnit(dataDir, executable).replace(
            /^ExecStart=.*$/m,
            () => `ExecStart="${alias}" "--ozone-platform=x11" "work" "run"`,
          )
        : packageFixtureUnit(dataDir, executable);
    const oldRecord = JSON.stringify({
      version: 1,
      app: null,
      service: { file: unit, label: "infinitary-work" },
    });
    writeFileSync(unit, oldUnit);
    writeFileSync(record, oldRecord);
    setAside(previous, [{ path: unit }, { path: record }]);
    beginTrial(dataDir, app, previous, process.pid);
    writeFileSync(app, "trial AppImage");
    const inode = statSync(app, { bigint: true });
    writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    writeInstalled(dataDir, { app, service: { file: unit, label: "infinitary-work" } });
    const entry = packageFixtureUnit(dataDir, app);
    writeFileSync(unit, entry);
    if (state === "guarded first-copy launcher") {
      const id = trialIdentity(dataDir);
      if (!id) throw new Error("Expected the first-copy trial");
      const guarded = firstCopyUnit(entry, dataDir, id);
      writeFileSync(unit, guarded.replace("--no-block", "--wait"));
      await expect(recoverPackageFixture(dataDir, unit, async () => true)).resolves.toBe(false);
      expect(readFileSync(app, "utf8")).toBe("trial AppImage");
      writeFileSync(unit, guarded);
    }
    const legacy = state === "legacy ending";
    if (legacy) {
      const path = `${trialPathOf(dataDir)}.${trialIdentity(dataDir)}`;
      renameSync(path, `${path}.ending`);
      expect(finishTrialAcceptance(dataDir, trialIdentity(dataDir) ?? "", true)).toBe("gone");
      expect(existsSync(previous)).toBe(true);
      await expect(recoverPackageFixture(dataDir, unit, async () => true, true)).resolves.toBe(
        false,
      );
      expect(readFileSync(app, "utf8")).toBe("trial AppImage");
      writeFileSync(unit, oldUnit);
      expect(finishTrialAcceptance(dataDir, trialIdentity(dataDir) ?? "")).toBe("gone");
    }
    await expect(recoverPackageFixture(dataDir, unit, async () => false, legacy)).rejects.toThrow(
      "could not reload",
    );
    expect(readFileSync(unit, "utf8")).toBe(oldUnit);
    expect(existsSync(previous)).toBe(true);
    expect(existsSync(trialPathOf(dataDir))).toBe(true);
    expect(readFileSync(app, "utf8")).toBe("trial AppImage");
    expect(wentBackForHello(dataDir)).toBeTypeOf("function");
    const identity = trialIdentity(dataDir);
    if (!identity) throw new Error("Expected the pending package rollback");
    expect(finishTrialAcceptance(dataDir, identity)).not.toBe("done");
    expect(existsSync(previous)).toBe(true);
    await expect(recoverPackageFixture(dataDir, unit, async () => true, true)).resolves.toBe(true);
    expect(readFileSync(record, "utf8")).toBe(oldRecord);
    expect(existsSync(app)).toBe(false);
    expect(wentBackForHello(dataDir)).toBeTypeOf("function");
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(trialPathOf(dataDir))).toBe(false);
  },
);

it("finishes a package rollback whose acknowledged backup is already gone", async () => {
  const dataDir = scratchDir("infinitary-finished-package-restore-");
  const previous = setAsidePath(dataDir);
  mkdirSync(previous, { recursive: true });
  const app = join(dataDir, "app", "infinitary.AppImage");
  beginTrial(dataDir, app, previous, process.pid);
  const path = trialPathOf(dataDir);
  const trial = JSON.parse(readFileSync(path, "utf8")) as { id: string };
  renameSync(`${path}.${trial.id}`, `${path}.${trial.id}.restored`);
  rmSync(previous, { recursive: true });
  const unit = join(dataDir, "infinitary-work.service");
  const unitText = packageFixtureUnit(dataDir, packageProgram().executable);
  writeFileSync(unit, unitText);
  writeInstalled(dataDir, {
    app: null,
    service: { file: unit, label: "infinitary-work.service" },
  });
  await expect(
    recoverPackageFixture(dataDir, unit, async () => {
      throw new Error("An acknowledged service must not be reloaded again");
    }),
  ).resolves.toBe(true);
  expect(readFileSync(unit, "utf8")).toBe(unitText);
  expect(existsSync(path)).toBe(false);
});

it.each([
  "relocated backup",
  "different service",
  "another folder’s saved unit",
  "saved package with a pre-start hook",
  "another folder’s current unit",
  "different launcher with the same folder route",
])("keeps another installation intact when the package trial names a %s", async (conflict) => {
  const dataDir = scratchDir("infinitary-unowned-package-trial-");
  const unit = join(dataDir, "infinitary-work.service");
  const app = join(dataDir, "app", "infinitary.AppImage");
  mkdirSync(dirname(app), { recursive: true });
  const previous =
    conflict === "relocated backup"
      ? join(scratchDir("infinitary-other-install-backup-"), "before-update")
      : setAsidePath(dataDir);
  const service = { file: unit, label: "infinitary-work.service" };
  const record = join(dataDir, "installed.json");
  const otherFolder = scratchDir("infinitary-other-folder-");
  const prior = packageFixtureUnit(
    conflict === "another folder’s saved unit" ? otherFolder : dataDir,
    packageProgram().executable,
  );
  writeFileSync(
    unit,
    conflict === "saved package with a pre-start hook"
      ? prior.replace("[Service]", '[Service]\nExecStartPre="/usr/bin/true"')
      : prior,
  );
  writeInstalled(dataDir, {
    app: null,
    service:
      conflict === "different service"
        ? { ...service, file: join(dirname(previous), "elsewhere", service.label) }
        : service,
  });
  const pairs = setAside(previous, [{ path: unit }, { path: record }]);
  beginTrial(dataDir, app, previous, process.pid);
  const path = trialPathOf(dataDir);
  const claim = `${path}.${trialIdentity(dataDir)}`;
  if (conflict === "relocated backup") {
    renameSync(claim, `${claim}.going`);
    writeFileSync(`${claim}.restored`, "");
    writeInstalled(dataDir, { app: null, service });
  } else {
    writeFileSync(app, "replacement AppImage");
    writeFileSync(
      unit,
      packageFixtureUnit(
        conflict === "another folder’s current unit" ? otherFolder : dataDir,
        conflict === "different launcher with the same folder route" ? "/usr/bin/false" : app,
      ),
    );
    writeInstalled(dataDir, { app, service });
  }
  const currentUnit = readFileSync(unit, "utf8");
  const currentInstall = readFileSync(record, "utf8");
  await expect(
    recoverPackageFixture(
      dataDir,
      unit,
      async () => {
        throw new Error("An unowned trial cannot change the service");
      },
      true,
    ),
  ).resolves.toBe(false);
  expect(readFileSync(unit, "utf8")).toBe(currentUnit);
  expect(readFileSync(record, "utf8")).toBe(currentInstall);
  expect(pairs.every(({ from }) => existsSync(from))).toBe(true);
  expect(existsSync(path)).toBe(true);
});

it.each(["rollback", "acceptance", "removal"])(
  "finishes the same backup after partial deletion during package %s",
  async (operation) => {
    const { at, run, service, context } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    writeFileSync(app, build, { mode: 0o700 });
    const inode = statSync(app, { bigint: true });
    writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    beginTrial(at.dataDir, app, previous, process.pid);
    const path = trialPathOf(at.dataDir);
    rewriteInBackground(context, service, {
      launcher: { executable: app, args: [] },
      app,
      env: {},
    });
    if (operation === "removal")
      new JoinedHome(at.dataDir, () => {}).leave(
        { name: "Mac mini", reason: "removed", at: Date.now() },
        [path],
      );
    interrupted.backup = previous;
    if (operation === "acceptance") {
      expect(() => endTrial(at.dataDir)).toThrow("Backup disposal interrupted");
      const claim = `${path}.${trialIdentity(at.dataDir)}`;
      expect(existsSync(`${claim}.accepted`)).toBe(true);
      expect(existsSync(`${claim}.ending`)).toBe(false);
    } else if (operation === "rollback") {
      await expect(
        recoverPackageFixture(at.dataDir, service.file, async () => true),
      ).rejects.toThrow("Backup disposal interrupted");
    } else {
      await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
        unremoved: [path],
      });
    }
    expect(existsSync(previous)).toBe(true);
    expect(existsSync(join(previous, "1-installed.json"))).toBe(false);
    expect(existsSync(path)).toBe(true);
    if (operation === "rollback") {
      await expect(
        recoverPackageFixture(
          at.dataDir,
          service.file,
          async () => {
            throw new Error("Acknowledged rollback must not be replayed");
          },
          true,
        ),
      ).resolves.toBe(true);
    } else {
      const policyDir = scratchDir("infinitary-terminal-recovery-");
      writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
      const owner = await createManagedPolicy({ standIns: { policyDir } });
      vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
      vi.spyOn(packageKind, "packageKindHere").mockReturnValue(null);
      const stop = deferred<void>();
      const cli = installedPackageCli(at.dataDir, context, stop.promise);
      try {
        await expect.poll(() => existsSync(path), { timeout: 3_000 }).toBe(false);
        expect(existsSync(service.file)).toBe(operation === "acceptance");
        expect(at.work.inReach(at.deviceId)).toBe(false);
      } finally {
        stop.resolve();
        await cli;
      }
    }
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(app)).toBe(operation === "acceptance");
  },
);

it.each([false, true])(
  "refuses to pause a same-label service owned by another work folder (package trial: %s)",
  async (hasTrial) => {
    const { at, run, service, context } = await joinedPackage(true, false);
    await run.stop();
    const { executable } = packageProgram();
    if (hasTrial) {
      const app = join(at.dataDir, "app", "infinitary.AppImage");
      const previous = setAsidePath(at.dataDir);
      setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
      beginTrial(at.dataDir, app, previous, process.pid);
    }
    const other = packageFixtureUnit(scratchDir("infinitary-other-work-"), executable);
    writeFileSync(service.file, other);
    const manager = vi.spyOn(context, "systemctl");
    const home = new JoinedHome(at.dataDir, () => {});
    const joined = home.readStrict();
    if (!joined) throw new Error("Expected the enrolled worker");
    await expect(
      removeFromHome({
        dataDir: at.dataDir,
        background: context,
        backgroundEnv: {},
        expected: { homeKey: joined.grant.homeKey, deviceId: joined.grant.deviceId },
      }),
    ).resolves.toEqual({ firstmate: "refused", reason: "busy" });
    expect(manager).not.toHaveBeenCalled();
    expect(home.readStrict()).toEqual(joined);
    expect(readFileSync(service.file, "utf8")).toBe(other);
  },
);

it.each([false, true])(
  "finishes local cleanup with an already retired unit and preserves a foreign login link (retired: %s)",
  async (retired) => {
    const { at, run, service, context, executable } = await joinedPackage(true, false);
    await run.stop();
    const link = join(
      dirname(service.file),
      "default.target.wants",
      service.file.split("/").at(-1) ?? "",
    );
    mkdirSync(dirname(link), { recursive: true });
    const foreign = join(scratchDir("infinitary-foreign-login-"), "infinitary-work.service");
    writeFileSync(foreign, packageFixtureUnit(dirname(foreign), executable));
    rmSync(link);
    symlinkSync(foreign, link);
    if (retired) rmSync(service.file);
    const manager = vi.spyOn(context, "systemctl");
    await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toEqual({
      kept: [],
    });
    expect(existsSync(join(at.dataDir, "installed.json"))).toBe(false);
    expect(existsSync(service.file)).toBe(false);
    expect(readFileSync(link, "utf8")).toBe(readFileSync(foreign, "utf8"));
    if (retired) expect(manager.mock.calls.some(([args]) => args[1] === "stop")).toBe(false);
  },
);

it("finishes an already departed worker through the removal command after its unit is gone", async () => {
  const { at, run, service, context } = await joinedPackage(true, false);
  await run.stop();
  const home = new JoinedHome(at.dataDir, () => {});
  const joined = home.readStrict();
  if (!joined) throw new Error("Expected an enrolled worker");
  home.leave({ name: "Mac mini", reason: "removed", at: Date.now() }, [service.file]);
  rmSync(service.file);
  const manager = vi.spyOn(context, "systemctl");
  await expect(
    removeFromHome({
      dataDir: at.dataDir,
      background: context,
      backgroundEnv: {},
      expected: { homeKey: joined.grant.homeKey, deviceId: joined.grant.deviceId },
    }),
  ).resolves.toEqual({ firstmate: "removed", kept: [] });
  expect(home.unfinished()).toBeNull();
  expect(existsSync(join(at.dataDir, "installed.json"))).toBe(false);
  expect(manager.mock.calls.filter(([args]) => args[1] === "stop")).toEqual([]);
});

it("retains unfinished removal until systemd reloads the retired definition", async () => {
  const { at, run, service, context, holdReload } = await joinedPackage(true, false);
  await run.stop();
  let refuse = true;
  holdReload(async () => {
    if (refuse) throw new Error("Manager reload unavailable");
  });
  const manager = vi.spyOn(context, "systemctl");
  await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
    unremoved: [service.file],
  });
  expect(existsSync(service.file)).toBe(false);
  expect(existsSync(join(at.dataDir, "installed.json"))).toBe(true);
  refuse = false;
  await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toEqual({
    kept: [],
  });
  expect(existsSync(join(at.dataDir, "installed.json"))).toBe(false);
  expect(manager.mock.calls.filter(([args]) => args[1] === "stop")).toHaveLength(1);
});

it("keeps the install record when the work unit file is gone but the manager still has a running job", async () => {
  const { at, run, service, context } = await joinedPackage(true, false);
  await run.stop();
  rmSync(service.file);
  const manager = vi.spyOn(context, "systemctl").mockImplementation(async (args) => {
    if (args.includes("--property=ActiveState")) return { ok: true, output: "active\n" };
    if (args[1] === "show")
      return {
        ok: true,
        output: `LoadState=loaded\nFragmentPath=${service.file}\nNeedDaemonReload=yes\nDropInPaths=\n`,
      };
    return { ok: true, output: "" };
  });
  await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
    unremoved: [service.file],
  });
  expect(existsSync(join(at.dataDir, "installed.json"))).toBe(true);
  expect(
    manager.mock.calls.filter(([args]) => ["stop", "daemon-reload"].includes(args[1] ?? "")),
  ).toEqual([]);
});

it("refuses to pause a loaded unit from a different service fragment", async () => {
  const { at, run, service, context, unit } = await joinedPackage(true, false);
  await run.stop();
  const home = new JoinedHome(at.dataDir, () => {});
  const joined = home.readStrict();
  if (!joined) throw new Error("Expected the enrolled worker");
  const manager = vi.spyOn(context, "systemctl").mockResolvedValue({
    ok: true,
    output:
      "LoadState=loaded\nFragmentPath=/different/infinitary-work.service\nNeedDaemonReload=no\nDropInPaths=\n",
  });
  await expect(
    removeFromHome({
      dataDir: at.dataDir,
      background: context,
      backgroundEnv: {},
      expected: { homeKey: joined.grant.homeKey, deviceId: joined.grant.deviceId },
    }),
  ).resolves.toEqual({ firstmate: "refused", reason: "busy" });
  expect(manager.mock.calls.map(([args]) => args[1])).toEqual(["show"]);
  expect(home.readStrict()).toEqual(joined);
  expect(readFileSync(service.file, "utf8")).toBe(unit);
});

it("releases the work folder when the home closes a removal link for a different service", async () => {
  const { at, run, service, context, executable } = await joinedPackage(true, false);
  const home = new JoinedHome(at.dataDir, () => {});
  const joined = home.readStrict();
  expect(joined).not.toBeNull();
  const other = packageFixtureUnit(scratchDir("infinitary-other-work-"), executable);
  writeFileSync(service.file, other);
  const systemctl = vi.spyOn(context, "systemctl");
  await expect(at.computers.remove(at.deviceId)).resolves.toMatchObject({ id: at.deviceId });
  await expect.poll(() => run.ended, { timeout: 3_000 }).toBe("stopped");
  const release = lockFolder(at.dataDir);
  release();
  expect(home.readStrict()).toEqual(joined);
  expect(readFileSync(service.file, "utf8")).toBe(other);
  expect(systemctl).not.toHaveBeenCalled();
});

it("retains a replacement backup when systemd acknowledges the prior rollback", async () => {
  const { at, run, service, context } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
  writeFileSync(app, build, { mode: 0o700 });
  beginTrial(at.dataDir, app, previous, process.pid);
  rewriteInBackground(context, service, { launcher: { executable: app, args: [] }, app, env: {} });
  const retained = join(previous, "retained-work.txt");
  await expect(
    recoverPackageFixture(at.dataDir, service.file, async () => {
      renameSync(previous, `${previous}-verified`);
      mkdirSync(previous);
      writeFileSync(retained, "Retained worker work");
      return true;
    }),
  ).resolves.toBe(false);
  expect(readFileSync(retained, "utf8")).toBe("Retained worker work");
  expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
});

it("never hides the current install record during package restore", async () => {
  const { at, run, service, context, record } = await joinedPackage(true, false);
  await run.stop();
  const installed = join(at.dataDir, "installed.json");
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: installed }]);
  writeFileSync(app, build, { mode: 0o700 });
  beginTrial(at.dataDir, app, previous, process.pid);
  rewriteInBackground(context, service, { launcher: { executable: app, args: [] }, app, env: {} });
  interrupted.replace = installed;
  await expect(recoverPackageFixture(at.dataDir, service.file, async () => true)).rejects.toThrow(
    "Atomic replacement interrupted",
  );
  expect(interrupted.attempts).toBe(1);
  expect(readInstalled(at.dataDir).app).toBe(app);
  await expect(
    recoverPackageFixture(at.dataDir, service.file, async () => true, true),
  ).resolves.toBe(true);
  expect(readFileSync(installed, "utf8")).toBe(record);
});

it("recovers when an older package watcher displaced the install record", async () => {
  const { at, run, service, context, record, unit } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  const installed = join(at.dataDir, "installed.json");
  setAside(previous, [{ path: service.file }, { path: installed }]);
  writeFileSync(app, build, { mode: 0o700 });
  const inode = statSync(app, { bigint: true });
  writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
  beginTrial(at.dataDir, app, previous, process.pid);
  const ticket = `${trialPathOf(at.dataDir)}.${trialIdentity(at.dataDir)}`;
  renameSync(ticket, `${ticket}.going`);
  renameSync(installed, join(at.dataDir, "displaced-install.json"));
  await recoverRunningPackageTrial(context);
  expect(readFileSync(installed, "utf8")).toBe(record);
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  expect(existsSync(app)).toBe(false);
});

it("recovers the displaced install record from a verified bare systemd start under restriction", async () => {
  const { at, run, service, context, record, unit } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const installed = join(at.dataDir, "installed.json");
  setAside(setAsidePath(at.dataDir), [{ path: service.file }, { path: installed }]);
  beginTrial(at.dataDir, app, setAsidePath(at.dataDir), process.pid);
  const path = trialPathOf(at.dataDir);
  const claim = `${path}.${trialIdentity(at.dataDir)}`;
  renameSync(claim, `${claim}.going`);
  renameSync(installed, join(at.dataDir, "displaced-install.json"));
  const policyDir = scratchDir("infinitary-bare-managed-recovery-");
  writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
  const owner = await createManagedPolicy({ standIns: { policyDir } });
  vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
  vi.spyOn(packageKind, "packageKindHere").mockReturnValue("deb");
  const systemctl = context.systemctl;
  const manager = vi
    .spyOn(context, "systemctl")
    .mockImplementation((args) =>
      args.includes("--property=MainPID")
        ? Promise.resolve({ ok: true, output: String(process.pid) })
        : systemctl(args),
    );
  const stop = deferred<void>();
  const cli = installedPackageCli(at.dataDir, context, stop.promise, new PassThrough(), ["run"], {
    INVOCATION_ID: "927ba26f77b14411bf784eb02f784fe8",
  });
  try {
    await expect.poll(() => existsSync(path), { timeout: 3_000 }).toBe(false);
    expect(manager.mock.calls.some(([args]) => args.includes("--property=MainPID"))).toBe(true);
    expect(readFileSync(installed, "utf8")).toBe(record);
    expect(readFileSync(service.file, "utf8")).toBe(unit);
    expect(at.work.inReach(at.deviceId)).toBe(false);
  } finally {
    stop.resolve();
    await cli;
  }
});

it("reconstructs the displaced package install record before removing its enrollment", async () => {
  const { at, run, service, context } = await joinedPackage(true, false);
  await run.stop();
  const home = new JoinedHome(at.dataDir, () => {});
  const joined = home.readStrict();
  if (!joined) throw new Error("Expected the enrolled worker");
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  const installed = join(at.dataDir, "installed.json");
  setAside(previous, [{ path: service.file }, { path: installed }]);
  beginTrial(at.dataDir, app, previous, process.pid);
  renameSync(installed, join(at.dataDir, "displaced-install.json"));
  const saved = join(previous, "1-installed.json");
  const record = readFileSync(saved, "utf8");
  writeFileSync(saved, '{"version":1,"app":null,"service":null}');
  const remove = () =>
    removeFromHome({
      dataDir: at.dataDir,
      background: context,
      backgroundEnv: {},
      expected: { homeKey: joined.grant.homeKey, deviceId: joined.grant.deviceId },
    });
  await expect(remove()).resolves.toEqual({ firstmate: "refused", reason: "busy" });
  expect(home.readStrict()).toEqual(joined);
  writeFileSync(saved, record);
  await expect(remove()).resolves.toEqual({ firstmate: "removed", kept: [] });
  expect(home.readStrict()).toBeNull();
  expect(existsSync(service.file)).toBe(false);
});

it.each(["unactivated legacy", "unmatched legacy backup", "published with unmatched backup"])(
  "deletes only owned bytes during package removal: %s",
  async (kind) => {
    const { at, run, service, context, executable } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    writeFileSync(app, build, { mode: 0o700 });
    beginTrial(at.dataDir, app, previous, process.pid);
    const path = trialPathOf(at.dataDir);
    coarseClock.entry = app;
    coarseClock.ctimeNs = statSync(path, { bigint: true }).mtimeNs - 1n;
    if (kind !== "unactivated legacy")
      writeFileSync(join(previous, "1-installed.json"), '{"version":1,"app":null,"service":null}');
    if (kind === "published with unmatched backup") {
      const inode = statSync(app, { bigint: true });
      writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    }
    expect(readInstalled(at.dataDir).app).toBeNull();
    await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toEqual({
      kept: [],
    });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(app)).toBe(kind === "unmatched legacy backup");
    expect(existsSync(previous)).toBe(kind !== "unactivated legacy");
    if (kind === "published with unmatched backup") {
      const original = readFileSync(join(previous, "1-installed.json"), "utf8");
      const fetched = join(scratchDir("infinitary-next-package-copy-"), "infinitary.AppImage");
      writeFileSync(fetched, build, { mode: 0o700 });
      rewriteInBackground(context, service, {
        launcher: { executable, args: [] },
        app: null,
        env: {},
      });
      await expect(
        packageCopy.keepPackageCopy({ context, env: {} }, service, fetched),
      ).rejects.toThrow("EEXIST");
      expect(readFileSync(join(previous, "1-installed.json"), "utf8")).toBe(original);
    }
  },
);

it.each([false, true])(
  "retries departed package removal from the installed login entry after a saved file is repaired (unit: %s)",
  async (missingUnit) => {
    const { at, run, service, context, executable } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    const saved = join(
      previous,
      missingUnit ? `0-${service.file.split("/").at(-1)}` : "1-installed.json",
    );
    const oldRecord = readFileSync(saved, "utf8");
    if (missingUnit) rmSync(saved);
    else writeFileSync(saved, '{"version":1,"app":null,"service":null}');
    writeFileSync(app, build, { mode: 0o700 });
    const inode = statSync(app, { bigint: true });
    writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    renameSync(app, join(at.dataDir, "prior-AppImage"));
    writeFileSync(app, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    beginTrial(at.dataDir, app, previous, process.pid);
    const path = trialPathOf(at.dataDir);
    new JoinedHome(at.dataDir, () => {}).leave(
      { name: "Mac mini", reason: "removed", at: Date.now() },
      [path],
    );
    rewriteInBackground(context, service, {
      launcher: { executable: app, args: [] },
      app,
      env: {},
    });
    await expect(cleanUp({ dataDir: at.dataDir, background: context })).resolves.toMatchObject({
      unremoved: [path],
    });
    expect(existsSync(app)).toBe(true);
    expect(existsSync(previous)).toBe(true);
    expect(existsSync(`${path}.${trialIdentity(at.dataDir)}`)).toBe(true);
    writeFileSync(saved, oldRecord);
    const [program, ...args] = execStart(readFileSync(service.file, "utf8"));
    expect(program).toBe(executable);
    expect(spawnSync(program ?? "", args, { encoding: "utf8", env: hostEnv() }).stdout.trim()).toBe(
      oldVersion,
    );
    const stop = deferred<void>();
    const cli = installedPackageCli(
      at.dataDir,
      context,
      stop.promise,
      new PassThrough(),
      args.slice(2),
    );
    try {
      await expect(cli).resolves.toBe(0);
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(app, "utf8")).toBe("#!/bin/sh\nexit 99\n");
    } finally {
      stop.resolve();
      await cli;
    }
  },
);

it.each(["prior", "foreign", "current with unreadable backup"] as const)(
  "checks the loaded route before restoring a package entry (%s)",
  async (route) => {
    const { at, run, service, context, executable, unit } = await joinedPackage(true, false);
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
    const saved = join(previous, "1-installed.json");
    writeFileSync(saved, '{"version":1,"app":null,"service":null}');
    writeFileSync(app, build, { mode: 0o700 });
    beginTrial(at.dataDir, app, previous, process.pid);
    const trial = trialPathOf(at.dataDir);
    new JoinedHome(at.dataDir, () => {}).leave(
      { name: "Mac mini", reason: "removed", at: Date.now() },
      [trial],
    );
    rewriteInBackground(context, service, {
      launcher: { executable: app, args: [] },
      app,
      env: {},
    });
    const backup = join(previous, `0-${basename(service.file)}`);
    if (route === "current with unreadable backup") unreadableTrial.path = backup;
    const loaded =
      route === "prior"
        ? unit
        : route === "foreign"
          ? unit.replace(executable, join(dirname(executable), "other", "infinitary"))
          : readFileSync(service.file, "utf8");
    const owned = route !== "foreign";
    const { background, reloads, pending } = pendingPackageReload(context, service.file, loaded);
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(cleanUp({ dataDir: at.dataDir, background })).resolves.toMatchObject({
        unremoved: [trial],
      });
    expect(reloads).toEqual(owned ? [executable, executable] : []);
    expect(pending()).toBe(!owned);
    expect(execStart(readFileSync(service.file, "utf8"))[0]).toBe(owned ? executable : app);
    expect(readFileSync(saved, "utf8")).toBe('{"version":1,"app":null,"service":null}');
    expect(existsSync(app)).toBe(true);
    unreadableTrial.path = "";
    expect(readFileSync(backup, "utf8")).toBe(unit);
  },
);

it("backs off an unchanged unfinished removal without repeating its result", async () => {
  const { at, run, service, context, holdReload } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
  writeFileSync(app, build, { mode: 0o700 });
  beginTrial(at.dataDir, app, previous, process.pid);
  const path = trialPathOf(at.dataDir);
  new JoinedHome(at.dataDir, () => {}).leave(
    { name: "Mac mini", reason: "removed", at: Date.now() },
    [path],
  );
  const attempts: number[] = [];
  holdReload(async () => {
    attempts.push(performance.now());
    throw new Error("Manager reload unavailable");
  });
  const policyDir = scratchDir("infinitary-pending-removal-");
  writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
  const owner = await createManagedPolicy({ standIns: { policyDir } });
  vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
  const stop = deferred<void>();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const cli = installedPackageCli(at.dataDir, context, stop.promise, stdout);
  try {
    await expect.poll(() => attempts.length, { timeout: 6_000 }).toBeGreaterThanOrEqual(3);
    const [, second, third] = attempts;
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(1_900);
    expect(output.split(path)).toHaveLength(2);
    expect(existsSync(path)).toBe(true);
  } finally {
    stop.resolve();
    await cli;
  }
});

it("logs a persistent restricted recovery fault only when it changes", async () => {
  const { at, run, context } = await joinedPackage(true, false);
  await run.stop();
  const path = trialPathOf(at.dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  unreadableTrial.path = path;
  const policyDir = scratchDir("infinitary-unreadable-package-trial-");
  writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
  const owner = await createManagedPolicy({ standIns: { policyDir } });
  vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
  vi.spyOn(packageKind, "packageKindHere").mockReturnValue("deb");
  const stop = deferred<void>();
  const cli = installedPackageCli(at.dataDir, context, stop.promise);
  try {
    await expect
      .poll(() => unreadableTrial.reads.length, { timeout: 6_000 })
      .toBeGreaterThanOrEqual(3);
    const [, second, third] = unreadableTrial.reads;
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(1_900);
    expect(
      readFileSync(join(at.dataDir, "work.log"), "utf8").match(/Cannot read trial/g),
    ).toHaveLength(1);
    expect(at.work.inReach(at.deviceId)).toBe(false);
  } finally {
    stop.resolve();
    await cli;
  }
});

it("retries refused local recovery without waiting for managed policy to lift", async () => {
  const { at, run, service, context, record, unit, holdReload } = await joinedPackage(true, false);
  await run.stop();
  const app = join(at.dataDir, "app", "infinitary.AppImage");
  const previous = setAsidePath(at.dataDir);
  setAside(previous, [{ path: service.file }, { path: join(at.dataDir, "installed.json") }]);
  writeFileSync(app, build, { mode: 0o700 });
  const stat = statSync(app, { bigint: true });
  writeFileSync(packagePublication(previous), `${stat.dev}:${stat.ino}`);
  beginTrial(at.dataDir, app, previous, process.pid);
  const policyDir = scratchDir("infinitary-restricted-package-");
  writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
  const owner = await createManagedPolicy({ standIns: { policyDir } });
  vi.spyOn(managed, "createManagedPolicy").mockResolvedValue(owner);
  vi.spyOn(packageKind, "packageKindHere").mockReturnValue("deb");
  const refused = deferred<void>();
  holdReload(async () => {
    holdReload(async () => {});
    refused.resolve();
    throw new Error("User manager is temporarily unavailable");
  });
  const stop = deferred<void>();
  const cli = installedPackageCli(at.dataDir, context, stop.promise);
  try {
    await refused.promise;
    expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
    await expect.poll(() => existsSync(trialPathOf(at.dataDir)), { timeout: 4_000 }).toBe(false);
    expect(existsSync(app)).toBe(false);
    expect(readFileSync(service.file, "utf8")).toBe(unit);
    expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
    expect(at.work.inReach(at.deviceId)).toBe(false);
  } finally {
    stop.resolve();
    await cli;
  }
});

it.each([false, true])(
  "finishes an old package rollback without deleting a new backup made during reload (ambiguous file: %s)",
  async (ambiguous) => {
    const { at, run, service, unit, record } = await joinedPackage(true, false);
    await run.stop();
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    const previous = setAsidePath(at.dataDir);
    const pairs = setAside(previous, [
      { path: service.file },
      { path: join(at.dataDir, "installed.json") },
    ]);
    writeFileSync(app, build, { mode: 0o700 });
    beginTrial(at.dataDir, app, previous, process.pid);
    const path = trialPathOf(at.dataDir);
    const ending = `${path}.${trialIdentity(at.dataDir)}.ending`;
    renameSync(`${path}.${trialIdentity(at.dataDir)}`, ending);
    putBack(pairs, previous);
    if (ambiguous) {
      writeFileSync(app, "unrelated AppImage");
      coarseClock.entry = app;
      coarseClock.ctimeNs = statSync(path, { bigint: true }).mtimeNs;
    }
    expect(existsSync(previous)).toBe(false);
    const appearing = join(previous, "retained");
    await expect(
      recoverPackageFixture(
        at.dataDir,
        service.file,
        async () => {
          mkdirSync(previous);
          writeFileSync(appearing, record);
          return false;
        },
        true,
      ),
    ).resolves.toBe(false);
    expect(existsSync(ending)).toBe(true);
    await expect(
      recoverPackageFixture(at.dataDir, service.file, async () => true, true),
    ).resolves.toBe(true);
    expect(readFileSync(appearing, "utf8")).toBe(record);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(ending)).toBe(false);
    if (ambiguous) expect(readFileSync(app, "utf8")).toBe("unrelated AppImage");
    else expect(existsSync(app)).toBe(false);
    expect(readFileSync(service.file, "utf8")).toBe(unit);
    expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
  },
);

it("restores the package when managed policy stops an uncommitted switch during reload", async () => {
  const policyDir = scratchDir("infinitary-package-policy-");
  const policy = await createManagedPolicy({ standIns: { policyDir } });
  stops.push(() => policy.stop());
  const { at, run, unit, service, record, holdReload } = await joinedPackage(
    true,
    false,
    1,
    {},
    policy,
  );
  const release = deferred<void>();
  const reloading = deferred<void>();
  holdReload(() => {
    reloading.resolve();
    return release.promise;
  });
  const update = at.computers.update(at.deviceId);
  void update.catch(() => {});
  try {
    await reloading.promise;
    writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
    await policy.refresh();
    expect(policy.remoteAccessSignal().aborted).toBe(true);
  } finally {
    release.resolve();
  }
  expect(await run.ended).toBe("policy-stopped");
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
  expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  expect(existsSync(join(at.dataDir, "app", "infinitary.AppImage"))).toBe(false);
  await expect(update).rejects.toThrow();
});

it("refuses a package first copy without replacing an occupied AppImage path", async () => {
  const { at, service, unit, record, request } = await joinedPackage(true, false);
  const kept = join(at.dataDir, "app", "infinitary.AppImage");
  mkdirSync(dirname(kept), { recursive: true });
  writeFileSync(kept, "pre-existing AppImage", { mode: 0o700 });
  await expect(at.computers.update(at.deviceId)).rejects.toThrow();
  expect(readFileSync(kept, "utf8")).toBe("pre-existing AppImage");
  expect(readFileSync(service.file, "utf8")).toBe(unit);
  expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
  expect(existsSync(request)).toBe(false);
});

it("keeps the expired watcher from restoring while the installer is reloading the unit", async () => {
  const { at, run, unit, service, request, holdReload } = await joinedPackage(true, false, 0);
  const reload = deferred<void>();
  const reloading = deferred<void>();
  holdReload(() => {
    reloading.resolve();
    return reload.promise;
  });
  const update = at.computers.update(at.deviceId);
  void update.catch(() => {});
  await reloading.promise;
  const observed = join(scratchDir("infinitary-watcher-wait-"), "waiting");
  const env = hostEnv();
  const watcher = new Promise<void>((resolve, reject) => {
    execFile(
      "/bin/sh",
      [
        "-c",
        `sleep() { touch '${observed}'; command sleep "$@"; }\n${readFileSync(request, "utf8")}`,
      ],
      { env, timeout: 4000 },
      (error) => (error ? reject(error) : resolve()),
    );
  });
  try {
    const state = await Promise.race([
      expect
        .poll(() => existsSync(observed))
        .toBe(true)
        .then(() => "waiting"),
      watcher.then(() => "restored"),
    ]);
    expect(state).toBe("waiting");
    expect(readFileSync(service.file, "utf8")).toContain("infinitary.AppImage");
  } finally {
    reload.resolve();
    await watcher;
  }
  expect(await run.ended).toBe("updated");
  expect(readFileSync(service.file, "utf8")).toBe(unit);
});

// INF-7881 requires recovery even when the replacement never reaches the Mac.
it.each(["before", "after"] as const)(
  "runs the package after a new user manager starts %s the rollback claim",
  async (phase) => {
    const { at, run, old, service, unit, record, commands, request, transientUnit } =
      await joinedPackage(true, false);
    const update = at.computers.update(at.deviceId);
    void update.catch(() => {});
    expect(await run.ended).toBe("updated");
    const kept = join(at.dataDir, "app", "infinitary.AppImage");
    const watched = readFileSync(transientUnit, "utf8");
    const trialUnit = readFileSync(service.file, "utf8");
    const [launcher, ...args] = execStart(trialUnit);
    const start = () => spawnSync(launcher ?? "", args, { env: hostEnv() }).status;
    if (phase === "after") {
      const interrupted = spawnSync(
        "/bin/sh",
        ["-c", `cp() { exit 77; }\n${readFileSync(request, "utf8")}`],
        { env: hostEnv() },
      );
      expect(interrupted.status).toBe(77);
      expect(start()).toBe(1);
      expect(readFileSync(service.file, "utf8")).toBe(trialUnit);
      expect(existsSync(kept)).toBe(true);
    }
    rmSync(transientUnit);
    rmSync(request);
    expect(start()).toBe(1);
    expect(readFileSync(transientUnit, "utf8")).toBe(watched);
    expect(readFileSync(service.file, "utf8")).toBe(trialUnit);
    execFileSync("/bin/sh", ["-c", readFileSync(request, "utf8")], { env: hostEnv() });
    expect(readFileSync(service.file, "utf8")).toBe(unit);
    expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
    expect(existsSync(kept)).toBe(false);
    expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
    expect(readFileSync(commands, "utf8").trim().split("\n")).toEqual([
      ...(phase === "after" ? [`--user --quiet is-active ${watched}`] : []),
      `--user --quiet is-active ${watched}`,
      "--user daemon-reload",
      `--user restart ${service.label}`,
    ]);
    const [program, ...packageArgs] = execStart(readFileSync(service.file, "utf8"));
    expect(
      execFileSync(program ?? "", packageArgs, { env: hostEnv(), encoding: "utf8" }).trim(),
    ).toBe(oldVersion);
    const restarted = old();
    await expect.poll(() => restarted.state().contact).toBe("in-reach");
    await update;
  },
);

// Docs/devices.md, “Update now”: a package password question cannot take the cut.
it.each(["before route check", "after route check"] as const)(
  "keeps the password question ahead of the turn cut when eligibility changes %s",
  async (loss) => {
    const limit = deferred<() => void>();
    const cuts: boolean[] = [];
    let loseEligibility = () => {};
    const { at, eligibility } = await joinedPackage(true, false, 1, {
      schedule: (ms, run) => {
        if (ms === UPDATE_SAVE_LIMIT_MS) {
          limit.resolve(run);
          return () => {};
        }
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      pauseTasks: (_id, { signal, waiting, now }) => {
        if (now) {
          cuts.push(true);
          if (loss === "after route check") loseEligibility();
          return Promise.resolve("saved");
        }
        waiting(["Fix the footer"]);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    loseEligibility = () => {
      eligibility.mockResolvedValue(false);
    };
    const form = { connection: true, packageFallback: true } as const;
    const held = at.computers.update(at.deviceId, form);
    void held.catch(() => {});
    await expect.poll(() => at.view()?.updateWork?.tasks).toEqual(["Fix the footer"]);
    (await limit.promise)();
    await held;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
    if (loss === "before route check") {
      loseEligibility();
      expect(await at.computers.update(at.deviceId, { ...form, now: true })).toMatchObject({
        asks: "password",
        connection: true,
      });
      expect(cuts).toEqual([]);
      expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
      eligibility.mockResolvedValue(true);
      // The password reply belongs to the package route, even if the probe now passes.
      await expect(
        at.computers.update(at.deviceId, { ...form, now: true, password: "worker-test" }),
      ).rejects.toMatchObject({ refusal: "cannot-send" });
      expect(cuts).toEqual([true]);
      expect(at.view()?.updateLetGo).toBeUndefined();
    } else {
      await expect(at.computers.update(at.deviceId, { ...form, now: true })).rejects.toMatchObject({
        refusal: "failed",
        lines: [expect.stringContaining("keeps no copy"), "Try the update again from Devices."],
      });
      expect(cuts).toEqual([true]);
    }
  },
);
