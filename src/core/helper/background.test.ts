import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { workLabelOf } from "@shared/codeNames";
import type { DeviceGrant } from "@shared/devices";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createKeyIdentity } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { writeMoveRecord } from "../folderMove/record";
import {
  acquireMoveLock,
  MOVE_LOCK_TRUST_MS,
  moveLockPathFor,
  releaseMoveLock,
} from "../storage/moveLock";
import {
  agentProbe,
  type BackgroundContext,
  BackgroundRestoreError,
  backgroundService,
  disposeWorkerRecovery,
  keepWorkerRecovery,
  moveInBackground,
  pauseInstalledWorker,
  pauseNewerWork,
  readInstalled,
  recoverWorker,
  retireStrays,
  rewriteInBackground,
  serviceLabel,
  servicePlist,
  stageWorkerRecovery,
  startInBackground,
  stopInBackground,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import { lockFolder } from "./lock";
import { setAside, setAsidePath } from "./updateTrial";
import { RUN_STOP_FILE, workTaskXml } from "./windowsTask";
import { workerRecoveryPath } from "./workerMaintenance";

const failedDisposal = vi.hoisted(() => ({ journal: "" }));
const refusedPublication = vi.hoisted(() => ({
  beforeWrite: undefined as ((from: string, to: string) => void) | undefined,
}));
vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      refusedPublication.beforeWrite?.(String(args[0]), String(args[1]));
      fs.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]) === failedDisposal.journal) throw new Error("Could not unlink journal");
      fs.rmSync(...args);
    },
  };
});

/**
 * Running in the background (docs/helper.md, "In the background"): the
 * agent in the joining user's own LaunchAgents, started at once when its
 * session can take it, and taken away with its file first. launchctl is a
 * stand-in that writes down what it was asked: no test ever loads an agent.
 */

/** The refusal a session that is there can answer, which no login mends. */
const REFUSED = "Bootstrap failed: 122: Path had bad ownership/permissions";

/**
 * `bootstrap: false` refuses the agent; `session: false` is a user with no
 * login session, whose domain launchd does not know.
 */
function context(answers: { bootstrap?: boolean; session?: boolean } = {}) {
  const asked: string[][] = [];
  const homeDir = scratchDir("infinitary-background-home-");
  const ctx: BackgroundContext = {
    flavor: "dev",
    dataDir: join(scratchDir("infinitary-background-"), "work"),
    homeDir,
    uid: 502,
    launchctl: async (args) => {
      asked.push([...args]);
      if (args[0] === "bootstrap" && answers.bootstrap === false)
        return { ok: false, output: REFUSED };
      if (args[0] === "print" && answers.session === false)
        return { ok: false, output: `Could not find domain for user ${args[1]}` };
      return { ok: true, output: "" };
    },
  };
  return { ctx, asked };
}

const LAUNCHER = {
  executable: "/Applications/Infinitary.app/Contents/MacOS/Infinitary",
  args: [],
};

describe("running in the background", () => {
  it("sets up the user's own agent that runs the app's work mode while the user is joined", async () => {
    const { ctx, asked } = context();
    expect(await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null })).toBe(
      "running",
    );
    const label = serviceLabel("dev");
    const file = join(ctx.homeDir, "Library", "LaunchAgents", `${label}.plist`);
    // The load reads the job once: a stand-in's answer names no runs, so it is taken as started.
    expect(asked).toEqual([
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", file],
      ["print", `gui/502/${label}`],
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const plist = readFileSync(file, "utf8");
    expect(plist).toContain(`<string>${label}</string>`);
    expect(plist).toContain(
      "<string>/Applications/Infinitary.app/Contents/MacOS/Infinitary</string>\n\t\t<string>work</string>\n\t\t<string>run</string>\n\t\t<string>--background</string>",
    );
    // Kept alive only while its grant is there: a removal is its last stop.
    expect(plist).toContain(`<key>${join(ctx.dataDir, "home.json")}</key>`);
    expect(plist).toContain("<key>RunAtLoad</key>\n\t<true/>");
    expect(plist).not.toContain("EnvironmentVariables");
    expect(readInstalled(ctx.dataDir)).toEqual({ service: { label, file }, app: null });
  });

  // INF-247 and the captain on INF-255 ("Keep low priority for another user
  // on your own Mac"): a separate Mac's run starts as an app, never as a
  // throttled daemon, while another user's on the home's own Mac keeps the
  // low priority it always had. The captain's pick on INF-460 ("Carry the
  // separate-Mac fact from your Mac on the work grant as a typed field"):
  // what the home said decides, kept on the grant.
  it("starts a separate Mac's run as an app, and another user's on the home's own Mac as before", async () => {
    const agentFor = async (grant: Pick<DeviceGrant, "kind" | "at" | "via" | "onHomeMac">) => {
      const { ctx } = context();
      const own = createKeyIdentity("Firstmate device");
      new JoinedHome(ctx.dataDir, () => {}).join(
        {
          ...grant,
          homeKey: createKeyIdentity("The home").pin,
          deviceId: "mini",
          key: own.key,
          cert: own.cert,
        },
        1_000,
      );
      await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
      const label = serviceLabel("dev");
      return readFileSync(join(ctx.homeDir, "Library", "LaunchAgents", `${label}.plist`), "utf8");
    };
    // A separate Mac, joined by the command for another Mac at the home's address.
    expect(await agentFor({ kind: "mac", at: "192.0.2.20:47623" })).toContain(
      "<key>ProcessType</key>\n\t<string>Interactive</string>",
    );
    // Another user on the home's own Mac, joined by the command for one.
    expect(await agentFor({ kind: "work", at: "127.0.0.1:47623" })).not.toContain("ProcessType");
    // A Mac added by its address, which the home's own look found on another
    // Mac (review INF-255 S2).
    expect(await agentFor({ kind: "mac", at: "127.0.0.1:47623", via: "ssh" })).toContain(
      "<key>ProcessType</key>\n\t<string>Interactive</string>",
    );
    // The Mac mini: `work` through the home's SSH connection, whose grant
    // names only that connection's far end, as the home said it is
    // elsewhere; and another user here added at this Mac's own address.
    expect(
      await agentFor({ kind: "work", at: "127.0.0.1:47623", via: "ssh", onHomeMac: false }),
    ).toContain("<key>ProcessType</key>\n\t<string>Interactive</string>");
    expect(
      await agentFor({ kind: "work", at: "127.0.0.1:47623", via: "ssh", onHomeMac: true }),
    ).not.toContain("ProcessType");
  });

  it("starts at the next login when the user has no login session to give it to", async () => {
    const { ctx, asked } = context({ bootstrap: false, session: false });
    expect(await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null })).toBe(
      "at-login",
    );
    expect(asked.at(-1)).toEqual(["print", "gui/502"]);
    expect(readInstalled(ctx.dataDir).service).not.toBeNull();
  });

  it("fails when the user's session is there and refused it, which no login mends", async () => {
    const { ctx, asked } = context({ bootstrap: false });
    expect(await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null })).toBe("failed");
    expect(asked.at(-1)).toEqual(["print", "gui/502"]);
  });

  // INF-7402's fix sketch, the captain's Start the fix now: the work job loads as the run's agent
  // does, so a job launchd took and never started, asked directly too, is one it cannot start.
  it("fails when launchd took the agent and never started it, even when asked directly", async () => {
    const { ctx, asked } = context();
    const label = serviceLabel("dev");
    const held = Object.assign(
      async (args: readonly string[]) => {
        asked.push([...args]);
        if (args[0] === "print" && args[1] === `gui/502/${label}`)
          return {
            ok: true,
            output: `gui/502/${label} = {\n\tstate = not running\n\truns = 0\n\tlast exit code = (never exited)\n}`,
            code: 0,
          };
        return { ok: true, output: "", code: 0 };
      },
      { startWaitMs: 0 },
    );
    expect(
      await startInBackground(
        { ...ctx, launchctl: held },
        { launcher: LAUNCHER, env: {}, app: null },
      ),
    ).toBe("failed");
    expect(asked).toContainEqual(["kickstart", `gui/502/${label}`]);
  });

  it("throws when its agent cannot be written, which the join and the update say as failed", async () => {
    const { ctx, asked } = context();
    writeFileSync(join(ctx.homeDir, "Library"), "not a folder");
    await expect(
      startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null }),
    ).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  it("carries a development run's stand-ins, and the copy a command fetched", async () => {
    const { ctx } = context();
    const app = join(ctx.dataDir, "app", "Infinitary.app");
    await startInBackground(ctx, {
      launcher: { executable: "/x/Electron", args: ["/x/checkout & co"] },
      env: { INFINITARY_HELPER_DATA_DIR: ctx.dataDir },
      app,
    });
    const { service } = readInstalled(ctx.dataDir);
    const plist = readFileSync(service?.file ?? "", "utf8");
    expect(plist).toContain("<string>/x/checkout &amp; co</string>");
    expect(plist).toContain(
      `<key>INFINITARY_HELPER_DATA_DIR</key>\n\t\t<string>${ctx.dataDir}</string>`,
    );
    expect(readInstalled(ctx.dataDir).app).toBe(app);
  });

  it("takes the agent away, its file first", async () => {
    const { ctx, asked } = context();
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    const { service } = readInstalled(ctx.dataDir);
    if (!service) throw new Error("no agent");
    asked.length = 0;
    await stopInBackground(ctx, service);
    expect(existsSync(service.file)).toBe(false);
    expect(asked).toEqual([["bootout", `gui/502/${service.label}`]]);
  });

  // Work a newer Infinitary saved (INF-5468's plan, piece 2): its run pauses
  // the agent, so launchd does not start this version on it again and again.
  it("pauses the agent on work a newer Infinitary saved, keeping its file, unless a live run holds the folder or an update's trial is open", async () => {
    const { ctx, asked } = context();
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    const { service } = readInstalled(ctx.dataDir);
    if (!service) throw new Error("no agent");
    asked.length = 0;
    await pauseNewerWork(ctx);
    expect(asked).toEqual([["bootout", `gui/502/${service.label}`]]);
    expect(existsSync(service.file)).toBe(true);

    // A live run holds the folder, the newer copy's own: it is left running.
    asked.length = 0;
    const release = lockFolder(ctx.dataDir, { pid: process.ppid });
    try {
      await pauseNewerWork(ctx);
    } finally {
      release();
    }
    expect(asked).toEqual([]);

    // A trial still open is its watcher's: it goes back to the copy before.
    asked.length = 0;
    mkdirSync(join(ctx.dataDir, "app"), { recursive: true });
    writeFileSync(join(ctx.dataDir, "app", "trial.json"), "{}\n");
    await pauseNewerWork(ctx);
    expect(asked).toEqual([]);
  });

  it("names one agent per flavor", () => {
    expect(serviceLabel("release")).toBe("com.getinfinitary.infinitary.work");
    expect(serviceLabel("dev")).toBe("com.getinfinitary.infinitary.dev.work");
    expect(
      servicePlist({ label: "x", launcher: LAUNCHER, dataDir: "/d", env: {} }).startsWith(
        '<?xml version="1.0" encoding="UTF-8"?>',
      ),
    ).toBe(true);
  });
});

/**
 * The Infinitary rename (FI3-1780 step 2): an agent kept under the other
 * app's label moves to this app's own in one step. The new one is set up and
 * started before the old one goes, and one the service manager refuses
 * leaves the old one as it was.
 */
// INF-4260's plan, piece 10, and the captain's pick on it ("While you are
// signed in to Windows, as on a Mac. It needs no administrator."): a Windows
// PC's work runs as this account's own Task Scheduler task, started again
// after a crash or an update's exit, and Remove deletes it. schtasks is a
// stand-in that writes down what it was asked: no test registers a task.
describe("running in the background on Windows", () => {
  const PC_LAUNCHER = {
    executable: "C:\\Users\\Ada Lovelace\\AppData\\Local\\Programs\\Infinitary\\Infinitary.exe",
    args: [],
  };

  function windowsContext() {
    const asked: string[][] = [];
    const registrations = new Map<string, string>();
    const ctx: BackgroundContext = {
      flavor: "dev",
      dataDir: join(scratchDir("infinitary-background-"), "work"),
      homeDir: scratchDir("infinitary-background-home-"),
      uid: -1,
      account: "DESKTOP-7Q2\\ada",
      schtasks: Object.assign(
        async (args: readonly string[]) => {
          asked.push([...args]);
          const [verb, , label = "", , file] = args;
          if (verb === "/Query") {
            const output = registrations.get(label);
            return output ? { ok: true, output } : { ok: false, output: "Task not found" };
          }
          if (verb === "/Create" && file) {
            if (registrations.has(label) && !args.includes("/F"))
              return { ok: false, output: "Task already exists" };
            registrations.set(label, readFileSync(file).toString("utf16le"));
          }
          if (verb === "/Delete") registrations.delete(label);
          return { ok: true, output: "SUCCESS" };
        },
        {
          lookup: async (label: string) =>
            registrations.has(label) ? ("there" as const) : ("gone" as const),
        },
      ),
    };
    return { ctx, asked, registrations };
  }

  it("does not pause or queue a stop for an already disabled Windows task", async () => {
    const { ctx, asked } = windowsContext();
    if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
    const service = backgroundService(ctx, serviceLabel(ctx.flavor));
    rewriteInBackground(ctx, service, { launcher: PC_LAUNCHER, app: null, env: {} });
    const registered = readFileSync(service.file)
      .toString("utf16le")
      .replace(/(<Settings>[\s\S]*?<Enabled>)true/, "$1false");
    const schtasks = async (args: readonly string[]) => {
      asked.push([...args]);
      return { ok: true, output: registered };
    };
    await expect(pauseInstalledWorker({ ...ctx, schtasks }, service)).resolves.toBe("unchanged");
    expect(asked).toEqual([["/Query", "/TN", service.label, "/XML"]]);
    expect(existsSync(join(ctx.dataDir, RUN_STOP_FILE))).toBe(false);
    expect(workerRecoveryPending(ctx.dataDir)).toBe(false);
    expect(readInstalled(ctx.dataDir).service).toEqual(service);
  });

  it("restores a refused registration when Windows confirms the replacement task never existed", async () => {
    const { ctx } = windowsContext();
    if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
    const service = backgroundService(ctx, serviceLabel(ctx.flavor, "fm"));
    writeInstalled(ctx.dataDir, { service, app: "previous app" });
    const replacement = serviceLabel(ctx.flavor);
    const actions: string[][] = [];
    const lookups: string[] = [];
    const schtasks = Object.assign(
      async (args: readonly string[]) => {
        actions.push([...args]);
        if (args[0] === "/Create") return { ok: false, output: "ERROR: Access is denied." };
        if (args[0] === "/Query" && (args[2] === replacement || args[2] === service.label))
          return { ok: false, output: "ERROR: The system cannot find the file specified." };
        throw new Error(`Unexpected Task Scheduler command: ${args.join(" ")}`);
      },
      {
        lookup: async (label: string) => {
          lookups.push(label);
          return label === replacement || label === service.label
            ? ("gone" as const)
            : ("unknown" as const);
        },
      },
    );
    await expect(
      startInBackground(
        { ...ctx, schtasks },
        {
          launcher: PC_LAUNCHER,
          env: {},
          app: "new app",
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toBe("failed");
    expect(actions[0]).toEqual(["/Query", "/TN", replacement, "/XML"]);
    expect(actions).toContainEqual([
      "/Create",
      "/TN",
      replacement,
      "/XML",
      join(ctx.dataDir, `${replacement}.xml`),
    ]);
    expect(actions).toContainEqual(["/Query", "/TN", replacement, "/XML"]);
    expect(new Set(lookups)).toEqual(new Set([replacement, service.label]));
    expect(readInstalled(ctx.dataDir)).toEqual({ service, app: "previous app" });
    expect(existsSync(join(ctx.dataDir, `${replacement}.xml`))).toBe(false);
  });

  // docs/helper.md: a same-label task is not this worker's unless the registration proves it.
  it("leaves an unrelated registered Windows task untouched before writing a first definition", async () => {
    const { ctx, asked, registrations } = windowsContext();
    if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
    const service = backgroundService(ctx, serviceLabel(ctx.flavor));
    const other = workTaskXml({
      account: ctx.account,
      launcher: { ...PC_LAUNCHER, executable: "C:\\Program Files\\Other\\Other.exe" },
    });
    registrations.set(service.label, other);
    await expect(
      startInBackground(ctx, { launcher: PC_LAUNCHER, env: {}, app: null }),
    ).resolves.toBe("failed");
    expect(asked).toEqual([["/Query", "/TN", service.label, "/XML"]]);
    expect(existsSync(service.file)).toBe(false);
    expect(registrations.get(service.label)).toBe(other);
  });

  // docs/helper.md: once a worker stages XML, ownership comes from the captured definitions.
  it("refuses a foreign registration even if the staged Windows file is rewritten to match it", async () => {
    const { ctx } = windowsContext();
    if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
    const { account } = ctx;
    const service = backgroundService(ctx, serviceLabel(ctx.flavor));
    const other = workTaskXml({
      account,
      launcher: { ...PC_LAUNCHER, executable: "C:\\Program Files\\Other\\Other.exe" },
    });
    let first = true;
    const effects: string[] = [];
    const schtasks = Object.assign(
      async (args: readonly string[]) => {
        if (args[0] !== "/Query") {
          effects.push(args.join(" "));
          return { ok: false, output: "Unexpected change" };
        }
        if (first) {
          first = false;
          return { ok: false, output: "Task not found" };
        }
        expect(existsSync(service.file)).toBe(true);
        writeFileSync(service.file, Buffer.from(other, "utf16le"));
        return { ok: true, output: other };
      },
      { lookup: async () => "gone" as const },
    );
    await expect(
      startInBackground({ ...ctx, schtasks }, { launcher: PC_LAUNCHER, env: {}, app: null }),
    ).rejects.toBeInstanceOf(BackgroundRestoreError);
    expect(effects).toEqual([]);
    expect(readFileSync(service.file).toString("utf16le")).toBe(other);
    expect(readInstalled(ctx.dataDir)).toEqual({ service: null, app: null });
  });

  // docs/helper.md: saved XML is not evidence that the registration exists.
  it.each(["replacement cannot run", "new occupant"] as const)(
    "preserves an observed vacant task slot: %s",
    async (race) => {
      const { ctx, asked, registrations } = windowsContext();
      if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
      const service = backgroundService(ctx, serviceLabel(ctx.flavor));
      const previous = { executable: "C:\\Programs\\Infinitary-old\\Infinitary.exe", args: [] };
      const other = workTaskXml({
        account: ctx.account,
        launcher: { executable: "C:\\Programs\\Other\\Other.exe", args: [] },
      });
      rewriteInBackground(ctx, service, { launcher: previous, app: null, env: {} });
      const saved = readFileSync(service.file);
      const scheduler = ctx.schtasks;
      const schtasks = Object.assign(
        async (args: readonly string[]) => {
          if (args[0] === "/Create" && race === "new occupant" && !registrations.has(service.label))
            registrations.set(service.label, other);
          if (args[0] === "/Run") {
            asked.push([...args]);
            return { ok: false, output: "Task could not start" };
          }
          return scheduler(args);
        },
        { lookup: scheduler.lookup },
      );
      const start = startInBackground(
        { ...ctx, schtasks },
        { launcher: PC_LAUNCHER, env: {}, app: null },
      );
      if (race === "new occupant") {
        await expect(start).rejects.toBeInstanceOf(BackgroundRestoreError);
        expect(registrations.get(service.label)).toBe(other);
        expect(
          asked.some(([verb]) => verb === "/Run" || verb === "/Change" || verb === "/Delete"),
        ).toBe(false);
      } else {
        await expect(start).resolves.toBe("failed");
        expect(registrations.has(service.label)).toBe(false);
        expect(readFileSync(service.file)).toEqual(saved);
        expect(readInstalled(ctx.dataDir)).toEqual({ service, app: null });
      }
      expect(asked.filter(([verb]) => verb === "/Create")).toEqual([
        ["/Create", "/TN", service.label, "/XML", service.file],
      ]);
    },
  );

  // docs/helper.md: a renamed installation is published only after verified retirement.
  it.each(["retirement not confirmed", "publication failed", "foreign predecessor"] as const)(
    "restores the previous Windows installation when %s",
    async (failure) => {
      const { ctx, asked, registrations } = windowsContext();
      if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
      const before = backgroundService(ctx, serviceLabel(ctx.flavor, "fm"));
      const replacement = backgroundService(ctx, serviceLabel(ctx.flavor, "inf"));
      const original = { executable: "C:\\Programs\\Old\\Infinitary.exe", args: [] };
      rewriteInBackground(ctx, before, { launcher: original, app: null, env: {} });
      const bytes = readFileSync(before.file);
      const disabled = bytes
        .toString("utf16le")
        .replace(/(<Settings>[\s\S]*?<Enabled>)true/, "$1false");
      registrations.set(before.label, disabled);
      const scheduler = ctx.schtasks;
      const foreign = workTaskXml({
        account: ctx.account,
        launcher: { executable: "C:\\Programs\\Other\\Other.exe", args: [] },
      });
      const schtasks = Object.assign(
        async (args: readonly string[]) => {
          if (
            args[0] === "/Run" &&
            args[2] === replacement.label &&
            failure === "foreign predecessor"
          )
            registrations.set(before.label, foreign);
          if (
            args[0] === "/Delete" &&
            args[2] === before.label &&
            failure === "retirement not confirmed"
          ) {
            asked.push([...args]);
            return { ok: true, output: "SUCCESS" };
          }
          return scheduler(args);
        },
        { lookup: scheduler.lookup },
      );
      let triedAfterRetirement = false;
      if (failure === "publication failed")
        refusedPublication.beforeWrite = (from, to) => {
          if (to !== join(ctx.dataDir, "installed.json")) return;
          const attempted = JSON.parse(readFileSync(from, "utf8"));
          if (attempted.service?.label !== replacement.label) return;
          triedAfterRetirement = !registrations.has(before.label) && !existsSync(before.file);
          throw new Error("The installation record could not be written");
        };
      const background = { ...ctx, schtasks, spelling: "inf" as const };
      try {
        await expect(
          startInBackground(background, {
            launcher: PC_LAUNCHER,
            env: {},
            app: PC_LAUNCHER.executable,
          }),
        ).rejects.toThrow();
      } finally {
        refusedPublication.beforeWrite = undefined;
      }
      if (failure === "foreign predecessor") {
        expect(registrations.get(before.label)).toBe(foreign);
        expect(
          asked.filter(
            ([verb, , label]) =>
              (verb === "/Delete" || verb === "/Change") && label === before.label,
          ),
        ).toEqual([]);
        expect(workerRecoveryPending(ctx.dataDir)).toBe(true);
        await expect(recoverWorker(background)).resolves.toBe(false);
        registrations.delete(before.label);
        await expect(recoverWorker(background)).resolves.toBe(true);
      } else expect(asked).toContainEqual(["/Delete", "/TN", before.label, "/F"]);
      expect(triedAfterRetirement).toBe(failure === "publication failed");
      expect(registrations.get(before.label)).toBe(disabled);
      expect(readFileSync(before.file)).toEqual(bytes);
      expect(readInstalled(ctx.dataDir)).toEqual({ service: before, app: null });
      expect(registrations.has(replacement.label)).toBe(false);
      expect(existsSync(replacement.file)).toBe(false);
      expect(workerRecoveryPending(ctx.dataDir)).toBe(false);
      expect(asked.filter(([verb, , label]) => verb === "/Run" && label === before.label)).toEqual(
        [],
      );
    },
  );

  // docs/helper.md: replay checks the captured registrations, independently of mutable XML on disk.
  it.each(["dispose", "resume owned", "refuse foreign resume"] as const)(
    "uses the captured Windows definition to %s",
    async (effect) => {
      const { ctx, asked, registrations } = windowsContext();
      if (!("schtasks" in ctx)) throw new Error("Expected Task Scheduler");
      const service = backgroundService(ctx, serviceLabel(ctx.flavor));
      const prior = workTaskXml({ account: ctx.account, launcher: PC_LAUNCHER });
      const staged = workTaskXml({
        account: ctx.account,
        launcher: { executable: "C:\\Infinitary-next\\Infinitary.exe", args: [] },
      });
      const foreign = workTaskXml({
        account: ctx.account,
        launcher: { executable: "C:\\Other\\Other.exe", args: [] },
      });
      const xmlBytes = (xml: string) => Buffer.from(`\uFEFF${xml}`, "utf16le");
      writeInstalled(ctx.dataDir, { service, app: null });
      writeFileSync(service.file, xmlBytes(foreign));
      registrations.set(service.label, staged);
      keepWorkerRecovery(ctx.dataDir, {
        definition: {
          service,
          before: service,
          priorFile: xmlBytes(prior).toString("base64"),
          priorLogin: false,
          stagedUnit: staged,
        },
        previous: null,
        pairs: [],
        remove: null,
        resumePrior: true,
      });
      const scheduler = ctx.schtasks;
      const schtasks = Object.assign(
        async (args: readonly string[]) => {
          if (args.includes("/ENABLE")) {
            writeFileSync(service.file, xmlBytes(foreign));
            if (effect === "refuse foreign resume") registrations.set(service.label, foreign);
          }
          return scheduler(args);
        },
        { lookup: scheduler.lookup },
      );
      if (effect === "dispose") {
        await expect(disposeWorkerRecovery({ ...ctx, schtasks })).resolves.toBe(true);
        expect(registrations.has(service.label)).toBe(false);
        expect(existsSync(service.file)).toBe(false);
      } else {
        await expect(recoverWorker({ ...ctx, schtasks })).resolves.toBe(effect === "resume owned");
        expect(asked.some(([verb]) => verb === "/Run")).toBe(effect === "resume owned");
      }
      expect(workerRecoveryPending(ctx.dataDir)).toBe(effect === "refuse foreign resume");
    },
  );

  it("registers this account's own task that runs the work mode while it is signed in, and starts it now", async () => {
    const { ctx, asked } = windowsContext();
    expect(await startInBackground(ctx, { launcher: PC_LAUNCHER, env: {}, app: null })).toBe(
      "running",
    );
    const label = serviceLabel("dev");
    const file = join(ctx.dataDir, `${label}.xml`);
    expect(asked).toEqual([
      ["/Query", "/TN", label, "/XML"],
      ["/Query", "/TN", label, "/XML"],
      ["/Create", "/TN", label, "/XML", file],
      ["/Query", "/TN", label, "/XML"],
      ["/Run", "/TN", label],
    ]);
    const xml = readFileSync(file).subarray(2).toString("utf16le");
    expect(xml).toContain(`<Command>${PC_LAUNCHER.executable}</Command>`);
    expect(xml).toContain("<Arguments>work run --background</Arguments>");
    // Only this account, only in its signed-in session, with no administrator.
    expect(xml).toContain("<UserId>DESKTOP-7Q2\\ada</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    // Started again within a minute after it ends, and never twice at once.
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<StopAtDurationEnd>false</StopAtDurationEnd>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(readInstalled(ctx.dataDir)).toEqual({ service: { label, file }, app: null });
  });

  it("deletes the task on removal, its file first, and asks the run to stop itself", async () => {
    const { ctx, asked } = windowsContext();
    await startInBackground(ctx, { launcher: PC_LAUNCHER, env: {}, app: null });
    const { service } = readInstalled(ctx.dataDir);
    if (!service) throw new Error("no task");
    asked.length = 0;
    await stopInBackground(ctx, service);
    expect(existsSync(service.file)).toBe(false);
    expect(asked).toEqual([["/Delete", "/TN", service.label, "/F"]]);
    expect(existsSync(join(ctx.dataDir, RUN_STOP_FILE))).toBe(true);
  });
});

describe("moving the background between the app's two names", () => {
  const FIRSTMATE = workLabelOf("fm", "dev");
  const agentFile = (ctx: BackgroundContext, label: string) =>
    join(ctx.homeDir, "Library", "LaunchAgents", `${label}.plist`);

  /** An agent Firstmate 3000 set up for this folder, as its record and its file. */
  const keptByFirstmate = (ctx: BackgroundContext) => {
    const file = agentFile(ctx, FIRSTMATE);
    mkdirSync(join(ctx.homeDir, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(
      file,
      servicePlist({ label: FIRSTMATE, launcher: LAUNCHER, dataDir: ctx.dataDir, env: {} }),
    );
    writeInstalled(ctx.dataDir, { service: { label: FIRSTMATE, file }, app: null });
    return { label: FIRSTMATE, file };
  };

  it("does not record an executable after a first managed registration is refused", async () => {
    const { ctx } = context({ bootstrap: false });
    const app = "/Applications/Infinitary.app";
    await expect(
      startInBackground(ctx, {
        launcher: LAUNCHER,
        env: {},
        app,
        signal: new AbortController().signal,
      }),
    ).resolves.toBe("failed");
    expect(readInstalled(ctx.dataDir)).toEqual({ service: null, app: null });
    expect(existsSync(agentFile(ctx, serviceLabel("dev")))).toBe(false);
  });

  // docs/helper.md: transactional replacement keeps the prior startup obligation.
  it.each(["between runs", "absent", "unreadable"] as const)(
    "preserves the prior startup state when launchd reports %s",
    async (status) => {
      const { ctx } = context();
      if (!("launchctl" in ctx)) throw new Error("Expected launchd");
      await expect(
        startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null }),
      ).resolves.toBe("running");
      const { service } = readInstalled(ctx.dataDir);
      if (!service) throw new Error("Expected prior service");
      const prior = readFileSync(service.file, "utf8");
      const job = `gui/${ctx.uid}/${service.label}`;
      const bootstraps: string[] = [];
      let stops = 0;
      await expect(
        startInBackground(
          {
            ...ctx,
            launchctl: async (args) => {
              if (args[0] === "print" && args[1] === job) {
                if (status === "between runs")
                  return { ok: true, output: `${job} = {\n\tstate = waiting\n\truns = 2\n}` };
                return {
                  ok: false,
                  code: status === "absent" ? 113 : 1,
                  output: "Could not read service",
                };
              }
              if (args[0] === "bootout") stops++;
              if (args[0] === "bootstrap") {
                bootstraps.push(readFileSync(service.file, "utf8"));
                if (bootstraps.length === 1) return { ok: false, output: REFUSED };
              }
              return ctx.launchctl(args);
            },
          },
          {
            launcher: LAUNCHER,
            env: { INFINITARY_HELPER_DATA_DIR: ctx.dataDir },
            app: null,
            signal: new AbortController().signal,
          },
        ),
      ).resolves.toBe("failed");
      expect(readFileSync(service.file, "utf8")).toBe(prior);
      if (status === "unreadable") expect(stops).toBe(0);
      expect(bootstraps.map((definition) => definition === prior)).toEqual(
        status === "between runs" ? [false, true] : status === "absent" ? [false] : [],
      );
    },
  );

  it("confirms a stop after a record-write failure and preserves the backup for recovery on retry", async () => {
    const { ctx } = context();
    if (!("launchctl" in ctx)) throw new Error("Expected launchd");
    const record = join(ctx.dataDir, "installed.json");
    const app = join(ctx.dataDir, "app", "Infinitary.app");
    const previous = join(ctx.dataDir, "app", "before-update");
    mkdirSync(previous, { recursive: true });
    const backup = join(previous, "1-Infinitary.app");
    writeFileSync(backup, "previous worker");
    writeFileSync(app, "replacement worker");
    let loaded = false;
    let stopAllowed = false;
    const launchctl = ctx.launchctl;
    const managed = {
      ...ctx,
      launchctl: async (args: readonly string[]) => {
        if (args[0] === "bootstrap") {
          loaded = true;
          mkdirSync(record);
        }
        if (args[0] === "bootout" && loaded && !stopAllowed)
          return { ok: false, output: "Service remains loaded" };
        return launchctl(args);
      },
    };
    try {
      await startInBackground(managed, {
        launcher: LAUNCHER,
        env: {},
        app,
        signal: new AbortController().signal,
        recoveryFiles: { previous, pairs: [{ from: backup, to: app }], remove: null },
      });
      throw new Error("Expected the post-start record write to fail");
    } catch (error) {
      if (!(error instanceof BackgroundRestoreError)) throw error;
      expect(error.stopped).toBe(false);
    }
    await expect(recoverWorker(managed)).resolves.toBe(false);
    expect(readFileSync(backup, "utf8")).toBe("previous worker");
    expect(readFileSync(app, "utf8")).toBe("replacement worker");
    stopAllowed = true;
    rmSync(record, { recursive: true });
    await expect(recoverWorker(managed)).resolves.toBe(true);
    expect(readFileSync(app, "utf8")).toBe("previous worker");
    expect(workerRecoveryPending(ctx.dataDir)).toBe(false);
  });

  it("finishes an interrupted disposal after its validated worker backup is gone", async () => {
    const { ctx, asked } = context();
    const previous = setAsidePath(ctx.dataDir);
    writeInstalled(ctx.dataDir, { service: null, app: null });
    const pairs = setAside(previous, [{ path: join(ctx.dataDir, "installed.json") }]);
    stageWorkerRecovery(ctx.dataDir, { previous, pairs, remove: null });
    failedDisposal.journal = workerRecoveryPath(ctx.dataDir);
    try {
      await expect(disposeWorkerRecovery(ctx, false, true)).resolves.toBe(false);
      expect(existsSync(previous)).toBe(false);
      expect(workerRecoveryPending(ctx.dataDir)).toBe(true);
      await expect(recoverWorker(ctx)).resolves.toBe(false);
    } finally {
      failedDisposal.journal = "";
    }
    await expect(disposeWorkerRecovery(ctx, false, true)).resolves.toBe(true);
    expect(workerRecoveryPending(ctx.dataDir)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("rejects a prior install record that identifies retained work as its executable", async () => {
    const { ctx, asked } = context();
    const retained = join(ctx.dataDir, "worktrees", "project");
    mkdirSync(retained, { recursive: true });
    const note = join(retained, "draft.md");
    writeFileSync(note, "unpublished work\n");
    const service = { label: serviceLabel("dev"), file: agentFile(ctx, serviceLabel("dev")) };
    keepWorkerRecovery(ctx.dataDir, {
      definition: { service, before: null, priorFile: null, priorLogin: false },
      priorInstall: { service: null, app: retained },
      previous: null,
      pairs: [],
      remove: null,
    });
    await expect(recoverWorker(ctx)).resolves.toBe(false);
    await expect(disposeWorkerRecovery(ctx)).resolves.toBe(false);
    expect(readInstalled(ctx.dataDir)).toEqual({ app: null, service: null });
    expect(readFileSync(note, "utf8")).toBe("unpublished work\n");
    expect(asked).toEqual([]);
  });

  it("does not remove retained work named by a stale worker recovery record", async () => {
    const { ctx, asked } = context();
    const retained = join(ctx.dataDir, "worktrees", "project");
    mkdirSync(retained, { recursive: true });
    const note = join(retained, "draft.md");
    writeFileSync(note, "unpublished work\n");
    const service = { label: serviceLabel("dev"), file: agentFile(ctx, serviceLabel("dev")) };
    keepWorkerRecovery(ctx.dataDir, {
      definition: { service, before: null, priorFile: null, priorLogin: false },
      previous: retained,
      pairs: [],
      remove: retained,
    });
    await expect(recoverWorker(ctx)).resolves.toBe(false);
    await expect(disposeWorkerRecovery(ctx)).resolves.toBe(false);
    expect(readFileSync(note, "utf8")).toBe("unpublished work\n");
    expect(workerRecoveryPending(ctx.dataDir)).toBe(true);
    expect(asked).toEqual([]);
  });

  it("starts this app's own agent first, then takes the other one away", async () => {
    const { ctx, asked } = context();
    const old = keptByFirstmate(ctx);
    expect(await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null })).toBe(
      "running",
    );
    const label = serviceLabel("dev");
    const file = agentFile(ctx, label);
    expect(asked).toEqual([
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", file],
      ["print", `gui/502/${label}`],
      ["bootout", `gui/502/${old.label}`],
    ]);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(old.file)).toBe(false);
    expect(readInstalled(ctx.dataDir).service).toEqual({ label, file });
  });

  it("reports the committed replacement even if retiring the predecessor throws", async () => {
    const { ctx } = context();
    if (!("launchctl" in ctx)) throw new Error("Expected launchd");
    const old = keptByFirstmate(ctx);
    const launchctl = ctx.launchctl;
    const app = "/Applications/Infinitary.app";
    await expect(
      startInBackground(
        {
          ...ctx,
          launchctl: async (args) => {
            if (args[0] === "bootout" && args[1]?.endsWith(`/${old.label}`))
              throw new Error("The service manager stopped answering");
            return launchctl(args);
          },
        },
        { launcher: LAUNCHER, env: {}, app },
      ),
    ).resolves.toBe("running");
    expect(readInstalled(ctx.dataDir)).toMatchObject({
      app,
      service: { label: serviceLabel("dev") },
    });
  });

  it("leaves the old agent as it was when the service manager refuses the new one", async () => {
    const { ctx, asked } = context({ bootstrap: false });
    const old = keptByFirstmate(ctx);
    const moved = await moveInBackground(ctx, {
      label: serviceLabel("dev"),
      launcher: LAUNCHER,
      env: {},
      app: null,
    });
    expect(moved.state).toBe("failed");
    await moved.retire();
    expect(existsSync(agentFile(ctx, serviceLabel("dev")))).toBe(false);
    expect(existsSync(old.file)).toBe(true);
    expect(readInstalled(ctx.dataDir).service).toEqual(old);
    // The old one is started again, and never taken away.
    expect(asked.at(-1)).toEqual(["bootstrap", "gui/502", old.file]);
    expect(asked).not.toContainEqual(["bootout", `gui/502/${old.label}`]);
  });

  it("takes away what a move left: another label's agent for this folder, and another kept copy", async () => {
    const { ctx, asked } = context();
    const app = join(ctx.dataDir, "app", "Infinitary Dev.app");
    const left = join(ctx.dataDir, "app", "Firstmate 3000 Dev.app");
    mkdirSync(app, { recursive: true });
    mkdirSync(left, { recursive: true });
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app });
    // An agent of the other label naming this folder, as a move that stopped partway leaves it.
    const stray = agentFile(ctx, FIRSTMATE);
    writeFileSync(
      stray,
      servicePlist({ label: FIRSTMATE, launcher: LAUNCHER, dataDir: ctx.dataDir, env: {} }),
    );
    asked.length = 0;
    await retireStrays(ctx);
    expect(existsSync(stray)).toBe(false);
    expect(asked).toEqual([["bootout", `gui/502/${FIRSTMATE}`]]);
    expect(existsSync(app)).toBe(true);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(agentFile(ctx, serviceLabel("dev")))).toBe(true);
  });

  it("takes away an agent a move left that names the folder this one moved from", async () => {
    const { ctx, asked } = context();
    const older = scratchDir("infinitary-background-older-");
    writeMoveRecord(dirname(ctx.dataDir), {
      schemaVersion: 1,
      state: "done",
      from: older,
      to: dirname(ctx.dataDir),
      at: "2026-10-14T00:00:00.000Z",
    });
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    // The other label's agent, still naming the older folder's grant.
    const stray = agentFile(ctx, FIRSTMATE);
    writeFileSync(
      stray,
      servicePlist({
        label: FIRSTMATE,
        launcher: LAUNCHER,
        dataDir: join(older, "work"),
        env: {},
      }),
    );
    asked.length = 0;
    await retireStrays(ctx);
    expect(existsSync(stray)).toBe(false);
    expect(asked).toEqual([["bootout", `gui/502/${FIRSTMATE}`]]);
    expect(existsSync(agentFile(ctx, serviceLabel("dev")))).toBe(true);
  });

  it("keeps its label with the folder its work is in", async () => {
    const { ctx, asked } = context();
    const older = { ...ctx, spelling: "fm" as const };
    expect(await startInBackground(older, { launcher: LAUNCHER, env: {}, app: null })).toBe(
      "running",
    );
    expect(readInstalled(ctx.dataDir).service).toEqual({
      label: FIRSTMATE,
      file: agentFile(ctx, FIRSTMATE),
    });
    expect(asked.slice(-2)).toEqual([
      ["bootstrap", "gui/502", agentFile(ctx, FIRSTMATE)],
      ["print", `gui/502/${FIRSTMATE}`],
    ]);
  });

  it("leaves another folder's agent under the other label alone", async () => {
    const { ctx, asked } = context();
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    const other = agentFile(ctx, FIRSTMATE);
    writeFileSync(
      other,
      servicePlist({ label: FIRSTMATE, launcher: LAUNCHER, dataDir: "/elsewhere/work", env: {} }),
    );
    asked.length = 0;
    await retireStrays(ctx);
    expect(existsSync(other)).toBe(true);
    expect(asked).toEqual([]);
  });
});

/**
 * INF-49: a run that moves its older folder in holds no run lock until the
 * move ends, and a move of a large folder outlasts the probe's two beats; the
 * connection said "could not start" while the work was moving.
 */
describe("the connection's probe of a loaded agent", () => {
  it("says the work cannot start after two beats with no run, but not while its folder is moving", async () => {
    const { ctx } = context();
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    const { service } = readInstalled(ctx.dataDir);
    if (!service) throw new Error("no agent");
    const lock = moveLockPathFor(dirname(ctx.dataDir));
    expect(acquireMoveLock(lock, process.pid, () => new Date())).toBe(true);
    const probe = agentProbe(ctx, service);
    for (let beat = 0; beat < 4; beat++) expect(await probe()).toBe("unknown");
    releaseMoveLock(lock);
    expect(await probe()).toBe("unknown");
    expect(await probe()).toBe("failed");
  });

  /**
   * A move believed for `MOVE_LOCK_TRUST_MS` only: past it the lock belongs to
   * a move that is stuck or abandoned, and the row says "could not start"
   * again rather than connecting for good.
   */
  it("stops waiting on a move whose lock is older than the limit, readable or not", async () => {
    const { ctx } = context();
    await startInBackground(ctx, { launcher: LAUNCHER, env: {}, app: null });
    const { service } = readInstalled(ctx.dataDir);
    if (!service) throw new Error("no agent");
    const lock = moveLockPathFor(dirname(ctx.dataDir));
    const beats = async (now: () => number) => {
      const probe = agentProbe(ctx, service, now);
      return [await probe(), await probe()];
    };
    const old = new Date(Date.now() - MOVE_LOCK_TRUST_MS - 60_000);

    // Written long ago by a live process: not believed.
    expect(acquireMoveLock(lock, process.pid, () => old)).toBe(true);
    expect(await beats(Date.now)).toEqual(["unknown", "failed"]);
    releaseMoveLock(lock);

    // Written just now: believed.
    expect(acquireMoveLock(lock, process.pid, () => new Date())).toBe(true);
    expect(await beats(Date.now)).toEqual(["unknown", "unknown"]);
    releaseMoveLock(lock);

    // Unreadable: counted from when its file was written.
    writeFileSync(lock, "not a lock");
    expect(await beats(Date.now)).toEqual(["unknown", "unknown"]);
    utimesSync(lock, old, old);
    expect(await beats(Date.now)).toEqual(["unknown", "failed"]);
    releaseMoveLock(lock);
    rmSync(lock, { force: true });
  });
});
