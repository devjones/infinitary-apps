import { existsSync } from "node:fs";
import { createKeyIdentity } from "@core/devices/identity";
import { JoinedHome } from "@core/devices/joinedHome";
import {
  backgroundService,
  readInstalled,
  rewriteInBackground,
  serviceLabel,
} from "@core/helper/background";
import { workerMaintenanceClaim } from "@core/helper/workerMaintenance";
import { describe, expect, it } from "vitest";
import { claudeOnComputer } from "../../../tests/helpers/computerClaude";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { leaveWorkHome, type WorkHomeSeams } from "./workHome";

/**
 * A reset leaves the home this computer runs work for (docs/reset.md,
 * "Before it quits"; the approved plan's "Leave" for a first mate this
 * computer works for): the home hears Leave when it answers, and the work
 * lets it go either way, so the fresh install is joined to nothing.
 */

function joinedWork() {
  const dataDir = scratchDir("inf-reset-work-");
  const identity = createKeyIdentity("work device");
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
  return dataDir;
}

function home(answers: boolean) {
  const heard: string[] = [];
  let clock = 0;
  const seams: WorkHomeSeams = {
    reachMs: 1_000,
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    link: (grant) => {
      let open = false;
      return {
        start: () => {
          heard.push(`dial ${grant.at}`);
          open = answers;
        },
        connection: () => (open ? {} : null),
        leave: async () => {
          heard.push(open ? "leave" : "leave unheard");
          return open;
        },
      };
    },
  };
  return { heard, seams };
}

describe("leaving the home this computer works for", () => {
  it("tells a home in reach, then lets it go", async () => {
    const dataDir = joinedWork();
    const { heard, seams } = home(true);
    expect(await leaveWorkHome({ dataDir, background: null }, seams)).toBe(true);
    expect(heard).toEqual(["dial 192.0.2.20:47623", "leave"]);
    expect(new JoinedHome(dataDir, () => {}).read()).toBeNull();
  });

  it("still lets a home out of reach go after the wait", async () => {
    const dataDir = joinedWork();
    const { heard, seams } = home(false);
    expect(await leaveWorkHome({ dataDir, background: null }, seams)).toBe(true);
    expect(heard).toEqual(["dial 192.0.2.20:47623", "leave unheard"]);
    expect(new JoinedHome(dataDir, () => {}).read()).toBeNull();
  });

  it("keeps the joined worker while maintenance is held, then leaves without dialing under restriction", async () => {
    const dataDir = joinedWork();
    const joined = new JoinedHome(dataDir, () => {});
    const { heard, seams } = home(true);
    const release = workerMaintenanceClaim(dataDir);
    if (!release) throw new Error("Could not hold worker maintenance");
    const input = { dataDir, background: null, signal: AbortSignal.abort() };
    try {
      await expect(leaveWorkHome(input, seams)).resolves.toBe(false);
      expect(joined.readStrict()).not.toBeNull();
    } finally {
      release();
    }
    await expect(leaveWorkHome(input, seams)).resolves.toBe(true);
    expect(joined.readStrict()).toBeNull();
    expect(heard).toEqual([]);
  });

  it("finishes a restricted manual worker's deferred sign-out on a local reset retry", async () => {
    const dataDir = joinedWork();
    const { heard, seams } = home(true);
    const claude = claudeOnComputer(dataDir, "made");
    await claude.signIn;
    const joined = new JoinedHome(dataDir, () => {});
    const input = { dataDir, background: null, signal: AbortSignal.abort() };
    await expect(leaveWorkHome(input, seams)).resolves.toBe(false);
    expect(joined.unfinished()).not.toBeNull();
    const refused = async () => "not-signed-out" as const;
    await expect(leaveWorkHome({ ...input, signOutClaude: refused }, seams)).resolves.toBe(false);
    expect(claude.signedIn()).toBe(true);
    expect(joined.unfinished()).not.toBeNull();
    await expect(
      leaveWorkHome({ ...input, signOutClaude: claude.signOutClaude }, seams),
    ).resolves.toBe(true);
    expect(claude.signedIn()).toBe(false);
    expect(joined.unfinished()).toBeNull();
    expect(readInstalled(dataDir).service).toBeNull();
    expect(heard).toEqual([]);
  });

  it("keeps an active installed worker's refused reset logout for local retry", async () => {
    const dataDir = joinedWork();
    const { heard, seams } = home(true);
    const claude = claudeOnComputer(dataDir, "made");
    await claude.signIn;
    let active = true;
    const background = {
      dataDir,
      flavor: "release" as const,
      homeDir: scratchDir("inf-reset-worker-launchd-"),
      uid: 502,
      launchctl: async ([command]: readonly string[]) => {
        if (command === "bootout" && active) {
          active = false;
          return { ok: true, output: "" };
        }
        if (command === "bootstrap")
          throw new Error("A confirmed reset cannot restart this worker");
        return { ok: false, output: "No such process", code: 113 };
      },
    };
    const service = backgroundService(background, serviceLabel(background.flavor));
    rewriteInBackground(background, service, {
      launcher: { executable: process.execPath, args: [] },
      app: null,
      env: {},
    });
    const input = { dataDir, background, signal: AbortSignal.abort() };
    const attempts: boolean[] = [];
    await expect(
      leaveWorkHome(
        {
          ...input,
          signOutClaude: async () => {
            attempts.push(active);
            return "not-signed-out";
          },
        },
        seams,
      ),
    ).resolves.toBe(false);
    expect(attempts).toEqual([false]);
    expect(claude.signedIn()).toBe(true);
    expect(new JoinedHome(dataDir, () => {}).unfinished()).not.toBeNull();
    expect(readInstalled(dataDir).service).toEqual(service);
    await expect(
      leaveWorkHome({ ...input, signOutClaude: claude.signOutClaude }, seams),
    ).resolves.toBe(true);
    expect(claude.signedIn()).toBe(false);
    expect(readInstalled(dataDir).service).toBeNull();
    expect(heard).toEqual([]);
  });

  it("signs out a stopped installed worker on reset without starting it", async () => {
    const dataDir = joinedWork();
    const { heard, seams } = home(true);
    const claude = claudeOnComputer(dataDir, "made");
    await claude.signIn;
    const commands: string[] = [];
    const background = {
      dataDir,
      flavor: "release" as const,
      homeDir: scratchDir("inf-reset-worker-launchd-"),
      uid: 502,
      launchctl: async ([command]: readonly string[]) => {
        if (command) commands.push(command);
        return { ok: false, output: "No such process", code: 113 };
      },
    };
    const service = backgroundService(background, serviceLabel(background.flavor));
    rewriteInBackground(background, service, {
      launcher: { executable: process.execPath, args: [] },
      app: null,
      env: {},
    });
    await expect(
      leaveWorkHome(
        {
          dataDir,
          background,
          signOutClaude: claude.signOutClaude,
          signal: AbortSignal.abort(),
        },
        seams,
      ),
    ).resolves.toBe(true);
    expect(commands).toContain("print");
    expect(commands).not.toContain("bootstrap");
    expect(claude.signedIn()).toBe(false);
    expect(readInstalled(dataDir).service).toBeNull();
    expect(heard).toEqual([]);
  });

  it("dials nothing where this computer works for no home", async () => {
    const dataDir = scratchDir("inf-reset-work-none-");
    const { heard, seams } = home(true);
    expect(await leaveWorkHome({ dataDir, background: null }, seams)).toBe(true);
    expect(heard).toEqual([]);
    expect(existsSync(dataDir)).toBe(true);
  });
});
