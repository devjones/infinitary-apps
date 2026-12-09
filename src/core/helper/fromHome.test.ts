import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { APP_IDENTITIES, OWN_IDENTITY } from "@shared/codeNames";
import { REMOTE_ACCESS_DISABLED_REASON } from "@shared/managedPolicy";
import { workOutcomeLine } from "@shared/remoteLogin";
import { afterEach, describe, expect, it } from "vitest";
import { claudeOnComputer } from "../../../tests/helpers/computerClaude";
import { deferred } from "../../../tests/helpers/deferred";
import { bundleForElectron } from "../../../tests/helpers/electronBundle";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { execStart } from "../../../tests/helpers/unitExecStart";
import { createKeyIdentity } from "../devices/identity";
import { JoinedHome } from "../devices/joinedHome";
import { runMove } from "../folderMove/move";
import { readWorkerHandover, writeMoveRecord, writeWorkerHandover } from "../folderMove/record";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import {
  type BackgroundContext,
  backgroundService,
  launchctlAt,
  pauseInstalledWorker,
  readInstalled,
  recoverWorker,
  serviceLabel,
  stageWorkerRecovery,
  startInBackground,
  systemSystemctl,
  workerRecoveryPending,
  writeInstalled,
} from "./background";
import { cleanUp, LEFT_CLAUDE_ACCOUNTS } from "./cleanUp";
import { removeFromHome, restartFromHome, restartInstalled, updateFromHome } from "./fromHome";
import { FOLDER_ADMISSION_PREFIX, FolderBusyError, folderHolder, lockFolder } from "./lock";
import { handBackgroundOver } from "./moveWork";
import { finishRemoval, helperStatus } from "./run";
import { unitWord, wantedBy } from "./serviceLifecycle";
import { keepOnTrial } from "./update";
import {
  beginTrial,
  beginWatchedTrial,
  finishAcknowledgedAppImageTrial,
  finishTrialAcceptance,
  packagePublication,
  packageTrialWatch,
  previousOf,
  recoverPackageTrial,
  reservePackageSwitch,
  resumeAppImageTrial,
  resumeMacTrial,
  setAside,
  setAsidePath,
  trialIdentity,
  trialPathOf,
  trialWatchOf,
  watcherScript,
  wentBackForHello,
  workerInstallRevision,
} from "./updateTrial";
import { helperWords } from "./words";

import { workerMaintenanceClaim } from "./workerMaintenance";

/**
 * What the work mode does when its home started it over Remote Login
 * (docs/helper.md, "Started by the home"): update to the copy the home sent,
 * or remove what Firstmate set up here, each answering one typed outcome.
 * On a joined data folder with its agent and kept copy; launchctl is a
 * stand-in that writes down what it was asked, so no agent is ever loaded.
 */

const appName = APP_IDENTITIES[OWN_IDENTITY].app.dev;
const bundleName = `${appName}.app`;

function bundleAt(dir: string, says: string): string {
  const app = join(dir, bundleName);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", appName), `#!/bin/sh\n# ${says}\n`, {
    mode: 0o755,
  });
  return app;
}

/**
 * A computer joined to a home at 192.0.2.20, on another Mac as that home's
 * welcome said, running its work from a kept copy in the background.
 */
async function joined() {
  const dataDir = scratchDir("infinitary-from-home-");
  const asked: string[][] = [];
  const background: BackgroundContext = {
    flavor: "dev",
    dataDir,
    homeDir: scratchDir("infinitary-from-home-user-"),
    uid: 502,
    launchctl: async (args) => {
      asked.push([...args]);
      return { ok: true, output: "" };
    },
  };
  const identity = createKeyIdentity("Firstmate device");
  new JoinedHome(dataDir, () => {}).join(
    {
      at: "192.0.2.20:47623",
      homeKey: "K".repeat(43),
      deviceId: "mini",
      kind: "work",
      key: identity.key,
      cert: identity.cert,
      onHomeMac: false,
    },
    1_000,
  );
  new JoinedHome(dataDir, () => {}).name("MacBook Pro");
  const kept = bundleAt(join(dataDir, "app"), "the old version");
  await startInBackground(background, {
    launcher: { executable: join(kept, "Contents", "MacOS", appName), args: [] },
    env: {},
    app: kept,
  });
  asked.splice(0);
  return { dataDir, background, asked, kept };
}

const label = serviceLabel("dev");

/** The home and computer the home expects the folder to run work for: the one it joined. */
const EXPECTED = { homeKey: "K".repeat(43), deviceId: "mini" };

/** Folders a test made read-only, made writable again so their scratch folder can go. */
const readOnly: string[] = [];
afterEach(() => {
  for (const dir of readOnly.splice(0)) if (existsSync(dir)) chmodSync(dir, 0o755);
});

describe("the work mode started by its home over Remote Login", () => {
  it.runIf(hostPlatform() === "darwin")(
    "yields tied admission to the earlier ticket and excludes another worker through a shell restart",
    async () => {
      const dir = scratchDir("infinitary-shell-admission-");
      const appDir = join(dir, "app");
      mkdirSync(appDir);
      const trial = join(appDir, "trial.json");
      const claim = `${trial}.current`;
      const app = join(appDir, "Infinitary");
      const previous = `${app}.previous`;
      const restoring = join(dir, "restoring");
      const earlier = join(dir, `${FOLDER_ADMISSION_PREFIX}1-earlier.lock`);
      const yielded = join(dir, "yielded");
      // The contender publishes its rank immediately after the shell reads its zero ticket.
      writeFileSync(earlier, "0\n");
      writeFileSync(
        join(dir, "cat"),
        `#!/bin/sh\n/bin/cat "$@"\nif [ "$1" = '${earlier}' ]; then printf '1\\n' > "$1"; fi\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(dir, "sleep"), `#!/bin/sh\ntouch '${yielded}'\nrm -f '${earlier}'\n`, {
        mode: 0o755,
      });
      writeFileSync(trial, "{}\n");
      writeFileSync(claim, "{}\n");
      writeFileSync(app, "replacement");
      writeFileSync(previous, "original");
      writeFileSync(join(dir, "running.lock"), "2147483647\n");
      const manager = join(dir, "launchctl");
      writeFileSync(manager, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const cp = join(dir, "cp");
      writeFileSync(
        cp,
        `#!/bin/sh\nif [ "$1" = -pPR ]; then touch '${restoring}'; IFS= read -r decision; [ "$decision" = restore ] || exit 1; fi\nexec /bin/cp "$@"\n`,
        { mode: 0o755 },
      );
      const script = watcherScript(
        {
          trial,
          claim,
          previous,
          back: join(appDir, "went-back.json"),
          seconds: 0,
          macWatcher: true,
        },
        {
          restore: [{ from: previous, to: app }],
          remove: [],
          commands: [[manager, "bootout", "gui/502/infinitary"]],
        },
      );
      for (const decision of ["interrupt", "restore"]) {
        rmSync(restoring, { force: true });
        const child = spawn("/bin/sh", ["-c", script], {
          env: { PATH: `${dir}:/usr/bin:/bin` },
          stdio: ["pipe", "ignore", "ignore"],
        });
        const ended = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
        try {
          await expect.poll(() => existsSync(restoring)).toBe(true);
          expect(existsSync(yielded)).toBe(true);
          expect(folderHolder(dir)).toBe(child.pid);
          expect(() => lockFolder(dir)).toThrow(FolderBusyError);
        } finally {
          child.stdin.end(`${decision}\n`);
          expect(await ended).toBe(decision === "restore" ? 0 : 1);
        }
        lockFolder(dir)();
      }
      expect(readFileSync(app, "utf8")).toBe("original");
      expect(existsSync(trial)).toBe(false);
    },
  );

  it.runIf(hostPlatform() === "darwin").each(["unchanged", "superseded"])(
    "lets an independent process reload the launchd job only while the installation is unchanged: %s",
    async (installation) => {
      const at = await joined();
      const profile = scratchDir("infinitary-handover-destination-");
      const work = join(profile, "work");
      const app = bundleAt(join(work, "app"), "moved copy");
      const service = {
        label,
        file: join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`),
      };
      writeInstalled(work, { service, app });
      writeMoveRecord(profile, {
        schemaVersion: 1,
        state: "done",
        from: dirname(at.dataDir),
        to: profile,
        at: new Date().toISOString(),
      });
      const revision = workerInstallRevision(work);
      writeWorkerHandover(profile, { revision });
      const dir = scratchDir("infinitary-independent-manager-");
      const program = join(dir, "launchctl");
      const bootstrapped = join(dir, "bootstrapped");
      const refused = join(dir, "refused");
      const loaderPid = join(dir, "loader-pid");
      const releaseBootout = join(dir, "release-bootout");
      writeFileSync(
        program,
        `#!/bin/sh\ncase "$1" in bootout) printf '%s' "$PPID" > '${loaderPid}'; i=0; until [ -f '${releaseBootout}' ]; do i=$((i+1)); [ "$i" -lt 200 ] || exit 1; sleep 0.02; done;; bootstrap) if [ ! -e '${refused}' ]; then touch '${refused}'; exit 1; fi; touch '${bootstrapped}';; print) exit 113;; esac\n`,
        { mode: 0o755 },
      );
      await expect(
        handBackgroundOver(work, {
          spelling: OWN_IDENTITY,
          flavor: "dev",
          runningService: label,
          background: (dataDir, spelling) => ({
            ...at.background,
            dataDir,
            spelling,
            launchctl: launchctlAt(program),
          }),
          launcher: { executable: join(app, "Contents", "MacOS", appName), args: [] },
          env: {},
          log: () => {},
        }),
      ).resolves.toBe(true);
      try {
        await expect.poll(() => existsSync(loaderPid)).toBe(true);
        const installer = workerMaintenanceClaim(work);
        installer?.();
        expect(installer).toBeNull();
        await expect(
          runMove(
            { from: profile, to: join(dir, "destination") },
            {
              platform: "darwin",
              claudeConfigDir: dir,
              hostname: "builder-mac",
            },
          ),
        ).resolves.toMatchObject({ kind: "refused", refusal: { reason: "busy" } });
      } finally {
        writeFileSync(releaseBootout, "");
      }
      await expect.poll(() => existsSync(refused)).toBe(true);
      if (installation === "superseded") {
        const next = bundleAt(scratchDir("infinitary-handover-superseding-"), "newer copy");
        renameSync(app, join(work, "retired-copy"));
        renameSync(next, app);
      }
      await expect
        .poll(() => readdirSync(work).filter((name) => name.startsWith(".worker-reload-")), {
          timeout: 8_000,
        })
        .toEqual([]);
      expect(existsSync(bootstrapped)).toBe(installation === "unchanged");
      expect(Number(readFileSync(loaderPid, "utf8"))).not.toBe(process.pid);
      expect(readWorkerHandover(profile)).toEqual({ revision });
      if (installation === "unchanged") expect(workerInstallRevision(work)).toBe(revision);
    },
    10_000,
  );

  it("does not consume an existing differently named copy when update is refused", async () => {
    const at = await joined();
    const name = "Infinitary.AppImage";
    const existing = join(at.dataDir, "app", name);
    writeFileSync(existing, "retained copy");
    const fetched = join(scratchDir("infinitary-fetched-target-"), name);
    writeFileSync(fetched, "fetched copy");
    await expect(
      updateFromHome(
        {
          dataDir: at.dataDir,
          background: at.background,
          backgroundEnv: {},
          expected: EXPECTED,
        },
        fetched,
      ),
    ).resolves.toEqual({ firstmate: "refused", reason: "not-kept" });
    expect(readFileSync(existing, "utf8")).toBe("retained copy");
    expect(readInstalled(at.dataDir).app).toBe(at.kept);
  });

  it("keeps a fetched copy despite staging left by an interrupted updater", async () => {
    const at = await joined();
    const fetched = bundleAt(scratchDir("infinitary-fetched-retry-"), "fetched after interruption");
    const stale = `${at.kept}.next`;
    mkdirSync(stale);
    writeFileSync(join(stale, "kept-by-other"), "not the retry's stage");
    const abandoned = join(dirname(at.kept), ".keep-app-1-123abc");
    mkdirSync(abandoned);
    writeFileSync(join(abandoned, "target"), bundleName);
    writeFileSync(join(abandoned, "next"), "interrupted bundle copy");
    utimesSync(abandoned, 1, 1);
    await expect(
      updateFromHome(
        {
          dataDir: at.dataDir,
          background: at.background,
          backgroundEnv: {},
          expected: EXPECTED,
        },
        fetched,
      ),
    ).resolves.toMatchObject({ firstmate: "updated" });
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toBe(
      "#!/bin/sh\n# fetched after interruption\n",
    );
    expect(readFileSync(join(stale, "kept-by-other"), "utf8")).toBe("not the retry's stage");
    expect(existsSync(abandoned)).toBe(false);
  });

  it("lets only the maintenance owner complete an already accepted trial", async () => {
    const at = await joined();
    beginTrial(at.dataDir, at.kept);
    const path = trialPathOf(at.dataDir);
    const { id } = JSON.parse(readFileSync(path, "utf8")) as { id: string };
    renameSync(`${path}.${id}`, `${path}.${id}.ending`);
    const release = workerMaintenanceClaim(at.dataDir);
    if (!release) throw new Error("Expected the first finisher to own maintenance");
    try {
      expect(finishTrialAcceptance(at.dataDir, id)).toBe("busy");
      expect(existsSync(path)).toBe(true);
    } finally {
      release();
    }
    expect(finishTrialAcceptance(at.dataDir, id)).toBe("done");
    expect(existsSync(path)).toBe(false);
    beginTrial(at.dataDir, at.kept);
    expect(finishTrialAcceptance(at.dataDir, id)).toBe("gone");
    expect(trialIdentity(at.dataDir)).not.toBe(id);
  });

  it("refuses package restart while the previous update can still roll back", async () => {
    const at = await joined();
    beginTrial(at.dataDir, at.kept);
    await expect(
      restartInstalled(
        {
          dataDir: at.dataDir,
          background: at.background,
          backgroundEnv: {},
          expected: EXPECTED,
        },
        { executable: join(at.kept, "Contents", "MacOS", appName), args: [] },
      ),
    ).resolves.toEqual({
      firstmate: "refused",
      reason: "busy",
    });
    expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
    expect(at.asked).toEqual([]);
  });

  it("does not mark enrollment removed while another worker installation is starting", async () => {
    const at = await joined();
    const manager = at.background;
    if (!("launchctl" in manager)) throw new Error("Expected launchd");
    const before = new JoinedHome(at.dataDir, () => {}).read();
    const sent = bundleAt(scratchDir("infinitary-install-race-"), "the newer copy");
    const removal = {
      dataDir: at.dataDir,
      background: manager,
      backgroundEnv: {},
      expected: EXPECTED,
    };
    let refused: unknown;
    const installing = {
      ...manager,
      launchctl: async (args: readonly string[]) => {
        if (args[0] === "bootstrap") refused = await removeFromHome(removal);
        return manager.launchctl(args);
      },
    };
    await expect(updateFromHome({ ...removal, background: installing }, sent)).resolves.toEqual({
      firstmate: "updated",
      background: "running",
    });
    expect(refused).toEqual({ firstmate: "refused", reason: "busy" });
    expect(new JoinedHome(at.dataDir, () => {}).read()).toEqual(before);
  });

  // Restriction may reach the receiver while a remote removal waits for the running work.
  it("preserves enrollment and restores the existing service when a remote removal is suspended", async () => {
    const at = await joined();
    const saved = new JoinedHome(at.dataDir, () => {}).read();
    const release = lockFolder(at.dataDir);
    const policy = new AbortController();
    const removing = removeFromHome({
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
      signal: policy.signal,
    });
    try {
      expect(at.asked).toContainEqual(["bootout", `gui/502/${label}`]);
      policy.abort();
      release();
      await expect(removing).resolves.toEqual({
        firstmate: "refused",
        reason: REMOTE_ACCESS_DISABLED_REASON,
      });
      expect(new JoinedHome(at.dataDir, () => {}).read()).toEqual(saved);
      expect(at.asked).toContainEqual([
        "bootstrap",
        "gui/502",
        readInstalled(at.dataDir).service?.file,
      ]);
    } finally {
      release();
    }
  });

  // Managed remote-off stops a maintenance operation before the agent or its new copy is committed.
  it("restores the prior copy if policy changes while its replacement is loading", async () => {
    const at = await joined();
    const manager = at.background;
    if (!("launchctl" in manager)) throw new Error("Expected launchd");
    const before = readInstalled(at.dataDir);
    const agent = readFileSync(before.service?.file ?? "", "utf8");
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    const policy = new AbortController();
    let stopped = 0;
    const outcome = await updateFromHome(
      {
        dataDir: at.dataDir,
        background: {
          ...manager,
          launchctl: async (args) => {
            if (args[0] === "bootout" && ++stopped === 2) policy.abort();
            return manager.launchctl(args);
          },
        },
        backgroundEnv: {},
        expected: EXPECTED,
        signal: policy.signal,
      },
      sent,
    );
    expect(outcome).toEqual({ firstmate: "refused", reason: REMOTE_ACCESS_DISABLED_REASON });
    expect(readInstalled(at.dataDir)).toEqual(before);
    expect(readFileSync(before.service?.file ?? "", "utf8")).toBe(agent);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the old version",
    );
    expect(at.asked.filter(([verb]) => verb === "bootstrap")).toEqual([
      ["bootstrap", "gui/502", before.service?.file],
    ]);
  });

  it("records the paused worker and resumes it only once when installed restart is suspended", async () => {
    const at = await joined();
    const manager = at.background;
    if (!("launchctl" in manager)) throw new Error("Expected launchd");
    const policy = new AbortController();
    const before = readInstalled(at.dataDir);
    let pause: unknown;
    let stopped = 0;
    const path = join(at.dataDir, "worker-recovery.json");
    const outcome = await restartInstalled(
      {
        dataDir: at.dataDir,
        expected: EXPECTED,
        backgroundEnv: {},
        signal: policy.signal,
        background: {
          ...manager,
          launchctl: async (args) => {
            if (args[0] === "bootout" && ++stopped === 1)
              pause = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
            if (args[0] === "bootout" && stopped === 2) policy.abort();
            return manager.launchctl(args);
          },
        },
      },
      { executable: "/Applications/Infinitary.app/Contents/MacOS/Infinitary", args: [] },
    );
    expect(outcome).toEqual({ firstmate: "refused", reason: REMOTE_ACCESS_DISABLED_REASON });
    expect(pause).toMatchObject({
      priorInstall: before,
      enrollment: [EXPECTED.homeKey, EXPECTED.deviceId],
    });
    expect(at.asked.filter(([verb]) => verb === "bootstrap")).toEqual([
      ["bootstrap", "gui/502", before.service?.file],
    ]);
    expect(existsSync(path)).toBe(false);
  });

  it("updates to the copy the home sent: stops the run, keeps the copy, starts it again", async () => {
    const at = await joined();
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    const outcome = await updateFromHome(
      { dataDir: at.dataDir, background: at.background, backgroundEnv: {}, expected: EXPECTED },
      sent,
    );
    expect(outcome).toEqual({ firstmate: "updated", background: "running" });
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the home's version",
    );
    const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
    expect(at.asked).toEqual([
      ["bootout", `gui/502/${label}`],
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", file],
      ["print", `gui/502/${label}`],
    ]);
    expect(readInstalled(at.dataDir)).toEqual({
      service: { label, file },
      app: at.kept,
    });
    expect(new JoinedHome(at.dataDir, () => {}).read()?.grant.deviceId).toBe("mini");
  });

  // An administrator's lock at Stable (docs/managed-policy.md, "The update
  // channel"): a work computer kept on Stable refuses to follow its home to
  // an alpha and says why; a policy it cannot read keeps it on Stable too.
  it("refuses an alpha copy under a Stable lock, or an unreadable policy, before touching anything", async () => {
    const at = await joined();
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    for (const keepsStable of [
      async () => true,
      async (): Promise<boolean> => {
        throw new Error("The policy could not be read.");
      },
    ]) {
      expect(
        await updateFromHome(
          {
            dataDir: at.dataDir,
            background: at.background,
            backgroundEnv: {},
            expected: EXPECTED,
            version: "0.9.1-alpha.3",
            keepsStable,
          },
          sent,
        ),
      ).toEqual({ firstmate: "refused", reason: "policy-stable" });
    }
    expect(at.asked).toEqual([]);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", "Firstmate 3000"), "utf8")).toContain(
      "the old version",
    );
  });

  it("updates to a stable copy under a Stable lock, and to an alpha where nothing keeps it on Stable", async () => {
    for (const [version, keepsStable] of [
      ["0.9.0", true],
      ["0.9.1-alpha.3", false],
    ] as const) {
      const at = await joined();
      const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
      expect(
        await updateFromHome(
          {
            dataDir: at.dataDir,
            background: at.background,
            backgroundEnv: {},
            expected: EXPECTED,
            version,
            keepsStable: async () => keepsStable,
          },
          sent,
        ),
      ).toEqual({ firstmate: "updated", background: "running" });
      expect(readFileSync(join(at.kept, "Contents", "MacOS", "Firstmate 3000"), "utf8")).toContain(
        "the home's version",
      );
    }
  });

  // Restart (docs/helper.md, "Restarted by its home"; the captain's ask on INF-7554).
  it("restarts its run through launchd from the agent as it is, changing nothing here", async () => {
    const at = await joined();
    const context = {
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    };
    expect(await restartFromHome(context)).toEqual({ firstmate: "restarted" });
    const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
    expect(at.asked).toEqual([
      ["print", "gui/502"],
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", file],
    ]);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the old version",
    );
    expect(new JoinedHome(at.dataDir, () => {}).read()?.grant.deviceId).toBe("mini");
  });

  it("waits for launchd to let a run that is still stopping go before it starts it again", async () => {
    const at = await joined();
    // The bootout answers before the run went: the first bootstrap is
    // refused, and launchd still holds the label for one more ask.
    let bootstraps = 0;
    let held = 1;
    at.background.launchctl = async (args) => {
      at.asked.push([...args]);
      if (args[0] === "bootstrap") return { ok: ++bootstraps > 1, output: "" };
      if (args[0] === "print" && args[1] === `gui/502/${label}`)
        return { ok: held-- > 0, output: "" };
      return { ok: true, output: "" };
    };
    const context = {
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    };
    expect(await restartFromHome(context)).toEqual({ firstmate: "restarted" });
    expect(at.asked.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "print gui/502",
      `bootout gui/502/${label}`,
      "bootstrap gui/502",
      `print gui/502/${label}`,
      `print gui/502/${label}`,
      "bootstrap gui/502",
    ]);
  });

  it("refuses a restart as not logged in when nobody is logged in as this user, and stops nothing", async () => {
    const at = await joined();
    at.background.launchctl = async (args) => {
      at.asked.push([...args]);
      return { ok: args[0] !== "print", output: "" };
    };
    const context = {
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    };
    expect(await restartFromHome(context)).toEqual({
      firstmate: "refused",
      reason: "not-logged-in",
    });
    expect(at.asked).toEqual([["print", "gui/502"]]);
  });

  it("says the background failed when its agent cannot be written", async () => {
    const at = await joined();
    const agents = join(at.background.homeDir, "Library", "LaunchAgents");
    rmSync(agents, { recursive: true, force: true });
    writeFileSync(agents, "not a folder");
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    expect(
      await updateFromHome(
        { dataDir: at.dataDir, background: at.background, backgroundEnv: {}, expected: EXPECTED },
        sent,
      ),
    ).toEqual({ firstmate: "updated", background: "failed" });
  });

  it("removes what Firstmate set up here, and keeps the note of which home removed it", async () => {
    const at = await joined();
    for (const folder of ["accounts", "forges", "tasks"])
      mkdirSync(join(at.dataDir, folder, "inside"), { recursive: true });
    const outcome = await removeFromHome({
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    });
    expect(outcome).toEqual({ firstmate: "removed", kept: [] });
    for (const gone of ["accounts", "forges", "tasks", "app", "home.json", "installed.json"])
      expect(existsSync(join(at.dataDir, gone)), gone).toBe(false);
    expect(
      existsSync(join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`)),
    ).toBe(false);
    expect(at.asked[0]).toEqual(["bootout", `gui/502/${label}`]);
    expect(helperStatus(at.dataDir)).toEqual(helperWords.notJoined);
  });

  it("disposes the armed update backup when removing a paused enrolled worker", async () => {
    const at = await joined();
    const previous = join(at.dataDir, "app", "before-update");
    bundleAt(previous, "the previous version");
    beginTrial(at.dataDir, at.kept, previous);
    await expect(
      removeFromHome({
        dataDir: at.dataDir,
        background: at.background,
        backgroundEnv: {},
        expected: EXPECTED,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ firstmate: "removed", kept: [] });
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
  });

  it("resumes a worker interrupted before removal without disarming its independent update", async () => {
    const at = await joined();
    const { service } = readInstalled(at.dataDir);
    if (!service) throw new Error("Expected an enrolled service.");
    const previous = previousOf(at.kept);
    bundleAt(previous, "the previous version");
    beginTrial(at.dataDir, at.kept, previous);
    const trial = trialIdentity(at.dataDir);
    await pauseInstalledWorker(at.background, service);
    expect(workerRecoveryPending(at.dataDir)).toBe(true);
    await expect(recoverWorker(at.background)).resolves.toBe(true);
    expect(workerRecoveryPending(at.dataDir)).toBe(false);
    expect(trialIdentity(at.dataDir)).toBe(trial);
    expect(existsSync(previous)).toBe(true);
    expect(at.asked.filter(([command]) => command === "bootstrap")).toHaveLength(1);
  });

  it("leaves the Claude login Firstmate made here to the work's own run, which it starts again to sign it out", async () => {
    const at = await joined();
    const claude = claudeOnComputer(at.dataDir, "made");
    await claude.signIn;
    const agent = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);

    const outcome = await removeFromHome({
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    });
    // The home reads the same outcome as ever.
    expect(outcome).toEqual({ firstmate: "removed", kept: [] });
    expect(() => workOutcomeLine(outcome)).not.toThrow();
    // Over Remote Login nothing is signed out: the agent stays, started again at once.
    expect(claude.seen.logouts).toEqual([]);
    expect(claude.signedIn()).toBe(true);
    for (const gone of ["accounts", "home.json"])
      expect(existsSync(join(at.dataDir, gone)), gone).toBe(false);
    expect(existsSync(agent)).toBe(true);
    expect(at.asked).toEqual([
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", agent],
    ]);
    expect(helperStatus(at.dataDir)).toEqual(helperWords.left("MacBook Pro", [], "removed", true));

    // The agent's run, in this user's login session, signs it out and finishes the removal.
    const said: string[] = [];
    at.asked.splice(0);
    expect(
      await finishRemoval({
        dataDir: at.dataDir,
        say: (lines) => said.push(...lines),
        cleanUp: () =>
          cleanUp({
            dataDir: at.dataDir,
            background: at.background,
            signOutClaude: claude.signOutClaude,
          }),
      }),
    ).toEqual({ kept: [], claude: "signed-out" });
    expect(said).toEqual(helperWords.cleanedUp([], [], [], { claude: "signed-out" }));
    expect(claude.signedIn()).toBe(false);
    for (const gone of [LEFT_CLAUDE_ACCOUNTS, "installed.json", "app"])
      expect(existsSync(join(at.dataDir, gone)), gone).toBe(false);
    expect(existsSync(agent)).toBe(false);
    expect(at.asked).toEqual([["bootout", `gui/502/${label}`]]);
    expect(helperStatus(at.dataDir)).toEqual(helperWords.notJoined);
  });

  it("finishes a removal that could not remove everything when asked again, instead of refusing it as not joined", async () => {
    const at = await joined();
    for (const folder of ["accounts", "forges", "tasks"])
      mkdirSync(join(at.dataDir, folder, "inside"), { recursive: true });
    const agents = join(at.background.homeDir, "Library", "LaunchAgents");
    const agent = join(agents, `${label}.plist`);
    // Nothing can leave that user's agents folder: the agent cannot go yet.
    chmodSync(agents, 0o555);
    readOnly.push(agents);
    const context = {
      dataDir: at.dataDir,
      background: at.background,
      backgroundEnv: {},
      expected: EXPECTED,
    };

    expect(await removeFromHome(context)).toEqual({
      firstmate: "removed",
      kept: [],
      unremoved: [agent],
    });
    // The home is let go, and its sign-ins and conversations are gone.
    for (const gone of ["home.json", "accounts", "forges", "tasks"])
      expect(existsSync(join(at.dataDir, gone)), gone).toBe(false);
    // The agent and the copy it starts stay, so its next run finishes the removal.
    expect(existsSync(agent)).toBe(true);
    expect(existsSync(at.kept)).toBe(true);
    expect(helperStatus(at.dataDir)).toEqual(helperWords.left("MacBook Pro", [agent]));

    // Asked again while it still cannot: it tries, and says so again.
    expect(await removeFromHome(context)).toEqual({
      firstmate: "removed",
      kept: [],
      unremoved: [agent],
    });

    // Once it can, the agent and the copy go last.
    chmodSync(agents, 0o755);
    at.asked.splice(0);
    expect(await removeFromHome(context)).toEqual({ firstmate: "removed", kept: [] });
    for (const gone of ["app", "installed.json"])
      expect(existsSync(join(at.dataDir, gone)), gone).toBe(false);
    expect(existsSync(agent)).toBe(false);
    expect(at.asked.at(-1)).toEqual(["bootout", `gui/502/${label}`]);
    expect(helperStatus(at.dataDir)).toEqual(helperWords.notJoined);
    expect(await removeFromHome(context)).toEqual({ firstmate: "refused", reason: "not-joined" });
  });

  it("refuses a folder that runs work for another home or as another computer, and touches nothing there", async () => {
    const at = await joined();
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    for (const expected of [
      { ...EXPECTED, homeKey: "L".repeat(43) },
      { ...EXPECTED, deviceId: "another" },
    ]) {
      const context = {
        dataDir: at.dataDir,
        background: at.background,
        backgroundEnv: {},
        expected,
      };
      expect(await updateFromHome(context, sent)).toEqual({
        firstmate: "refused",
        reason: "other-home",
      });
      expect(await removeFromHome(context)).toEqual({ firstmate: "refused", reason: "other-home" });
      expect(await restartFromHome(context)).toEqual({
        firstmate: "refused",
        reason: "other-home",
      });
    }
    expect(at.asked).toEqual([]);
    expect(new JoinedHome(at.dataDir, () => {}).read()?.grant.deviceId).toBe("mini");
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the old version",
    );
  });

  it("refuses a folder that joined nothing, and one someone runs work from by hand, starting its run again", async () => {
    const empty = scratchDir("infinitary-from-home-");
    const context = { dataDir: empty, background: null, backgroundEnv: {}, expected: EXPECTED };
    expect(await removeFromHome(context)).toEqual({ firstmate: "refused", reason: "not-joined" });
    expect(await updateFromHome(context, bundleAt(empty, "sent"))).toEqual({
      firstmate: "refused",
      reason: "not-joined",
    });

    const at = await joined();
    // The process that started this one works from the folder by hand.
    writeFileSync(join(at.dataDir, "running.lock"), `${process.ppid}\n`);
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");
    expect(
      await updateFromHome(
        {
          dataDir: at.dataDir,
          background: at.background,
          backgroundEnv: {},
          expected: EXPECTED,
          lockWaitMs: 300,
        },
        sent,
      ),
    ).toEqual({ firstmate: "refused", reason: "busy" });
    const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
    expect(at.asked).toEqual([
      ["bootout", `gui/502/${label}`],
      ["bootstrap", "gui/502", file],
    ]);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the old version",
    );
    expect(existsSync(join(at.dataDir, "home.json"))).toBe(true);
  });

  it.each(["current claim", "legacy ending"])(
    "retains a package trial through refused daemon-reload and retries from its %s",
    async (state) => {
      const dataDir = scratchDir("infinitary-package-recovery-");
      const unit = join(dataDir, "infinitary-work.service");
      const record = join(dataDir, "installed.json");
      const previous = setAsidePath(dataDir);
      const app = join(dataDir, "app", "infinitary.AppImage");
      const oldUnit = "[Service]\nExecStart=/usr/bin/infinitary work run --background\n";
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
      writeFileSync(unit, `[Service]\nExecStart=${app} work run --background\n`);
      const legacy = state === "legacy ending";
      if (legacy) {
        const path = `${trialPathOf(dataDir)}.${trialIdentity(dataDir)}`;
        renameSync(path, `${path}.ending`);
        await expect(recoverPackageTrial(dataDir, unit, async () => true, true)).resolves.toBe(
          false,
        );
        expect(readFileSync(app, "utf8")).toBe("trial AppImage");
        writeFileSync(unit, oldUnit);
        expect(finishTrialAcceptance(dataDir, trialIdentity(dataDir) ?? "")).toBe("gone");
      }
      await expect(recoverPackageTrial(dataDir, unit, async () => false, legacy)).rejects.toThrow(
        "could not reload",
      );
      expect(readFileSync(unit, "utf8")).toBe(oldUnit);
      expect(existsSync(previous)).toBe(true);
      expect(existsSync(trialPathOf(dataDir))).toBe(true);
      expect(existsSync(app)).toBe(false);
      expect(wentBackForHello(dataDir)).toBeTypeOf("function");
      const identity = trialIdentity(dataDir);
      if (!identity) throw new Error("Expected the pending package rollback");
      expect(finishTrialAcceptance(dataDir, identity)).not.toBe("done");
      expect(existsSync(previous)).toBe(true);
      await expect(recoverPackageTrial(dataDir, unit, async () => true, true)).resolves.toBe(true);
      expect(readFileSync(record, "utf8")).toBe(oldRecord);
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
    const unitText = "[Service]\nExecStart=/usr/bin/infinitary work run --background\n";
    writeFileSync(unit, unitText);
    writeInstalled(dataDir, {
      app: null,
      service: { file: unit, label: "infinitary-work.service" },
    });
    await expect(
      recoverPackageTrial(dataDir, unit, async () => {
        throw new Error("An acknowledged service must not be reloaded again");
      }),
    ).resolves.toBe(true);
    expect(readFileSync(unit, "utf8")).toBe(unitText);
    expect(existsSync(path)).toBe(false);
  });

  it.each(["relocated backup", "different service"])(
    "keeps another installation intact when the package trial names a %s",
    async (conflict) => {
      const dataDir = scratchDir("infinitary-unowned-package-trial-");
      const unit = join(dataDir, "infinitary-work.service");
      const app = join(dataDir, "app", "infinitary.AppImage");
      mkdirSync(dirname(app), { recursive: true });
      const previous =
        conflict === "relocated backup"
          ? scratchDir("infinitary-other-install-backup-")
          : setAsidePath(dataDir);
      const service = { file: unit, label: "infinitary-work.service" };
      const record = join(dataDir, "installed.json");
      const prior = "[Service]\nExecStart=/usr/bin/infinitary work run --background\n";
      writeFileSync(unit, prior);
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
        writeFileSync(unit, `[Service]\nExecStart=${app} work run --background\n`);
        writeInstalled(dataDir, { app, service });
      }
      const currentUnit = readFileSync(unit, "utf8");
      const currentInstall = readFileSync(record, "utf8");
      await expect(
        recoverPackageTrial(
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
    },
  );

  it.each(["same-name", "fetched"])(
    "finishes an acknowledged %s AppImage rollback without its backup",
    (layout) => {
      const dataDir = scratchDir("infinitary-finished-appimage-restore-");
      const app = join(dataDir, "app", "Infinitary.AppImage");
      mkdirSync(join(dataDir, "app"));
      beginTrial(dataDir, app, layout === "fetched" ? setAsidePath(dataDir) : undefined);
      writeFileSync(app, "the restored AppImage");
      const path = trialPathOf(dataDir);
      const { id } = JSON.parse(readFileSync(path, "utf8")) as { id: string };
      const restored = `${path}.${id}.restored`;
      renameSync(`${path}.${id}`, restored);
      finishAcknowledgedAppImageTrial(dataDir, "linux");
      expect(existsSync(path)).toBe(false);
      expect(existsSync(restored)).toBe(false);
      expect(readFileSync(app, "utf8")).toBe("the restored AppImage");
    },
  );

  it.each(["not started", "interrupted after claiming"])(
    "resumes an ordinary AppImage watcher %s",
    async (state) => {
      const at = await joined();
      const dir = scratchDir("infinitary-appimage-manager-");
      const manager = join(dir, "systemctl");
      const log = join(dir, "submitted");
      writeFileSync(manager, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(
        join(dir, "systemd-run"),
        `#!/bin/sh\nprintf '%s\n' "$*" > '${log}'\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
        { mode: 0o755 },
      );
      const background: BackgroundContext = {
        dataDir: at.dataDir,
        flavor: "dev",
        uid: 502,
        homeDir: dir,
        systemctl: systemSystemctl(manager),
        configHome: dir,
      };
      const service = backgroundService(background, serviceLabel("dev"));
      const app = join(at.dataDir, "app", "Infinitary.AppImage");
      const previous = previousOf(app);
      writeFileSync(app, "replacement AppImage");
      writeFileSync(previous, "previous AppImage");
      writeInstalled(at.dataDir, { service, app });
      const watch = trialWatchOf(background, service);
      if (!watch) throw new Error("Expected a transient watcher");
      beginWatchedTrial(at.dataDir, app, previous, watch, { seconds: 0 });
      const path = trialPathOf(at.dataDir);
      const { id } = JSON.parse(readFileSync(path, "utf8")) as { id: string };
      if (state === "interrupted after claiming")
        renameSync(`${path}.${id}`, `${path}.${id}.going`);
      expect(resumeAppImageTrial(at.dataDir, background)).toBe(true);
      await expect.poll(() => existsSync(path), { timeout: 5_000 }).toBe(false);
      expect(readFileSync(app, "utf8")).toBe("previous AppImage");
      expect(readFileSync(log, "utf8")).toContain(`--unit=infinitary-update-${id}.service`);
    },
  );

  it("queues an ordinary AppImage trial before overwriting the only runnable executable", async () => {
    const at = await joined();
    const dir = scratchDir("infinitary-appimage-switch-");
    const manager = join(dir, "systemctl");
    const background: BackgroundContext = {
      dataDir: at.dataDir,
      flavor: "dev",
      uid: 502,
      homeDir: dir,
      configHome: dir,
      runtime: () => "systemd",
      systemctl: systemSystemctl(manager),
    };
    const service = backgroundService(background, serviceLabel("dev"));
    const app = join(at.dataDir, "app", "Infinitary.AppImage");
    const fetched = join(dir, "Infinitary.AppImage");
    const seen = join(dir, "seen-at-queue");
    const blocked = join(dir, "watcher-saw-installer");
    writeFileSync(app, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(fetched, "not an executable");
    mkdirSync(dirname(service.file), { recursive: true });
    writeFileSync(service.file, `[Service]\nExecStart="${app}"\n`);
    writeInstalled(at.dataDir, { service, app });
    writeFileSync(manager, "#!/bin/sh\nprintf 'active\\n'\n", { mode: 0o755 });
    writeFileSync(
      join(dir, "systemd-run"),
      `#!/bin/sh
cat '${app}' > '${seen}'
while [ "$1" != -- ]; do shift; done
shift
/bin/sh -c 'sleep() { touch "${blocked}"; command sleep "$@"; }
'"$3" </dev/null >/dev/null 2>&1 &
i=0
until [ -f '${blocked}' ]; do
  i=$((i+1)); [ "$i" -lt 100 ] || exit 1
  sleep 0.02
done
`,
      { mode: 0o755 },
    );
    const release = workerMaintenanceClaim(at.dataDir);
    if (!release) throw new Error("Expected the installer to own maintenance");
    try {
      await keepOnTrial(
        { dataDir: at.dataDir, background: { context: background, env: {} }, trialSeconds: 0 },
        { service, app },
        fetched,
      );
      expect(readFileSync(seen, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    } finally {
      release();
    }
    await expect
      .poll(() => readFileSync(app, "utf8"), { timeout: 5_000 })
      .toBe("#!/bin/sh\nexit 0\n");
    await expect
      .poll(() => {
        finishAcknowledgedAppImageTrial(at.dataDir, "linux");
        return existsSync(trialPathOf(at.dataDir));
      })
      .toBe(false);
  });

  it.each(["manager state", "watcher submission", "guard reload"] as const)(
    "keeps the running AppImage when the update lifetime aborts at %s",
    async (boundary) => {
      const at = await joined();
      const dir = scratchDir("infinitary-appimage-stop-");
      const manager = join(dir, "systemctl");
      const held = deferred<void>();
      const continueManager = deferred<void>();
      const armed = join(dir, "watcher-submitted");
      const acknowledged = join(dir, "continue-submission");
      const background: BackgroundContext = {
        dataDir: at.dataDir,
        flavor: "dev",
        uid: 502,
        homeDir: dir,
        configHome: dir,
        runtime: () => "systemd",
        systemctl: Object.assign(
          async (args: readonly string[]) => {
            if (
              (boundary === "manager state" && args.includes("--property=ActiveState")) ||
              (boundary === "guard reload" && args.includes("daemon-reload"))
            ) {
              held.resolve();
              await continueManager.promise;
            }
            return { ok: true, output: "active" };
          },
          { program: manager },
        ),
      };
      const service = backgroundService(background, serviceLabel("dev"));
      const app = join(at.dataDir, "app", "Infinitary.AppImage");
      const fetched = join(dir, "Infinitary.AppImage");
      const unit = `[Service]\nExecStart="${app}"\n`;
      mkdirSync(dirname(service.file), { recursive: true });
      writeFileSync(service.file, unit);
      writeFileSync(app, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      writeFileSync(fetched, "replacement AppImage");
      writeInstalled(at.dataDir, { service, app });
      writeFileSync(
        join(dir, "systemd-run"),
        `#!/bin/sh\ntouch '${armed}'\n${boundary === "watcher submission" ? `i=0\nuntil [ -e '${acknowledged}' ]; do i=$((i+1)); [ "$i" -lt 300 ] || exit 1; sleep 0.02; done\n` : ""}`,
        { mode: 0o700 },
      );
      const release = workerMaintenanceClaim(at.dataDir);
      if (!release) throw new Error("Expected to own worker maintenance");
      const stop = new AbortController();
      const refusal = new Error("Managed access stopped the update");
      const updating = keepOnTrial(
        { dataDir: at.dataDir, background: { context: background, env: {} }, signal: stop.signal },
        { service, app },
        fetched,
      );
      void updating.catch(() => {});
      try {
        const paused =
          boundary === "watcher submission"
            ? expect.poll(() => existsSync(armed)).toBe(true)
            : held.promise;
        await Promise.race([
          paused,
          updating.then(() => {
            throw new Error("Committed before the selected wait");
          }),
        ]);
        stop.abort(refusal);
      } finally {
        continueManager.resolve();
        writeFileSync(acknowledged, "");
        release();
      }
      await expect(updating).rejects.toBe(refusal);
      expect(readFileSync(app, "utf8")).toBe("#!/bin/sh\nexit 0\n");
      expect(readFileSync(service.file, "utf8")).toBe(unit);
      expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
      expect(existsSync(previousOf(app))).toBe(false);
    },
  );

  it("requeues ordinary AppImage recovery from its unit without executing the replacement", async () => {
    const at = await joined();
    const dir = scratchDir("infinitary-appimage-manager-loss-");
    const manager = join(dir, "systemctl");
    const request = join(dir, "request");
    const background: BackgroundContext = {
      dataDir: at.dataDir,
      flavor: "dev",
      uid: 502,
      homeDir: dir,
      configHome: dir,
      systemctl: systemSystemctl(manager),
    };
    const service = backgroundService(background, serviceLabel("dev"));
    const app = join(at.dataDir, "app", "Infinitary.AppImage");
    const fetched = join(dir, "Infinitary.AppImage");
    writeFileSync(app, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(fetched, "unlaunchable AppImage");
    mkdirSync(dirname(service.file), { recursive: true });
    writeFileSync(service.file, `[Service]\nExecStart="${app}"\n`);
    writeInstalled(at.dataDir, { service, app });
    writeFileSync(
      manager,
      `#!/bin/sh\ncase "$3" in is-active) [ -f '${request}' ] && exit 0; exit 3;; esac\nprintf 'active\\n'\n`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(dir, "systemd-run"),
      `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nprintf '%s' "$3" > '${request}'\n`,
      { mode: 0o700 },
    );
    const release = workerMaintenanceClaim(at.dataDir);
    if (!release) throw new Error("Expected to own worker maintenance");
    try {
      await keepOnTrial(
        { dataDir: at.dataDir, background: { context: background, env: {} } },
        { service, app },
        fetched,
      );
    } finally {
      release();
    }
    expect(readFileSync(app, "utf8")).toBe("unlaunchable AppImage");
    rmSync(request);
    const unit = readFileSync(service.file, "utf8");
    const [guard, ...args] = execStart(unit.replace(/^ExecStartPre=/m, "ExecStart="));
    const env = hostEnv();
    expect(spawnSync(guard ?? "", args, { env }).status).toBe(1);
    expect(spawnSync("/bin/sh", ["-c", readFileSync(request, "utf8")], { env }).status).toBe(0);
    expect(readFileSync(app, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
    expect(spawnSync(guard ?? "", args, { env }).status).toBe(0);
  });

  it.each(["refused", "accepted"])(
    "uses the installed fetched AppImage guard when watcher submission is %s",
    async (submission) => {
      const at = await joined();
      const dir = scratchDir("infinitary-fetched-watcher-refusal-");
      const manager = join(dir, "systemctl");
      const seen = join(dir, "seen-before-activation");
      const request = join(dir, "request");
      const success = submission === "accepted";
      const launched: string[] = [];
      let active = false;
      const app = join(at.dataDir, "app", "infinitary.AppImage");
      const prior = "#!/bin/sh\nexit 0\n";
      const background: BackgroundContext = {
        dataDir: at.dataDir,
        flavor: "dev",
        uid: 502,
        homeDir: dir,
        configHome: dir,
        runtime: () => "systemd",
        systemctl: Object.assign(
          async (args: readonly string[]) => {
            if (args.includes("stop")) active = false;
            if (args.includes("restart") || args.includes("start")) {
              launched.push(readFileSync(app, "utf8"));
              active = true;
            }
            return { ok: true, output: active ? "active" : "inactive" };
          },
          { program: manager },
        ),
      };
      writeFileSync(app, prior, { mode: 0o700 });
      const fetched = join(dir, "infinitary.AppImage");
      writeFileSync(fetched, "cannot start");
      await startInBackground(background, {
        launcher: { executable: app, args: [] },
        env: {},
        app,
      });
      const installed = readInstalled(at.dataDir);
      launched.length = 0;
      writeFileSync(manager, '#!/bin/sh\ncase "$*" in *is-active*) exit 3;; esac\n', {
        mode: 0o700,
      });
      writeFileSync(
        join(dir, "systemd-run"),
        `#!/bin/sh\ncat '${app}' > '${seen}'\nwhile [ "$1" != -- ]; do shift; done\nshift\nprintf '%s' "$3" > '${request}'\nexit ${success ? 0 : 1}\n`,
        {
          mode: 0o700,
        },
      );
      const outcome = await updateFromHome(
        { dataDir: at.dataDir, background, backgroundEnv: {}, expected: EXPECTED },
        fetched,
      );
      expect(readFileSync(seen, "utf8")).toBe(prior);
      if (success) {
        expect(outcome).toMatchObject({ firstmate: "updated" });
        const file = readInstalled(at.dataDir).service?.file;
        if (!file) throw new Error("Expected the installed unit.");
        const guardLine = readFileSync(file, "utf8").match(/^ExecStartPre=(.+)$/m)?.[1];
        if (!guardLine) throw new Error("The installed unit has no recovery guard.");
        const [guard, ...args] = execStart(`ExecStart=${guardLine}`);
        const env = hostEnv();
        rmSync(request);
        expect(spawnSync(guard ?? "", args, { env }).status).toBe(1);
        expect(spawnSync("/bin/sh", ["-c", readFileSync(request, "utf8")], { env }).status).toBe(0);
      } else expect(outcome).toEqual({ firstmate: "refused", reason: "not-kept" });
      expect(readFileSync(app, "utf8")).toBe(prior);
      expect(launched).toEqual(success ? ["cannot start"] : [prior]);
      expect(readInstalled(at.dataDir)).toEqual(installed);
      expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
    },
  );

  it.each([
    "original watcher",
    "reconstructed watcher",
    "service guard",
    "interrupted installer",
    "removing an open trial",
    "removing an abandoned switch",
  ])("restores the prior AppImage unit and login link through the %s", async (mode) => {
    const at = await joined();
    const dir = scratchDir("infinitary-appimage-label-");
    const manager = join(dir, "systemctl");
    const commands = join(dir, "commands");
    const background: BackgroundContext = {
      dataDir: at.dataDir,
      flavor: "dev",
      uid: 502,
      homeDir: dir,
      configHome: dir,
      systemctl: systemSystemctl(manager),
    };
    const old = backgroundService(background, serviceLabel("dev", "fm"));
    const next = backgroundService(background, serviceLabel("dev", "inf"));
    const app = join(at.dataDir, "app", "infinitary.AppImage");
    writeFileSync(app, "prior AppImage");
    mkdirSync(dirname(wantedBy(old.file)), { recursive: true });
    writeFileSync(old.file, "prior unit");
    symlinkSync(old.file, wantedBy(old.file));
    writeInstalled(at.dataDir, { service: old, app });
    writeFileSync(
      manager,
      `#!/bin/sh\ncase "$*" in *is-active*) exit 3;; esac\nprintf '%s\\n' "$*" >> '${commands}'\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(dir, "systemd-run"),
      '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      { mode: 0o755 },
    );
    const watch = trialWatchOf(background, old);
    if (!watch) throw new Error("Expected a transient watcher");
    const previous = setAsidePath(at.dataDir);
    const pairs = setAside(previous, [
      { path: old.file },
      { path: join(at.dataDir, "installed.json") },
      { path: app },
    ]);
    const removing = mode.startsWith("removing");
    const interrupted = mode === "interrupted installer" || removing;
    const installer = interrupted ? spawnSync("/bin/sh", ["-c", "exit 0"]).pid : process.pid;
    if (interrupted) stageWorkerRecovery(at.dataDir, { previous, pairs, remove: null });
    const start = beginWatchedTrial(
      at.dataDir,
      app,
      previous,
      watch,
      {
        seconds: 0,
        ...(interrupted || mode === "service guard" ? { switchingBy: installer } : {}),
        restore: { restore: pairs, remove: [], commands: watch.reload(old) },
      },
      interrupted,
      next.label,
    );
    if (removing) {
      if (mode === "removing an abandoned switch") reservePackageSwitch(at.dataDir);
      const outcome = await removeFromHome({
        dataDir: at.dataDir,
        background,
        backgroundEnv: {},
        expected: EXPECTED,
      });
      expect(outcome).toEqual({ firstmate: "removed", kept: [] });
      expect(existsSync(previous)).toBe(false);
      expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
      expect(workerRecoveryPending(at.dataDir)).toBe(false);
      return;
    }
    if (interrupted) {
      reservePackageSwitch(at.dataDir);
      writeFileSync(app, "unusable replacement");
      await start();
      expect(readFileSync(app, "utf8")).toBe("unusable replacement");
      expect(workerRecoveryPending(at.dataDir)).toBe(true);
      expect(existsSync(previous)).toBe(true);
      await expect(recoverWorker(background)).resolves.toBe(true);
      expect(readFileSync(app, "utf8")).toBe("prior AppImage");
      expect(workerRecoveryPending(at.dataDir)).toBe(false);
      expect(existsSync(previous)).toBe(false);
      expect(existsSync(trialPathOf(at.dataDir))).toBe(false);
      return;
    }
    rmSync(wantedBy(old.file));
    rmSync(old.file);
    writeFileSync(next.file, "replacement unit");
    symlinkSync(next.file, wantedBy(next.file));
    writeFileSync(app, "unusable replacement");
    writeInstalled(at.dataDir, { service: next, app });
    if (mode === "original watcher") await start();
    else if (mode === "service guard") {
      const preStart = start.preStart;
      if (!preStart) throw new Error("Expected a guard independent of the replacement app");
      expect(spawnSync(preStart.executable, [...preStart.args]).status).toBe(1);
      expect(spawnSync(preStart.executable, [...preStart.args]).status).toBe(0);
    } else expect(resumeAppImageTrial(at.dataDir, background)).toBe(true);
    await expect.poll(() => existsSync(trialPathOf(at.dataDir)), { timeout: 5_000 }).toBe(false);
    expect(readFileSync(wantedBy(old.file), "utf8")).toBe("prior unit");
    expect(existsSync(next.file)).toBe(false);
    expect(readdirSync(dirname(wantedBy(old.file)))).toEqual([old.label]);
    expect(readInstalled(at.dataDir)).toEqual({ service: old, app });
    expect(readFileSync(commands, "utf8").trim().split("\n")).toEqual([
      `--user stop ${next.label}`,
      "--user daemon-reload",
      `--user restart ${old.label}`,
    ]);
  });

  it("finishes accepted AppImage cleanup on entry without a manager or home acknowledgment", async () => {
    const at = await joined();
    const dir = scratchDir("infinitary-appimage-ending-");
    const manager = join(dir, "systemctl");
    const background: BackgroundContext = {
      dataDir: at.dataDir,
      flavor: "dev",
      uid: 502,
      homeDir: dir,
      configHome: dir,
      systemctl: systemSystemctl(manager),
    };
    const service = backgroundService(background, serviceLabel("dev"));
    const app = join(at.dataDir, "app", "Infinitary.AppImage");
    const previous = previousOf(app);
    writeFileSync(app, "accepted AppImage");
    writeFileSync(previous, "previous AppImage");
    writeInstalled(at.dataDir, { service, app });
    writeFileSync(join(dir, "systemd-run"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const watch = trialWatchOf(background, service);
    if (!watch) throw new Error("Expected a transient watcher");
    beginWatchedTrial(at.dataDir, app, previous, watch, { seconds: 0 });
    const path = trialPathOf(at.dataDir);
    const id = trialIdentity(at.dataDir);
    renameSync(`${path}.${id}`, `${path}.${id}.ending`);
    expect(resumeAppImageTrial(at.dataDir, background)).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(previous)).toBe(false);
    expect(readFileSync(app, "utf8")).toBe("accepted AppImage");
  });

  it("finishes legacy acceptance after the only trial record moved to ending", async () => {
    const at = await joined();
    const previous = previousOf(at.kept);
    mkdirSync(previous);
    const path = trialPathOf(at.dataDir);
    writeFileSync(`${path}.ending`, JSON.stringify({ version: 1, app: at.kept, previous }));
    const release = workerMaintenanceClaim(at.dataDir);
    if (!release) throw new Error("Expected to own worker maintenance");
    try {
      expect(finishTrialAcceptance(at.dataDir, "legacy")).toBe("busy");
      expect(existsSync(previous)).toBe(true);
    } finally {
      release();
    }
    expect(finishTrialAcceptance(at.dataDir, "legacy", true)).toBe("done");
    expect(existsSync(previous)).toBe(false);
    expect(existsSync(`${path}.ending`)).toBe(false);
  });

  it("retains a legacy source backup when its app parent points at retained files", () => {
    const dataDir = scratchDir("infinitary-source-ending-");
    const app = join(dataDir, "source", "a".repeat(40));
    const service = {
      label: "infinitary-work.service",
      file: join(dataDir, "infinitary-work.service"),
    };
    mkdirSync(dirname(app));
    writeFileSync(app, "#!/bin/sh\n", { mode: 0o700 });
    writeFileSync(service.file, `ExecStart=/usr/bin/node ${unitWord(app)} work run --background\n`);
    writeInstalled(dataDir, { service, app: null });
    const retained = scratchDir("infinitary-retained-files-");
    symlinkSync(retained, join(dataDir, "app"), "dir");
    const previous = setAsidePath(dataDir);
    mkdirSync(previous);
    writeFileSync(join(previous, "README.md"), "Unmerged work\n");
    const path = `${trialPathOf(dataDir)}.ending`;
    writeFileSync(path, JSON.stringify({ version: 1, app, previous }));
    expect(finishTrialAcceptance(dataDir, "legacy", true)).not.toBe("done");
    expect(readFileSync(join(previous, "README.md"), "utf8")).toBe("Unmerged work\n");
    expect(existsSync(path)).toBe(true);
  });

  it("retains a legacy ending record that names retained work instead of its own backup", async () => {
    const at = await joined();
    const app = join(at.dataDir, "app", "Infinitary.app");
    mkdirSync(app);
    const previous = previousOf(app);
    mkdirSync(previous, { recursive: true });
    const kept = join(previous, "README.md");
    writeFileSync(kept, "Unmerged work\n");
    const path = `${trialPathOf(at.dataDir)}.ending`;
    const record = JSON.stringify({ version: 1, app, previous });
    writeFileSync(path, record);
    expect(finishTrialAcceptance(at.dataDir, "legacy", true)).not.toBe("done");
    expect(readFileSync(kept, "utf8")).toBe("Unmerged work\n");
    expect(readFileSync(path, "utf8")).toBe(record);
  });

  it.runIf(hostPlatform() === "darwin")(
    "finishes an accepted Mac update without loading its previous job",
    async () => {
      const at = await joined();
      const program = join(at.dataDir, "launchctl");
      const called = join(at.dataDir, "manager-called");
      writeFileSync(program, `#!/bin/sh\ntouch '${called}'\n`, { mode: 0o755 });
      const background = { ...at.background, launchctl: launchctlAt(program) };
      const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
      const watch = trialWatchOf(background, { label, file });
      if (!watch) throw new Error("Expected the local watcher");
      const previous = previousOf(at.kept);
      mkdirSync(previous);
      beginWatchedTrial(at.dataDir, at.kept, previous, watch, { seconds: 0 });
      const trial = trialPathOf(at.dataDir);
      const { id } = JSON.parse(readFileSync(trial, "utf8")) as { id: string };
      renameSync(`${trial}.${id}`, `${trial}.${id}.ending`);
      expect(resumeMacTrial(at.dataDir, background)).toBe(false);
      expect(existsSync(trial)).toBe(false);
      expect(existsSync(previous)).toBe(false);
      expect(existsSync(called)).toBe(false);
    },
  );

  it("does not acknowledge package recovery when systemd only queues its transient watcher", () => {
    const dataDir = scratchDir("infinitary-package-queued-");
    const unit = join(dataDir, "infinitary-work.service");
    const previous = setAsidePath(dataDir);
    const app = join(dataDir, "app", "Infinitary.AppImage");
    writeFileSync(unit, "[Service]\nExecStart=/usr/bin/infinitary work run --background\n");
    const install = join(dataDir, "installed.json");
    const service = { file: unit, label: "infinitary-work.service" };
    writeInstalled(dataDir, { app: null, service });
    const restore = setAside(previous, [{ path: unit }, { path: install }]);
    beginTrial(dataDir, app, previous, process.pid);
    writeFileSync(app, "trial AppImage");
    const inode = statSync(app, { bigint: true });
    writeFileSync(packagePublication(previous), `${inode.dev}:${inode.ino}`);
    writeInstalled(dataDir, { app, service });
    const systemctl = join(dataDir, "systemctl");
    const systemdRun = join(dataDir, "systemd-run");
    const queued = join(dataDir, "queued");
    const restart = [systemctl, "--user", "restart", "infinitary-work.service"];
    writeFileSync(
      systemctl,
      '#!/bin/sh\ncase "$*" in *is-active*) exit 3;; *restart*) exit 1;; esac\n',
      { mode: 0o755 },
    );
    writeFileSync(systemdRun, `#!/bin/sh\nprintf '%s' "$8" > '${queued}'\n`, { mode: 0o755 });
    const guard = packageTrialWatch(
      dataDir,
      {
        wrap: [systemdRun, "--user", "--collect", "--quiet", "--"],
        restart: [restart],
        unload: () => [],
        reload: () => [restart],
      },
      systemctl,
      { restore, remove: [app], commands: [restart] },
    );
    expect(spawnSync("/bin/sh", ["-c", guard.guard, "package-guard", ...guard.args]).status).toBe(
      1,
    );
    expect(existsSync(queued)).toBe(true);
    expect(existsSync(previous)).toBe(true);
    expect(existsSync(trialPathOf(dataDir))).toBe(true);
    expect(existsSync(app)).toBe(true);
    const recovery = readFileSync(queued, "utf8");
    expect(spawnSync("/bin/sh", ["-c", recovery]).status).toBe(1);
    expect(existsSync(app)).toBe(false);
    expect(existsSync(previous)).toBe(true);
    writeFileSync(systemctl, "#!/bin/sh\nexit 0\n");
    expect(spawnSync("/bin/sh", ["-c", recovery]).status).toBe(0);
    expect(existsSync(previous)).toBe(false);
  });

  it
    .runIf(hostPlatform() === "darwin")
    .each([
      "not started",
      "interrupted after claiming",
      "already bootstrapped",
      "loaded after a refused bootstrap",
    ])(
    "recovers the saved Mac rollback in a fresh process with a watcher %s",
    { timeout: 15_000 },
    async (state) => {
      const at = await joined();
      const record = join(at.dataDir, "installed.json");
      const previous = setAsidePath(at.dataDir);
      const original = readFileSync(record, "utf8");
      const program = join(at.dataDir, "launchctl");
      writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
      const restore = setAside(previous, [{ path: record }, { path: file }, { path: at.kept }]);
      const commands = [
        [program, "bootout", `gui/502/${label}`],
        [program, "bootstrap", "gui/502", file],
      ];
      const background = { ...at.background, launchctl: launchctlAt(program) };
      const watch = trialWatchOf(background, { label, file });
      if (!watch) throw new Error("The stand-in manager did not offer a watcher.");
      beginWatchedTrial(at.dataDir, at.kept, previous, watch, {
        seconds: 0,
        restore: { restore, remove: [], commands },
      });
      const trial = trialPathOf(at.dataDir);
      const loaded =
        state === "already bootstrapped" || state === "loaded after a refused bootstrap";
      if (state !== "not started") {
        const claim = readdirSync(join(at.dataDir, "app")).find((name) =>
          /^trial\.json\.[\da-f-]+$/.test(name),
        );
        expect(claim).toBeDefined();
        const path = join(at.dataDir, "app", claim ?? "missing-claim");
        renameSync(path, `${path}.going`);
        if (loaded) {
          writeFileSync(`${path}.ready`, "");
          writeFileSync(
            program,
            state === "already bootstrapped"
              ? `#!/bin/sh\ncase "$1" in print) printf '%s\\n' 'path = ${file}';; *) touch '${program}-restarted';; esac\n`
              : `#!/bin/sh\ncase "$1" in print) [ -e '${program}-refused' ] && printf '%s\\n' 'path = ${file}';; bootstrap) if [ -e '${program}-refused' ]; then touch '${program}-restarted'; exit 0; fi; touch '${program}-refused'; exit 1;; esac\n`,
          );
        }
      }
      if (!loaded) writeFileSync(record, JSON.stringify({ ...JSON.parse(original), app: null }));
      if (loaded) {
        resumeMacTrial(at.dataDir, background);
      } else {
        const run = await bundleForElectron("tests/helpers/macTrialProcess.ts", {
          useProjectDependencies: true,
        });
        const restored = run(at.dataDir, at.background.homeDir, program, at.kept);
        expect(restored.status, restored.stderr).toBe(1);
        expect(restored.stdout, restored.stderr).toContain(
          workOutcomeLine({ firstmate: "refused", reason: "busy" }),
        );
      }
      await expect.poll(() => existsSync(trial), { timeout: 8_000 }).toBe(false);
      expect(readFileSync(record, "utf8")).toBe(original);
      expect(existsSync(`${program}-restarted`)).toBe(false);
      expect(existsSync(join(at.dataDir, "app", "went-back.json"))).toBe(!loaded);
      expect(existsSync(previous)).toBe(false);
    },
  );

  // An update over Remote Login is on trial too (INF-5468's plan, piece 2):
  // a copy that never reaches the home is taken away within the wait.
  it("goes back to the copy it replaced when the one the home sent never reaches the home", {
    timeout: 20_000,
  }, async () => {
    const at = await joined();
    // A launchctl of the test's own, so the watcher the update leaves can ask it too.
    const dir = scratchDir("infinitary-from-home-launchctl-");
    const log = join(dir, "asked.log");
    const program = join(dir, "launchctl");
    const refuse = join(dir, "refuse-once");
    const refused = join(dir, "refused");
    const refuseStop = join(dir, "refuse-stop");
    const stopRefused = join(dir, "stop-refused");
    writeFileSync(
      program,
      `#!/bin/sh\necho "$*" >> "${log}"\nif [ "$1" = bootout ] && [ -e "${refuseStop}" ]; then touch "${stopRefused}"; exit 1; fi\nif [ "$1" = bootstrap ] && [ -e "${refuse}" ]; then mv "${refuse}" "${refused}"; exit 1; fi\n`,
      { mode: 0o755 },
    );
    const background: BackgroundContext = { ...at.background, launchctl: launchctlAt(program) };
    const asked = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    const file = join(at.background.homeDir, "Library", "LaunchAgents", `${label}.plist`);
    const agent = readFileSync(file, "utf8");
    const unrelated = `${file}.failed`;
    writeFileSync(unrelated, agent);
    const record = readFileSync(join(at.dataDir, "installed.json"), "utf8");
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");

    const outcome = await updateFromHome(
      {
        dataDir: at.dataDir,
        background,
        backgroundEnv: {},
        expected: EXPECTED,
        trialSeconds: 1,
        signal: new AbortController().signal,
      },
      sent,
    );
    expect(outcome).toEqual({ firstmate: "updated", background: "running" });
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the home's version",
    );

    const live = lockFolder(at.dataDir);
    writeFileSync(refuseStop, "");
    writeFileSync(refuse, "");
    try {
      await expect.poll(() => existsSync(stopRefused), { timeout: 8_000 }).toBe(true);
      const candidate = join(at.kept, "Contents", "MacOS", appName);
      expect(readFileSync(candidate, "utf8")).toContain("the home's version");
      rmSync(refuseStop);
      await expect.poll(() => asked().at(-1), { timeout: 8_000 }).toBe(`bootout gui/502/${label}`);
      expect(readFileSync(candidate, "utf8")).toContain("the home's version");
      expect(existsSync(join(at.dataDir, "app", "went-back.json"))).toBe(false);
    } finally {
      rmSync(refuseStop, { force: true });
      live();
    }
    await expect.poll(() => existsSync(refused), { timeout: 8_000 }).toBe(true);
    expect(existsSync(trialPathOf(at.dataDir))).toBe(true);
    expect(existsSync(join(at.dataDir, "app", "before-update"))).toBe(true);
    expect(existsSync(join(at.dataDir, "app", "went-back.json"))).toBe(true);
    expect(readFileSync(unrelated, "utf8")).toBe(agent);
    await expect.poll(() => existsSync(trialPathOf(at.dataDir)), { timeout: 8_000 }).toBe(false);
    expect(asked().slice(-4)).toEqual([
      `bootout gui/502/${label}`,
      `bootstrap gui/502 ${file}`,
      `print gui/502/${label}`,
      `bootstrap gui/502 ${file}`,
    ]);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the old version",
    );
    expect(readFileSync(file, "utf8")).toBe(agent);
    expect(readFileSync(join(at.dataDir, "installed.json"), "utf8")).toBe(record);
    // Its next hello tells the home the copy it sent did not start here.
    await expect
      .poll(() => readdirSync(join(at.dataDir, "app")).sort())
      .toEqual([bundleName, "went-back.json"]);
  });

  it("keeps the copy the home sent with no trial when its agent starts only at the next login", async () => {
    const at = await joined();
    // A launchctl of the test's own for a Mac nobody is logged in to: the
    // agent's domain is unknown, so the agent starts at the next login.
    const dir = scratchDir("infinitary-from-home-launchctl-");
    const program = join(dir, "launchctl");
    writeFileSync(
      program,
      `#!/bin/sh\ncase "$1" in bootstrap|print) echo "Could not find domain"; exit 113;; esac\n`,
      { mode: 0o755 },
    );
    const background: BackgroundContext = { ...at.background, launchctl: launchctlAt(program) };
    const sent = bundleAt(scratchDir("infinitary-from-home-sent-"), "the home's version");

    const outcome = await updateFromHome(
      { dataDir: at.dataDir, background, backgroundEnv: {}, expected: EXPECTED, trialSeconds: 1 },
      sent,
    );
    expect(outcome).toEqual({ firstmate: "updated", background: "at-login" });
    // No trial is open, so no watcher takes it back or calls it a copy that did not start.
    expect(readdirSync(join(at.dataDir, "app"))).toEqual([bundleName]);
    expect(readFileSync(join(at.kept, "Contents", "MacOS", appName), "utf8")).toContain(
      "the home's version",
    );
  });
});
