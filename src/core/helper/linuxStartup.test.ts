import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DeviceGrant } from "@shared/devices";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createKeyIdentity } from "../devices/identity";
import {
  type BackgroundContext,
  BackgroundRestoreError,
  backgroundState,
  bootUnit,
  pauseInstalledWorker,
  readAutomaticStartup,
  readInstalled,
  recoverWorker,
  restartInBackground,
  resumeInBackground,
  serviceUnit,
  startInBackground,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import { linuxStartup, systemdRuntime } from "./linuxStartup";
import { type Systemctl, wantedBy } from "./serviceLifecycle";
import { updateHere } from "./update";

// INF-1575/INF-1617: keep joining when automatic startup is unsupported, without a next-login promise.
// Failure readings are from the plan's disposable Ubuntu 24.04 container, not localized-error matching.
const noBus = { ok: false, output: "Failed to connect to bus: No medium found" };
const noManager: Systemctl = async () => noBus;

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
        if (args[1] === "show-environment")
          return options.user ? { ok: true, output: "PATH=/usr/bin" } : noBus;
        if (args[1] === "restart" && options.restart === false)
          return { ok: false, output: "Operation refused" };
        if (args[2] === "--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths") {
          const file = join(homeDir, ".config", "systemd", "user", basename(args[3] ?? ""));
          return existsSync(file)
            ? {
                ok: true,
                output: `LoadState=loaded\nFragmentPath=${file}\nNeedDaemonReload=no\nDropInPaths=\n`,
              }
            : { ok: true, output: "LoadState=not-found\n" };
        }
        if (args[1] === "show")
          return { ok: true, output: options.restart === false ? "inactive\n" : "active\n" };
        return { ok: true, output: "" };
      },
    };
    return { context, calls };
  }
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
    await expect(pauseInstalledWorker(checking, service, policy.signal)).resolves.toBe(false);
    expect(calls.some((args) => args[1] === "stop")).toBe(false);
    expect(workerRecoveryPending(context.dataDir)).toBe(false);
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
          ? "[Service]\nMemoryMax=4G\n"
          : "[Service]\nExecStart=\nExecStart=/opt/other/infinitary work run\n",
      );
      calls.length = 0;
      const manager = context.systemctl;
      await expect(
        restartInBackground(
          {
            ...context,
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

  it("resumes the window run service after a cancelled handover", async () => {
    const { context, calls } = setup({ runtime: "systemd", user: true });
    const label = "com.getinfinitary.infinitary.dev.run";
    const service = {
      label,
      file: join(context.homeDir, ".config/systemd/user", `${label}.service`),
    };
    mkdirSync(dirname(service.file), { recursive: true });
    writeFileSync(
      service.file,
      bootUnit({ launcher: { executable: "/opt/infinitary/infinitary", args: [] }, env: {} }),
    );
    await resumeInBackground(context, service);
    expect(calls.filter((args) => args[1] === "start")).toEqual([["--user", "start", label]]);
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
  it("keeps the registered app when systemd refuses to reload the replacement unit", async () => {
    const at = setup({ runtime: "systemd", user: true });
    if (!("systemctl" in at.context)) throw new Error("Expected systemd");
    const launcher = { executable: "/opt/infinitary/infinitary", args: [] };
    await startInBackground(at.context, { launcher, env: {}, app: "/opt/infinitary" });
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
          app: "/opt/preview",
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
      writeInstalled(context.dataDir, {
        app: null,
        service: {
          label: "com.getinfinitary.infinitary.dev.work.service",
          file: join(
            context.homeDir,
            ".config/systemd/user/com.getinfinitary.infinitary.dev.work.service",
          ),
        },
      });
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
