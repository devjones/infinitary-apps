import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { OWN_IDENTITY, workLabelOf } from "@shared/codeNames";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { UPDATE_SAVE_LIMIT_MS } from "@shared/workUpdate";
import { afterEach, expect, it, vi } from "vitest";
import { HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { execStart } from "../../../tests/helpers/unitExecStart";
import { MADE_LOGIN_FILE } from "../claude/claudeAuth";
import {
  type BackgroundContext,
  backgroundService,
  readInstalled,
  rewriteInBackground,
} from "../helper/background";
import { cleanUp } from "../helper/cleanUp";
import { runCli } from "../helper/cli";
import * as packageCopy from "../helper/packageCopy";
import * as packageKind from "../helper/packageInstall";
import {
  beginTrial,
  endTrial,
  packagePublication,
  previousOf,
  putBack,
  recoverPackageTrial,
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
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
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
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${commands}'\nif [ "$3" = is-active ]; then test -f '${transientUnit}' && test "$(cat '${transientUnit}')" = "$4" && exit 0; exit 3; fi\n`,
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
  const holdReload = (hold: () => Promise<void>) => {
    onReload = hold;
  };
  const context: BackgroundContext = {
    flavor: "release",
    dataDir: at.dataDir,
    uid: 1000,
    homeDir: sys,
    configHome: sys,
    runtime: () => "systemd",
    systemctl: Object.assign(
      async (args: readonly string[]) => {
        if (args.includes("daemon-reload")) await onReload();
        if (args.includes("show") && args.at(-1)?.startsWith("infinitary-update-")) {
          const active =
            existsSync(transientUnit) && readFileSync(transientUnit, "utf8") === args.at(-1);
          return { ok: true, output: active ? "deactivating" : "inactive" };
        }
        return { ok: true, output: args.includes("show") ? "active" : "" };
      },
      { program: systemctl },
    ),
  };
  const service = backgroundService(context, workLabelOf(OWN_IDENTITY, "release"));
  const executable = join(sys, "infinitary");
  writeFileSync(executable, "#!/bin/sh\nprintf '0.1.20\\n'\n", { mode: 0o700 });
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

it.each(["occupied", "unreadable"])(
  "offers the package fallback when the copy target is %s",
  async (state) => {
    const { at, run, old, service, context, request, eligibility } = await joinedPackage(
      true,
      false,
    );
    appImageProbe.supported = true;
    eligibility.mockRestore();
    await expect(packageCopy.canKeepPackageCopy(context, service)).resolves.toBe(true);
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(app, "unrelated AppImage");
    if (state === "unreadable") {
      await run.stop();
      coarseClock.inaccessible = app;
      const restarted = old();
      await expect.poll(() => restarted.state().contact).toBe("in-reach");
    }
    await expect(
      at.computers.update(at.deviceId, { packageFallback: true }),
    ).resolves.toMatchObject({
      asks: "package-address",
    });
    expect(readFileSync(app, "utf8")).toBe("unrelated AppImage");
    expect(existsSync(request)).toBe(false);
  },
);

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

function installedPackageCli(dataDir: string, context: BackgroundContext, stop: Promise<void>) {
  return runCli(["run", "--background"], {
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
    env: {},
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stopSignal: () => stop,
  });
}

it("finishes a departed package rollback under restriction without a home grant", async () => {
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
  const claim = `${path}.${trialIdentity(at.dataDir)}`;
  renameSync(claim, `${claim}.going`);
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
    await expect.poll(() => existsSync(path), { timeout: 3_000 }).toBe(false);
    await expect(cli).resolves.toBe(0);
    expect(existsSync(app)).toBe(false);
    expect(existsSync(service.file)).toBe(false);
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
  "finishes an old package rollback after the old writer already removed its backup (ambiguous file: %s)",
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
    await expect(
      recoverPackageTrial(at.dataDir, service.file, async () => false, true),
    ).resolves.toBe(false);
    expect(existsSync(ending)).toBe(true);
    await expect(
      recoverPackageTrial(at.dataDir, service.file, async () => true, true),
    ).resolves.toBe(true);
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
