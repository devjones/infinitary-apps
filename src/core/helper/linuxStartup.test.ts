import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DeviceGrant } from "@shared/devices";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createKeyIdentity } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { processCommand, stopOlderCopyNow } from "../folderMove/takeOver";
import {
  type BackgroundContext,
  BackgroundRestoreError,
  backgroundService,
  backgroundState,
  bootUnit,
  handoverAgentPauses,
  pauseInstalledWorker,
  pauseNewerWork,
  readAutomaticStartup,
  readInstalled,
  recoverWorker,
  restartInBackground,
  retireLinuxWorker,
  retireStrays,
  serviceLabel,
  serviceUnit,
  stageWorkerRecovery,
  startInBackground,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import { updateFromHome } from "./fromHome";
import * as installedWorker from "./installedWorker";
import { linuxStartup, systemdRuntime } from "./linuxStartup";
import { lockFolder } from "./lock";
import { retireAcknowledgedAppImages, retireRemovedAppImages } from "./retainedAppImages";
import { type Systemctl, wantedBy } from "./serviceLifecycle";
import { updateHere } from "./update";
import { setAside, setAsidePath, trialPathOf, trialWatchOf } from "./updateTrial";

// INF-1575/INF-1617: keep joining when automatic startup is unsupported, without a next-login promise.
// Failure readings are from the plan's disposable Ubuntu 24.04 container, not localized-error matching.
const noBus = { ok: false, output: "Failed to connect to bus: No medium found" };
const noManager: Systemctl = async () => noBus;

function loadedWorker(directory: string, executable = "/opt/infinitary/infinitary") {
  return {
    commands: {
      ExecStart: [[executable, "--ozone-platform=x11", "work", "run", "--background"]],
      ExecCondition: [
        [
          "/bin/sh",
          "-c",
          'test -e "$$1" || test -e "$$2"',
          "sh",
          join(directory, "home.json"),
          join(directory, "left.json"),
        ],
      ],
      ExecStartPre: [],
      ExecStartPost: [],
      ExecStop: [],
      ExecStopPost: [],
    },
    environment: [],
    unsetEnvironment: ["WAYLAND_DISPLAY"],
  };
}

describe("Linux automatic startup facts", () => {
  it("distinguishes the reproduced container from an inactive systemd user", async () => {
    expect(await linuxStartup(noManager, 1000, () => "unavailable")).toBe("unavailable");
    const loggedOut: Systemctl = async (args) =>
      args[0] === "--system" ? { ok: true, output: "inactive\n" } : noBus;
    expect(await linuxStartup(loggedOut, 1000, () => "systemd")).toBe("at-login");
  });
  it("keeps a working user manager under unusual system startup", async () => {
    expect(
      await linuxStartup(
        async () => ({ ok: true, output: "PATH=/usr/bin" }),
        1000,
        () => "unavailable",
      ),
    ).toBe("available");
  });
  it("never invents an absent session from failed or unreadable probes", async () => {
    expect(await linuxStartup(noManager, 1000, () => "systemd")).toBe("unknown");
    expect(await linuxStartup(noManager, 1000, () => "unknown")).toBe("unknown");
    expect(
      await linuxStartup(
        async () => {
          throw new Error("read refused");
        },
        1000,
        () => "systemd",
      ),
    ).toBe("unknown");
    expect(
      await linuxStartup(
        async (args) => (args[0] === "--system" ? { ok: true, output: "active\n" } : noBus),
        1000,
        () => "systemd",
      ),
    ).toBe("unknown");
  });
  it("reads the runtime marker and keeps unreadable facts unknown", () => {
    const dir = scratchDir("infinitary-systemd-runtime-");
    expect(systemdRuntime(join(dir, "absent"))).toBe("unavailable");
    mkdirSync(join(dir, "system"));
    expect(systemdRuntime(join(dir, "system"))).toBe("systemd");
    writeFileSync(join(dir, "file"), "not a directory");
    expect(systemdRuntime(join(dir, "file"))).toBe("unknown");
    expect(systemdRuntime(join(dir, "file", "system"))).toBe("unknown");
  });
});

// The approved plan also requires the setup and status owners to preserve the distinction.
describe("Linux worker setup and reconnect classification", () => {
  function setup(options: {
    runtime: "systemd" | "unavailable" | "unknown";
    user: boolean;
    restart?: boolean;
    onUserRead?: () => void;
    onUnitRead?: () => void;
  }) {
    const homeDir = scratchDir("infinitary-linux-background-");
    const calls: string[][] = [];
    const context: BackgroundContext = {
      homeDir,
      dataDir: join(homeDir, "work"),
      configHome: join(homeDir, ".config"),
      uid: 1000,
      flavor: "dev",
      runtime: () => options.runtime,
      systemctl: async (args) => {
        calls.push([...args]);
        if (args[0] === "--system")
          return options.runtime === "systemd" ? { ok: true, output: "inactive\n" } : noBus;
        if (args[1] === "show-environment") {
          options.onUserRead?.();
          return options.user ? { ok: true, output: "PATH=/usr/bin" } : noBus;
        }
        if (args[1] === "restart" && options.restart === false)
          return { ok: false, output: "Operation refused" };
        if (args[1] === "show") {
          options.onUnitRead?.();
          if (!options.user) return noBus;
          const label = basename(args.at(-1) ?? "");
          const file = join(
            homeDir,
            ".config",
            "systemd",
            "user",
            label.endsWith(".service") ? label : `${label}.service`,
          );
          const present = existsSync(file);
          if (args[2] === "--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths")
            return present
              ? {
                  ok: true,
                  output: `LoadState=loaded\nFragmentPath=${file}\nNeedDaemonReload=no\nDropInPaths=\n`,
                }
              : { ok: true, output: "LoadState=not-found\n" };
          return {
            ok: true,
            output: present && options.restart !== false ? "active\n" : "inactive\n",
          };
        }
        return { ok: true, output: "" };
      },
    };
    return { context, calls };
  }
  // docs/helper.md: a verified offline installed worker can keep a copy for its next login.
  it("keeps the home’s Linux update for the next login without a live watcher", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: false });
    const { dataDir } = context;
    const { key, cert } = createKeyIdentity("Ubuntu worker");
    const grant: DeviceGrant = {
      key,
      cert,
      at: "192.0.2.20:47623",
      kind: "work",
      deviceId: "ubuntu-box",
      homeKey: createKeyIdentity("Home").pin,
    };
    new JoinedHome(dataDir, () => {}).join(grant, 1_000);
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await expect(startInBackground(context, { launcher, env: {}, app: null })).resolves.toBe(
      "at-login",
    );
    const prior = readInstalled(dataDir);
    if (!prior.service) throw new Error("Expected a login unit");
    calls.length = 0;
    const fetched = join(scratchDir("inf-linux-home-update-"), "infinitary.AppImage");
    const contents = '#!/bin/sh\nexec /opt/infinitary/infinitary "$@"\n';
    writeFileSync(fetched, contents, { mode: 0o755 });
    await expect(
      updateFromHome({ dataDir, background: context, backgroundEnv: {}, expected: grant }, fetched),
    ).resolves.toEqual({ firstmate: "updated", background: "at-login" });
    const app = join(dataDir, "app", basename(fetched));
    expect(readInstalled(dataDir)).toEqual({ app, service: prior.service });
    expect(readFileSync(app, "utf8")).toBe(contents);
    expect(readFileSync(prior.service.file, "utf8")).toContain(`ExecStart="${app}"`);
    expect(existsSync(trialPathOf(dataDir))).toBe(false);
    expect(
      calls.some((args) => ["start", "restart", "daemon-reload"].includes(args[1] ?? "")),
    ).toBe(false);
  });

  // docs/helper.md: the currently selected executable stays runnable across login during an offline update.
  it.each(["inactive", "manager ready", "unit loaded"] as const)(
    "keeps the selected AppImage bytes across offline publication: %s",
    async (login) => {
      const kernel = {
        runtime: "systemd" as const,
        user: false,
        onUserRead: () => {},
        onUnitRead: () => {},
      };
      const { context, calls } = setup(kernel);
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const { dataDir } = context;
      const { key, cert } = createKeyIdentity("Ubuntu worker");
      const grant: DeviceGrant = {
        key,
        cert,
        at: "192.0.2.20:47623",
        kind: "work",
        deviceId: "ubuntu-box",
        homeKey: createKeyIdentity("Home").pin,
      };
      new JoinedHome(dataDir, () => {}).join(grant, 1_000);
      const appDir = join(dataDir, "app");
      mkdirSync(appDir);
      const app = join(appDir, "infinitary.AppImage");
      const original = '#!/bin/sh\nexec /opt/infinitary/infinitary "$@"\n';
      writeFileSync(app, original, { mode: 0o755 });
      await expect(
        startInBackground(context, { launcher: { executable: app, args: [] }, app, env: {} }),
      ).resolves.toBe("at-login");
      const installed = readInstalled(dataDir);
      if (!installed.service) throw new Error("Expected the prior login unit");
      const priorUnit = readFileSync(installed.service.file, "utf8");
      const bin = scratchDir("infinitary-offline-systemd-");
      const submitted = join(bin, "submissions");
      writeFileSync(
        join(bin, "systemd-run"),
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$(dirname "$0")/submissions"\nexit 1\n',
        { mode: 0o755 },
      );
      Object.assign(context.systemctl, { program: join(bin, "systemctl") });
      expect(trialWatchOf(context, installed.service)?.wrap[0]).toBe(join(bin, "systemd-run"));

      const fetched = join(scratchDir("infinitary-offline-update-"), basename(app));
      const replacement = '#!/bin/sh\nexec /opt/infinitary-new/infinitary "$@"\n';
      writeFileSync(fetched, replacement, { mode: 0o755 });
      let launchAtLogin: string | undefined;
      let endWorker: (() => void) | undefined;
      const loginNow = () => {
        kernel.user = true;
        endWorker = lockFolder(dataDir);
      };
      kernel.onUserRead = () => {
        if (launchAtLogin !== undefined) return;
        if (
          readdirSync(appDir).some(
            (name) => name.endsWith(".AppImage") && name !== basename(app),
          ) ||
          readFileSync(app, "utf8") !== original
        ) {
          launchAtLogin = readFileSync(app, "utf8");
          if (login === "manager ready") loginNow();
          else if (login === "unit loaded")
            kernel.onUnitRead = () => {
              if (!kernel.user) loginNow();
            };
        }
      };
      calls.length = 0;
      const publish = vi.spyOn(installedWorker, "writeInstalled");
      const result = await updateFromHome(
        { dataDir, background: context, backgroundEnv: {}, expected: grant },
        fetched,
      ).finally(() => {
        endWorker?.();
        const writes = publish.mock.calls.length;
        publish.mockRestore();
        expect(writes).toBe(login === "inactive" ? 1 : 0);
      });
      expect(launchAtLogin).toBe(original);
      expect(readFileSync(app, "utf8")).toBe(original);
      expect(existsSync(submitted)).toBe(false);
      expect(
        calls.filter((args) =>
          ["start", "stop", "restart", "daemon-reload"].includes(args[1] ?? ""),
        ),
      ).toEqual([]);
      expect(workerRecoveryPending(dataDir)).toBe(false);
      if (login !== "inactive") {
        expect(endWorker).toBeTypeOf("function");
        expect(result).toEqual({ firstmate: "refused", reason: "not-kept" });
        expect(readInstalled(dataDir)).toEqual(installed);
        expect(readdirSync(appDir)).toEqual([basename(app)]);
        expect(readFileSync(installed.service.file, "utf8")).toBe(priorUnit);
      } else {
        expect(result).toEqual({ firstmate: "updated", background: "at-login" });
        const current = readInstalled(dataDir);
        if (!current.app) throw new Error("Expected the next login executable");
        expect(readFileSync(current.app, "utf8")).toBe(replacement);
        expect(readFileSync(installed.service.file, "utf8")).toContain(
          `ExecStart="${current.app}"`,
        );
      }
    },
  );

  // docs/helper.md: next-login replacements don't retire images until a verified handoff or removal.
  it.each(["acknowledgment", "removal"] as const)(
    "retires only owned images across repeated offline updates after %s",
    async (end) => {
      const state = { runtime: "systemd" as const, user: false };
      const { context } = setup(state);
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const { dataDir } = context;
      const { key, cert } = createKeyIdentity("Ubuntu worker");
      const grant: DeviceGrant = {
        key,
        cert,
        at: "192.0.2.20:47623",
        kind: "work",
        deviceId: "ubuntu-box",
        homeKey: createKeyIdentity("Home").pin,
      };
      new JoinedHome(dataDir, () => {}).join(grant, 1_000);
      const appDir = join(dataDir, "app");
      mkdirSync(appDir);
      const first = join(appDir, "infinitary.AppImage");
      const wrapper = (root: string) => `#!/bin/sh\nexec ${root}/infinitary "$@"\n`;
      writeFileSync(first, wrapper("/opt/infinitary"), { mode: 0o755 });
      await expect(
        startInBackground(context, {
          launcher: { executable: first, args: [] },
          app: first,
          env: {},
        }),
      ).resolves.toBe("at-login");
      const fetched = join(scratchDir("inf-linux-repeated-update-"), basename(first));
      const images: string[] = [];
      for (const root of ["/opt/infinitary-preview", "/opt/infinitary-next"]) {
        writeFileSync(fetched, wrapper(root), { mode: 0o755 });
        await expect(
          updateFromHome(
            { dataDir, background: context, backgroundEnv: {}, expected: grant },
            fetched,
          ),
        ).resolves.toEqual({ firstmate: "updated", background: "at-login" });
        const { app } = readInstalled(dataDir);
        if (!app) throw new Error("Expected the selected AppImage");
        images.push(app);
      }
      const [second, selected] = images;
      const installed = readInstalled(dataDir);
      if (!second || !selected || !installed.service) throw new Error("Expected all installations");
      expect(readFileSync(first, "utf8")).toBe(wrapper("/opt/infinitary"));
      expect(readFileSync(second, "utf8")).toBe(wrapper("/opt/infinitary-preview"));
      const unrelated = join(
        appDir,
        "infinitary-next-c58dbe5a-169f-4fb4-8289-806f31000849.AppImage",
      );
      writeFileSync(unrelated, wrapper("/opt/unrelated"), { mode: 0o755 });
      rmSync(second);
      writeFileSync(second, wrapper("/opt/replaced-by-person"), { mode: 0o755 });
      if (end === "removal") {
        await expect(retireRemovedAppImages(context, installed)).resolves.toBe(false);
        expect(existsSync(first)).toBe(true);
        await expect(retireLinuxWorker(dataDir, context, installed.service)).resolves.toBe(true);
        await expect(retireRemovedAppImages(context, installed)).resolves.toBe(true);
      } else {
        state.user = true;
        let mainPid = process.pid + 1;
        const running = {
          ...context,
          workLauncher: { executable: selected, args: [] },
          systemctl: (args: readonly string[]) =>
            args.includes("--property=MainPID")
              ? Promise.resolve({ ok: true, output: String(mainPid) })
              : context.systemctl(args),
        };
        await retireAcknowledgedAppImages(running, () => true);
        expect(existsSync(first)).toBe(true);
        mainPid = process.pid;
        await retireAcknowledgedAppImages(
          { ...running, workLauncher: { executable: first, args: [] } },
          () => true,
        );
        expect(existsSync(first)).toBe(true);
        await retireAcknowledgedAppImages(running, () => true);
      }
      expect(existsSync(first)).toBe(false);
      expect(readFileSync(second, "utf8")).toBe(wrapper("/opt/replaced-by-person"));
      expect(readFileSync(unrelated, "utf8")).toBe(wrapper("/opt/unrelated"));
      expect(readFileSync(selected, "utf8")).toBe(wrapper("/opt/infinitary-next"));
    },
  );

  // docs/helper.md: a renamed next-login update must keep its predecessor restorable until publication.
  it("restores the predecessor unit if offline publication fails after retirement", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: false });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const { dataDir } = context;
    const { key, cert } = createKeyIdentity("Ubuntu worker");
    const grant: DeviceGrant = {
      key,
      cert,
      at: "192.0.2.20:47623",
      kind: "work",
      deviceId: "ubuntu-box",
      homeKey: createKeyIdentity("Home").pin,
    };
    new JoinedHome(dataDir, () => {}).join(grant, 1_000);
    const app = join(dataDir, "app", "infinitary.AppImage");
    const contents = '#!/bin/sh\nexec /opt/infinitary/infinitary "$@"\n';
    mkdirSync(dirname(app));
    writeFileSync(app, contents, { mode: 0o755 });
    await expect(
      startInBackground(
        { ...context, spelling: "fm" },
        { launcher: { executable: app, args: [] }, app, env: {} },
      ),
    ).resolves.toBe("at-login");
    const prior = readInstalled(dataDir);
    if (!prior.service) throw new Error("Expected the prior login unit");
    const original = prior.service.file;
    const unit = readFileSync(original, "utf8");
    const fetched = join(scratchDir("inf-linux-renamed-update-"), basename(app));
    writeFileSync(fetched, contents.replace("/opt/infinitary/", "/opt/infinitary-next/"), {
      mode: 0o755,
    });
    const destination = backgroundService(context, serviceLabel(context.flavor, "inf"));
    const write = installedWorker.writeInstalled;
    const publish = vi.spyOn(installedWorker, "writeInstalled");
    let attemptedAfterRetirement = false;
    publish.mockImplementation((dir, next) => {
      if (next.service?.file === destination.file) {
        attemptedAfterRetirement = !existsSync(original) && !existsSync(wantedBy(original));
        throw new Error("The install record became read-only during publication");
      }
      write(dir, next);
    });
    calls.length = 0;
    try {
      await expect(
        updateFromHome(
          {
            dataDir,
            background: { ...context, spelling: "inf" },
            backgroundEnv: {},
            expected: grant,
          },
          fetched,
        ),
      ).resolves.toEqual({ firstmate: "refused", reason: "not-kept" });
    } finally {
      publish.mockRestore();
    }
    expect(attemptedAfterRetirement).toBe(true);
    expect(workerRecoveryPending(dataDir)).toBe(false);
    expect(readInstalled(dataDir)).toEqual(prior);
    expect(readFileSync(original, "utf8")).toBe(unit);
    expect(existsSync(wantedBy(original))).toBe(true);
    expect(existsSync(destination.file)).toBe(false);
    expect(readFileSync(app, "utf8")).toBe(contents);
    expect(calls.filter(([, verb]) => verb === "start" || verb === "restart")).toEqual([]);
  });

  // A manager can retain a live job after its definition disappears.
  it("refuses a not-found unit slot whose independent activity is still active", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    const active = {
      ...context,
      systemctl: async (args: readonly string[]) => {
        const observed = await context.systemctl(args);
        return args.includes("--property=ActiveState") ? { ok: true, output: "active" } : observed;
      },
    };
    await expect(startInBackground(active, { launcher, env: {}, app: null })).resolves.toBe(
      "failed",
    );
    expect(readInstalled(context.dataDir).service).toBeNull();
    expect(
      calls.filter((args) => ["daemon-reload", "restart", "stop"].includes(args[1] ?? "")),
    ).toEqual([]);
  });

  it("does not journal or stop a pause cancelled during the effective owner read", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await startInBackground(context, {
      launcher: { executable: "/opt/infinitary/infinitary", args: [] },
      env: {},
      app: null,
    });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    const policy = new AbortController();
    const manager = context.systemctl;
    const checking = {
      ...context,
      systemctl: async (args: readonly string[]) => {
        const state = await manager(args);
        if (args[1] === "show") policy.abort();
        return state;
      },
    };
    await expect(pauseInstalledWorker(checking, service, policy.signal)).resolves.toBe("refused");
    expect(calls.some((args) => args[1] === "stop")).toBe(false);
    expect(workerRecoveryPending(context.dataDir)).toBe(false);
  });

  it("cancels after reading activity without stopping or journaling the installed worker", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await startInBackground(context, {
      launcher: { executable: "/opt/infinitary/infinitary", args: [] },
      env: {},
      app: null,
    });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    const policy = new AbortController();
    const checking = {
      ...context,
      systemctl: async (args: readonly string[]) => {
        const state = await context.systemctl(args);
        if (args.includes("--property=ActiveState")) policy.abort();
        return state;
      },
    };
    await expect(pauseInstalledWorker(checking, service, policy.signal)).resolves.toBe("refused");
    expect(calls.some((args) => args[1] === "stop")).toBe(false);
    expect(workerRecoveryPending(context.dataDir)).toBe(false);
  });

  // docs/helper.md: only the effective worker for this folder can be paused.
  it.each(["installed pause", "newer work"] as const)(
    "does not stop a route replaced during the activity read in %s",
    async (operation) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
      await startInBackground(context, { launcher, env: {}, app: null });
      const { service } = readInstalled(context.dataDir);
      if (!service) throw new Error("No prior unit");
      const otherFolder = join(context.homeDir, "other-work");
      const foreign = serviceUnit({ dataDir: otherFolder, launcher, env: {} });
      let activityRead = false;
      const manager = context.systemctl;
      const checking = {
        ...context,
        systemctl: async (args: readonly string[]) => {
          const observed = await manager(args);
          if (args.includes("--property=ActiveState")) {
            activityRead = true;
            writeFileSync(service.file, foreign);
          }
          return observed;
        },
      };
      calls.length = 0;
      if (operation === "installed pause")
        await expect(pauseInstalledWorker(checking, service)).resolves.toBe("refused");
      else await pauseNewerWork(checking);
      expect(activityRead).toBe(true);
      expect(calls.filter(([, verb]) => verb === "stop")).toEqual([]);
      expect(readFileSync(service.file, "utf8")).toBe(foreign);
      expect(workerRecoveryPending(context.dataDir)).toBe(false);
    },
  );

  it.each(["refused while active", "logged out", "already inactive"])(
    "reports the installed worker pause accurately when %s",
    async (state) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      await startInBackground(context, {
        launcher: { executable: "/opt/infinitary/infinitary", args: [] },
        env: {},
        app: null,
      });
      const { service } = readInstalled(context.dataDir);
      if (!service) throw new Error("No prior unit");
      const loggedOut = state === "logged out";
      const wasActive = state === "refused while active";
      const original = context.systemctl;
      const result = await pauseInstalledWorker(
        {
          ...context,
          systemctl: async (args) => {
            const seen = await original(args);
            if (loggedOut && args[0] === "--user") return noBus;
            if (state === "already inactive" && args.includes("--property=ActiveState"))
              return { ok: true, output: "inactive" };
            return wasActive && args[1] === "stop"
              ? { ok: false, output: "Operation refused" }
              : seen;
          },
        },
        service,
      );
      expect(result).toBe(wasActive ? "refused" : "unchanged");
      expect(calls.some((args) => args[1] === "stop")).toBe(wasActive);
      expect(workerRecoveryPending(context.dataDir)).toBe(wasActive);
      expect(readInstalled(context.dataDir).service).toEqual(service);
    },
  );

  it("does not mistake an external cleanup's folder lock for systemd's service process", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await startInBackground(context, {
      launcher: { executable: "/opt/infinitary/infinitary", args: [] },
      env: {},
      app: null,
    });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    let canStop = false;
    const release = lockFolder(context.dataDir);
    const manager = context.systemctl;
    const removing: BackgroundContext = {
      ...context,
      systemctl: async (args) => {
        const result = await manager(args);
        if (args.includes("--property=MainPID"))
          return { ok: true, output: String(process.pid + 1) };
        return args[1] === "stop" && !canStop ? { ok: false, output: "Operation refused" } : result;
      },
    };
    try {
      await expect(retireLinuxWorker(context.dataDir, removing, service)).resolves.toBe(false);
      expect(existsSync(service.file)).toBe(true);
      expect(existsSync(wantedBy(service.file))).toBe(true);
      canStop = true;
      await expect(retireLinuxWorker(context.dataDir, removing, service)).resolves.toBe(true);
      expect(existsSync(service.file)).toBe(false);
      expect(calls.filter((args) => args[1] === "stop")).toEqual([
        ["--user", "stop", service.label],
        ["--user", "stop", service.label],
      ]);
    } finally {
      release();
    }
  });

  // The manager can change ownership while acknowledging the earlier stop.
  it("leaves the definition and login link when the stopped label acquires another fragment", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await startInBackground(context, {
      launcher: { executable: "/opt/infinitary/infinitary", args: [] },
      env: {},
      app: null,
    });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    const before = readFileSync(service.file, "utf8");
    const foreign = join(scratchDir("infinitary-other-unit-"), basename(service.file));
    const retirementStart = calls.length;
    let stopped = false;
    const removing = {
      ...context,
      systemctl: async (args: readonly string[]) => {
        const result = await context.systemctl(args);
        if (args[1] === "stop" && result.ok) stopped = true;
        if (
          stopped &&
          args.includes("--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths")
        )
          return {
            ok: true,
            output: `LoadState=loaded\nFragmentPath=${foreign}\nNeedDaemonReload=no\nDropInPaths=\n`,
          };
        return result;
      },
    };
    await expect(retireLinuxWorker(context.dataDir, removing, service)).resolves.toBe(false);
    expect(readFileSync(service.file, "utf8")).toBe(before);
    expect(existsSync(wantedBy(service.file))).toBe(true);
    const retired = calls.slice(retirementStart);
    expect(retired.filter((args) => args[1] === "stop")).toEqual([
      ["--user", "stop", service.label],
    ]);
    expect(retired.some((args) => args[1] === "daemon-reload")).toBe(false);
  });

  it("retires a verified worker from before the explicit background argument", async () => {
    const { context } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const launcher = {
      executable: "/opt/infinitary/resources/launcher/infinitary",
      args: ["--ozone-platform=x11"],
    };
    const legacy = { ...context, workLauncher: launcher };
    await startInBackground(legacy, { launcher, env: {}, app: null });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    writeFileSync(service.file, readFileSync(service.file, "utf8").replace(' "--background"', ""));
    await expect(retireLinuxWorker(context.dataDir, legacy, service)).resolves.toBe(true);
    expect(existsSync(service.file)).toBe(false);
    expect(existsSync(wantedBy(service.file))).toBe(false);
  });

  it.each(["previous installer", "current run", "redirected folder"])(
    "checks ownership before retiring a stray unit for the %s",
    async (owner) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
      const installed = { ...context, workLauncher: launcher, spelling: "inf" as const };
      await startInBackground(installed, { launcher, env: {}, app: null });
      const stray = backgroundService(installed, serviceLabel("dev", "fm"));
      const foreign = owner === "redirected folder";
      const unit = serviceUnit({
        dataDir: context.dataDir,
        launcher,
        env: foreign ? { FM3000_HELPER_DATA_DIR: join(context.homeDir, "other-work") } : {},
      });
      writeFileSync(stray.file, unit);
      symlinkSync(stray.file, wantedBy(stray.file));
      const systemctl: Systemctl = async (args) => {
        const readback = await context.systemctl(args);
        return args.includes("--property=MainPID") && owner === "current run"
          ? { ok: true, output: String(process.pid) }
          : readback;
      };
      calls.length = 0;
      await retireStrays({ ...installed, systemctl });
      expect(existsSync(stray.file)).toBe(foreign);
      expect(existsSync(wantedBy(stray.file))).toBe(foreign);
      expect(calls.filter((args) => args[1] === "stop" || args[1] === "daemon-reload")).toEqual(
        foreign
          ? []
          : owner === "current run"
            ? [
                ["--user", "daemon-reload"],
                ["--user", "stop", "--no-block", stray.label],
              ]
            : [
                ["--user", "stop", stray.label],
                ["--user", "daemon-reload"],
              ],
      );
    },
  );

  // docs/helper.md: an unreadable startup state cannot clear the prior restart obligation.
  it("defers replacement when systemd cannot report the prior unit's activity", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(context, { launcher, env: {}, app: null });
    const installed = readInstalled(context.dataDir);
    if (!installed.service) throw new Error("No prior unit");
    const { file } = installed.service;
    const prior = readFileSync(file, "utf8");
    const previous = setAsidePath(context.dataDir);
    const pairs = setAside(previous, [{ path: file }]);
    const manager = context.systemctl;
    calls.length = 0;
    await expect(
      startInBackground(
        {
          ...context,
          systemctl: (args) =>
            args.includes("--property=ActiveState")
              ? Promise.resolve({
                  ok: false,
                  output: "Failed to get properties: Connection reset by peer",
                })
              : manager(args),
        },
        { launcher, env: {}, app: null, recoveryFiles: { previous, pairs, remove: null } },
      ),
    ).resolves.toBe("failed");
    expect(
      calls.filter(([, verb]) => verb === "daemon-reload" || verb === "restart" || verb === "stop"),
    ).toEqual([]);
    expect(readInstalled(context.dataDir)).toEqual(installed);
    expect(readFileSync(file, "utf8")).toBe(prior);
  });

  it("does not report a changed-label install as running when the prior unit refuses retirement", async () => {
    const { context } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground({ ...context, spelling: "fm" }, { launcher, env: {}, app: null });
    const installed = readInstalled(context.dataDir);
    if (!installed.service) throw new Error("No prior unit");
    const prior = installed.service;
    const before = readFileSync(prior.file, "utf8");
    const previous = setAsidePath(context.dataDir);
    const pairs = setAside(previous, [{ path: prior.file }]);
    const manager = context.systemctl;
    await expect(
      startInBackground(
        {
          ...context,
          spelling: "inf",
          systemctl: (args) =>
            args[1] === "stop" && args[2] === prior.label
              ? Promise.resolve({ ok: false, output: "Operation refused" })
              : manager(args),
        },
        { launcher, env: {}, app: null, recoveryFiles: { previous, pairs, remove: null } },
      ),
    ).rejects.toThrow(prior.label);
    expect(readInstalled(context.dataDir)).toEqual(installed);
    expect(readFileSync(prior.file, "utf8")).toBe(before);
    expect(existsSync(wantedBy(prior.file))).toBe(true);
  });

  it.each(["resource limit", "redirected command"])(
    "handles a systemd override when it is a %s",
    async (kind) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      await startInBackground(context, {
        launcher: { executable: "/opt/infinitary/infinitary", args: [] },
        env: {},
        app: null,
      });
      const { service } = readInstalled(context.dataDir);
      if (!service) throw new Error("No prior unit");
      const dropIn = join(dirname(service.file), `${service.label}.d`, "override.conf");
      mkdirSync(dirname(dropIn), { recursive: true });
      const harmless = kind === "resource limit";
      writeFileSync(
        dropIn,
        harmless
          ? "[Service]\nLimitNOFILE=4096\n"
          : "[Service]\nExecStart=\nExecStart=/opt/other/infinitary work run\n",
      );
      calls.length = 0;
      const manager = context.systemctl;
      await expect(
        restartInBackground(
          {
            ...context,
            readRoute: async () =>
              loadedWorker(context.dataDir, harmless ? undefined : "/opt/other/infinitary"),
            systemctl: async (args) => {
              const state = await manager(args);
              return {
                ...state,
                output: state.output.replace("DropInPaths=\n", `DropInPaths=${dropIn}\n`),
              };
            },
          },
          service,
        ),
      ).resolves.toBe(harmless ? "running" : "failed");
      expect(calls.filter((args) => args[1] === "restart")).toEqual(
        harmless ? [["--user", "restart", service.label]] : [],
      );
    },
  );

  it.each([
    ["a stop hook", "ExecStopPost=/usr/bin/logger stopped"],
    ["a bind mount", "BindPaths=/srv/replacement:/home/crew"],
  ])("refuses to stop a current definition with %s", async (_kind, directive) => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    await startInBackground(context, {
      launcher: { executable: "/opt/infinitary/infinitary", args: [] },
      env: {},
      app: null,
    });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    const changed = readFileSync(service.file, "utf8").replace(
      "[Service]\n",
      `[Service]\n  ${directive}\n`,
    );
    writeFileSync(service.file, changed);
    calls.length = 0;
    await expect(pauseInstalledWorker(context, service)).resolves.toBe("refused");
    expect(calls.filter((args) => args[1] === "stop")).toEqual([]);
    expect(readFileSync(service.file, "utf8")).toBe(changed);
  });

  it.each([
    "packaged",
    "source checkout",
    "foreign executable",
    "foreign executable with the same name",
    "mounted AppImage",
    "installed path naming a mounted AppImage",
    "changed before resume",
  ])("binds Linux handover to its paused run definition: %s", async (kind) => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const label = "com.getinfinitary.infinitary.dev.run";
    const service = { label, file: join(context.configHome, "systemd/user", `${label}.service`) };
    mkdirSync(dirname(service.file), { recursive: true });
    const source = kind === "source checkout";
    const checkout = join(context.homeDir, "checkout");
    const electron = join(checkout, "node_modules/electron/dist/electron");
    if (source) {
      mkdirSync(dirname(electron), { recursive: true });
      writeFileSync(electron, "", { mode: 0o700 });
      mkdirSync(join(checkout, "out/main"), { recursive: true });
      writeFileSync(join(checkout, "out/main/index.js"), "");
      writeFileSync(
        join(checkout, "package.json"),
        JSON.stringify({ name: "infinitary", main: "./out/main/index.js" }),
      );
    }
    const image = kind.endsWith("AppImage");
    const appImage = join(context.homeDir, "infinitary.AppImage");
    const binary = source
      ? electron
      : image
        ? "/tmp/.mount_infini3JPX0B/infinitary"
        : "/opt/infinitary/infinitary";
    const launcher = source
      ? electron
      : image
        ? appImage
        : "/opt/infinitary/resources/launcher/infinitary";
    const args = source ? [checkout] : [];
    writeFileSync(service.file, bootUnit({ launcher: { executable: launcher, args }, env: {} }));
    const pid = 24580;
    const hostname = "studio";
    const from = context.homeDir;
    symlinkSync(`${hostname}-${pid}`, join(from, "SingletonLock"));
    const manager = context.systemctl;
    const pair = handoverAgentPauses({
      ...context,
      systemctl: async (args) =>
        args.includes("--property=MainPID") ? { ok: true, output: String(pid) } : manager(args),
    });
    const proc = scratchDir("infinitary-handover-proc-");
    const entry = join(proc, String(pid));
    mkdirSync(entry);
    const foreign = kind.startsWith("foreign executable");
    const actual = foreign
      ? kind.endsWith("same name")
        ? "/different/infinitary"
        : "/different/worker"
      : binary;
    symlinkSync(actual, join(entry, "exe"));
    const reported = kind === "mounted AppImage" ? binary : launcher;
    writeFileSync(
      join(entry, "cmdline"),
      [reported, ...args, "--ozone-platform=x11", "run", ""].join("\0"),
    );
    const expectedPause = !image && !foreign;
    const signs: NodeJS.Signals[] = [];
    await expect(
      stopOlderCopyNow(from, pid, {
        ...pair,
        platform: "linux",
        hostname,
        runAgent: service,
        runsUnder: () => false,
        alive: () => signs.length === 0,
        kill: (_pid, signal) => {
          signs.push(signal);
        },
        command: (holder) => processCommand(holder, "linux", proc),
      }),
    ).resolves.toEqual(expectedPause ? { free: true, unloaded: service } : { free: false });
    expect(signs).toEqual(expectedPause ? ["SIGKILL"] : []);
    if (kind === "changed before resume")
      writeFileSync(
        service.file,
        bootUnit({ launcher: { executable: "/different/infinitary", args }, env: {} }),
      );
    await pair.resumeAgent?.(service);
    expect(calls.filter((args) => args[1] === "stop")).toEqual(
      expectedPause ? [["--user", "stop", label]] : [],
    );
    expect(calls.filter((args) => args[1] === "start")).toEqual(
      expectedPause && kind !== "changed before resume" ? [["--user", "start", label]] : [],
    );
  });

  // The managed stop restores the previous effective unit, including a disabled login link.
  it("reloads the restored unit before resuming work when policy cancels a replacement", async () => {
    const at = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in at.context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(at.context, { launcher, env: {}, app: null });
    const before = readInstalled(at.context.dataDir);
    const service = before.service;
    if (!service) throw new Error("No prior unit");
    const unit = readFileSync(service.file, "utf8");
    rmSync(wantedBy(service.file));
    const policy = new AbortController();
    const loaded: { unit: string; atLogin: boolean }[] = [];
    const manager = at.context.systemctl;
    const updating: BackgroundContext = {
      ...at.context,
      systemctl: async (args) => {
        if (args[1] === "daemon-reload")
          loaded.push({
            unit: readFileSync(service.file, "utf8"),
            atLogin: existsSync(wantedBy(service.file)),
          });
        if (args[1] === "restart") policy.abort(new Error("Managed remote access is off"));
        return manager(args);
      },
    };
    await expect(
      startInBackground(updating, {
        launcher: { ...launcher, executable: "/opt/infinitary-preview/infinitary" },
        env: {},
        app: null,
        signal: policy.signal,
      }),
    ).rejects.toThrow("Managed remote access is off");
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({ atLogin: true });
    expect(loaded[0]?.unit).toContain("/opt/infinitary-preview/infinitary");
    expect(loaded[1]).toEqual({ unit, atLogin: false });
    expect(at.calls.filter((args) => args[1] !== "show").slice(-2)).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "start", service.label],
    ]);
    expect(readInstalled(at.context.dataDir)).toEqual(before);
  });

  it.each([
    "prior loaded route",
    "foreign loaded route",
    "foreign unit installed during stop",
    "foreign route loaded during stop",
  ])("checks rollback ownership at stop and at the write: %s", async (state) => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(context, { launcher, env: {}, app: null });
    const { service } = readInstalled(context.dataDir);
    if (!service) throw new Error("No prior unit");
    const prior = readFileSync(service.file, "utf8");
    const otherFolder = join(context.homeDir, "other work");
    const foreign = serviceUnit({ dataDir: otherFolder, launcher, env: {} });
    const policy = new AbortController();
    const manager = context.systemctl;
    let pending = false;
    let redirected = state === "foreign loaded route";
    const updating: BackgroundContext = {
      ...context,
      readRoute: async () => loadedWorker(redirected ? otherFolder : context.dataDir),
      systemctl: async (args) => {
        if (args[1] === "daemon-reload") {
          if (!policy.signal.aborted) {
            pending = true;
            policy.abort(new Error("Managed remote access is off"));
            return { ok: false, output: "Operation refused" };
          }
          pending = false;
        }
        if (args[1] === "stop" && state === "foreign unit installed during stop")
          writeFileSync(service.file, foreign);
        if (args[1] === "stop" && state === "foreign route loaded during stop") redirected = true;
        const result = await manager(args);
        return pending
          ? {
              ...result,
              output: result.output.replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
            }
          : result;
      },
    };
    calls.length = 0;
    const switching = startInBackground(updating, {
      launcher: { ...launcher, executable: "/opt/infinitary-preview/infinitary" },
      env: {},
      app: null,
      signal: policy.signal,
    });
    if (state === "prior loaded route") {
      await expect(switching).rejects.toThrow("Managed remote access is off");
      expect(readFileSync(service.file, "utf8")).toBe(prior);
      expect(workerRecoveryPending(context.dataDir)).toBe(false);
    } else {
      await expect(switching).rejects.toBeInstanceOf(BackgroundRestoreError);
      expect(workerRecoveryPending(context.dataDir)).toBe(true);
      if (state === "foreign unit installed during stop")
        expect(readFileSync(service.file, "utf8")).toBe(foreign);
      else
        expect(readFileSync(service.file, "utf8")).toContain("/opt/infinitary-preview/infinitary");
    }
    expect(calls.some((args) => args[1] === "stop")).toBe(state !== "foreign loaded route");
  });

  it.each(["disk definition", "loaded route"] as const)(
    "retains staged recovery when systemd's stop changes the %s",
    async (changed) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
      await startInBackground(context, { launcher, env: {}, app: null });
      const { service } = readInstalled(context.dataDir);
      if (!service) throw new Error("No prior unit");
      const saved = readFileSync(service.file, "utf8");
      const previous = setAsidePath(context.dataDir);
      const pairs = setAside(previous, [{ path: service.file }]);
      stageWorkerRecovery(context.dataDir, { pairs, previous, remove: null });
      const otherFolder = join(context.homeDir, "other work");
      const other = serviceUnit({ dataDir: otherFolder, launcher, env: {} });
      const manager = context.systemctl;
      let redirected = false;
      await expect(
        recoverWorker({
          ...context,
          readRoute: async () => loadedWorker(redirected ? otherFolder : context.dataDir),
          systemctl: async (args) => {
            if (args[1] === "stop") {
              if (changed === "disk definition") writeFileSync(service.file, other);
              else redirected = true;
            }
            const result = await manager(args);
            return redirected
              ? {
                  ...result,
                  output: result.output.replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
                }
              : result;
          },
        }),
      ).resolves.toBe(false);
      expect(calls.filter((args) => args[1] === "stop")).toEqual([
        ["--user", "stop", service.label],
      ]);
      expect(calls.filter(([, verb]) => verb === "start")).toEqual([]);
      expect(readFileSync(service.file, "utf8")).toBe(
        changed === "disk definition" ? other : saved,
      );
      expect(readFileSync(pairs[0]?.from ?? "", "utf8")).toBe(saved);
      expect(workerRecoveryPending(context.dataDir)).toBe(true);
    },
  );

  it("keeps a restored definition pending until systemd acknowledges the prior worker start", async () => {
    const at = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in at.context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(at.context, { launcher, env: {}, app: null });
    const saved = readInstalled(at.context.dataDir);
    const policy = new AbortController();
    let resume = false;
    const manager = at.context.systemctl;
    const context: BackgroundContext = {
      ...at.context,
      systemctl: async (args) => {
        if (args[1] === "restart") policy.abort(new Error("Managed remote access is off"));
        if (args[1] === "start" && !resume) return { ok: false, output: "Start refused" };
        return manager(args);
      },
    };
    await expect(
      startInBackground(context, {
        launcher: { ...launcher, executable: "/opt/infinitary-preview/infinitary" },
        env: {},
        app: null,
        signal: policy.signal,
      }),
    ).rejects.toBeInstanceOf(BackgroundRestoreError);
    expect(workerRecoveryPending(context.dataDir)).toBe(true);
    expect(readInstalled(context.dataDir)).toEqual(saved);
    resume = true;
    await expect(recoverWorker(context)).resolves.toBe(true);
    expect(workerRecoveryPending(context.dataDir)).toBe(false);
  });

  // Managed cancellation cannot claim the prior definition is restored if the manager refused it.
  it("reports an unacknowledged restore and keeps the old unit on disk", async () => {
    const at = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in at.context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(at.context, { launcher, env: {}, app: null });
    const before = readInstalled(at.context.dataDir);
    const file = before.service?.file ?? "";
    const old = readFileSync(file, "utf8");
    const policy = new AbortController();
    const original = at.context.systemctl;
    await expect(
      startInBackground(
        {
          ...at.context,
          systemctl: async (args) => {
            if (args[1] === "daemon-reload" && policy.signal.aborted)
              return { ok: false, output: "Failed to reload the daemon" };
            if (args[1] === "restart") policy.abort();
            return original(args);
          },
        },
        {
          launcher: { ...launcher, executable: "/opt/infinitary-preview/infinitary" },
          env: {},
          app: null,
          signal: policy.signal,
        },
      ),
    ).rejects.toBeInstanceOf(BackgroundRestoreError);
    expect(readFileSync(file, "utf8")).toBe(old);
    expect(readInstalled(at.context.dataDir)).toEqual(before);
  });

  // Rejoining must not register the new executable if systemd rejects its same-label unit.
  it.each(["different launcher", "redirected work folder"])(
    "refuses to restart a unit with a %s even when its log and condition name this work folder",
    async (redirect) => {
      const { context, calls } = setup({ runtime: "systemd", user: true });
      if (!("systemctl" in context)) throw new Error("Expected systemd");
      const launcher = {
        executable: join(context.dataDir, "app", "infinitary.AppImage"),
        args: [],
      };
      await expect(
        startInBackground(context, { launcher, env: {}, app: launcher.executable }),
      ).resolves.toBe("running");
      const { service } = readInstalled(context.dataDir);
      if (!service) throw new Error("Expected the fetched worker");
      writeFileSync(
        service.file,
        serviceUnit({
          dataDir: context.dataDir,
          launcher:
            redirect === "different launcher"
              ? { executable: "/usr/bin/false", args: [] }
              : launcher,
          env:
            redirect === "redirected work folder"
              ? { INFINITARY_HELPER_DATA_DIR: join(context.homeDir, "other-work") }
              : {},
        }),
      );
      calls.length = 0;
      await expect(restartInBackground(context, service)).resolves.toBe("failed");
      expect(calls.filter((args) => args[1] === "restart")).toEqual([]);
    },
  );

  it("keeps the registered app when systemd refuses to reload the replacement unit", async () => {
    const at = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in at.context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(at.context, { launcher, env: {}, app: launcher.executable });
    const before = readInstalled(at.context.dataDir);
    const file = before.service?.file ?? "";
    const unit = readFileSync(file, "utf8");
    const original = at.context.systemctl;
    let rejected = false;
    await expect(
      startInBackground(
        {
          ...at.context,
          systemctl: async (args) => {
            if (
              args[1] === "daemon-reload" &&
              readFileSync(file, "utf8").includes("/opt/preview")
            ) {
              rejected = true;
              return { ok: false, output: "Failed to reload the daemon" };
            }
            return original(args);
          },
        },
        {
          launcher: { ...launcher, executable: "/opt/preview/infinitary" },
          env: {},
          app: "/opt/preview/infinitary",
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toBe("failed");
    expect(rejected).toBe(true);
    expect(readInstalled(at.context.dataDir)).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe(unit);
  });

  for (const expected of ["unavailable", "unknown", "at-login", "running", "failed"] as const) {
    it(`does not infer an update restart from a saved unit when startup is ${expected}`, async () => {
      const { context } = setup({
        runtime: expected === "unavailable" || expected === "unknown" ? expected : "systemd",
        user: expected === "running" || expected === "failed",
        restart: expected !== "failed",
      });
      const own = createKeyIdentity("Joined worker");
      const grant: DeviceGrant = {
        kind: "work",
        deviceId: "ubuntu-box",
        at: "127.0.0.1:47623",
        homeKey: createKeyIdentity("Home").pin,
        key: own.key,
        cert: own.cert,
      };
      const service = {
        label: "com.getinfinitary.infinitary.dev.work.service",
        file: join(
          context.homeDir,
          ".config/systemd/user/com.getinfinitary.infinitary.dev.work.service",
        ),
      };
      mkdirSync(dirname(service.file), { recursive: true });
      writeFileSync(
        service.file,
        serviceUnit({
          dataDir: context.dataDir,
          launcher: { executable: "/opt/infinitary/infinitary", args: [] },
          env: {},
        }),
      );
      writeInstalled(context.dataDir, { app: null, service });
      expect(
        await updateHere({ dataDir: context.dataDir, grant, background: { context, env: {} } }),
      ).toEqual({ restarts: expected === "running" });
      expect(await updateHere({ dataDir: context.dataDir, grant })).toEqual({ restarts: false });
    });
    it(`keeps ${expected} distinct through setup and the next status read`, async () => {
      const { context, calls } = setup({
        runtime: expected === "unavailable" || expected === "unknown" ? expected : "systemd",
        user: expected === "running" || expected === "failed",
        restart: expected !== "failed",
      });
      expect(
        await startInBackground(context, {
          launcher: { executable: "/opt/infinitary/infinitary", args: [] },
          env: {},
          app: null,
        }),
      ).toBe(expected);
      const installed = readInstalled(context.dataDir);
      expect(readAutomaticStartup(context.dataDir)).toBe(
        expected === "running" ? "available" : expected,
      );
      expect(Object.keys(installed).sort()).toEqual(["app", "service"]);
      if (expected === "unavailable" || expected === "unknown") {
        expect(installed.service).toBeNull();
        expect(
          calls.some((args) => args.includes("restart") || args.includes("daemon-reload")),
        ).toBe(false);
      } else {
        expect(installed.service).not.toBeNull();
        expect(await backgroundState(context, installed.service!)).toBe(expected);
      }
    });
    // INF-7554: a home restarts the run over SSH (docs/helper.md, "Restarted by its home").
    it(`restarts the unit through its user's systemd, answering ${expected}`, async () => {
      const { context, calls } = setup({
        runtime: expected === "unavailable" || expected === "unknown" ? expected : "systemd",
        user: expected === "running" || expected === "failed",
        restart: expected !== "failed",
      });
      const label = "com.getinfinitary.infinitary.dev.work.service";
      const service = { label, file: join(context.homeDir, ".config/systemd/user", label) };
      if (expected === "running" || expected === "failed") {
        mkdirSync(dirname(service.file), { recursive: true });
        writeFileSync(
          service.file,
          serviceUnit({
            dataDir: context.dataDir,
            launcher: { executable: "/opt/infinitary/infinitary", args: [] },
            env: {},
          }),
        );
      }
      expect(await restartInBackground(context, service)).toBe(expected);
      const restarted = calls.filter((args) => args.includes("restart"));
      expect(restarted).toEqual(
        expected === "running" || expected === "failed" ? [["--user", "restart", label]] : [],
      );
    });
  }
});
