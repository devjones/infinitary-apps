import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DeviceView, deviceLabel } from "@shared/devices";
import { deviceUpdateCardId } from "@shared/deviceUpdateNudge";
import * as m from "@shared/i18n/messages.generated";
import { remoteLoginWords } from "@shared/remoteLogin";
import { UPDATE_SAVE_LIMIT_MS } from "@shared/workUpdate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundle, HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";

import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { copyTree } from "../folderMove/copy";
import { type BackgroundContext, readInstalled, startInBackground } from "../helper/background";
import { fetchedLauncher } from "../helper/join";
import { createManagedPolicy } from "../policy/managedPolicy";

/**
 * The limit on saving a computer's crew's work before its update
 * (docs/devices.md, "Saving work before an update"), end to end from the
 * home's side over the real pairing and connection, as `computerUpdate.test.ts`.
 */

// Integration budget (docs/test-cohorts.md): real TLS on loopback, as
// `computerUpdate.test.ts`; a poll waits for a computer that crosses the
// connection and starts again (tests/helpers/waitWindow.ts).
vi.setConfig({ testTimeout: 10_000 });

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/**
 * A schedule that holds the save's limit until the test passes it
 * (`limits`), running every other wait on a timer.
 */
function heldLimit() {
  const limits: (() => void)[] = [];
  const schedule = (ms: number, run: () => void) => {
    if (ms !== UPDATE_SAVE_LIMIT_MS) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    }
    limits.push(run);
    return () => {};
  };
  return { limits, schedule };
}

describe("a computer that runs work on another version of Firstmate", () => {
  // The approved enterprise controls plan stops an uncommitted move even after update shutdown begins.
  it("keeps the prior profile when managed policy stops a connected update’s move during shutdown", async () => {
    const policyDir = scratchDir("infinitary-update-policy-");
    const owner = await createManagedPolicy({ standIns: { policyDir } });
    stops.push(() => owner.stop());
    let copied = false;
    const at = await world({
      kept: true,
      speaks: "inf",
      app: bundle("Infinitary's own copy", "Infinitary"),
      inDataFolder: true,
      moveCopy: async (...args) => {
        await copyTree(...args);
        copied = true;
        writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess": true}');
        await owner.refresh();
      },
    });
    const background: BackgroundContext = {
      flavor: "release",
      dataDir: at.dataDir,
      homeDir: scratchDir("infinitary-update-agents-"),
      uid: 502,
      spelling: "fm",
      launchctl: async () => ({ ok: true, output: "" }),
    };
    const app = readInstalled(at.dataDir).app;
    const launcher = fetchedLauncher(app);
    if (!launcher) throw new Error("Expected the prior launcher.");
    await startInBackground(background, { launcher, env: {}, app });
    const prior = readInstalled(at.dataDir);
    const running = at.start({ appVersion: "0.1.20", managedPolicy: owner }, background);
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
    const updating = at.computers.update(at.deviceId).catch(() => undefined);
    expect(await running.ended).toBe("updated");
    expect(copied).toBe(true);
    expect(owner.current().effective.disableRemoteAccess).toBe(true);
    expect(existsSync(join(at.appData, "firstmate-3000", "retired-profile.json"))).toBe(false);
    expect(existsSync(join(at.appData, "infinitary", "work"))).toBe(false);
    expect(readInstalled(at.dataDir)).toEqual(prior);
    expect(at.kept()).toBe("the copy it kept");
    expect(existsSync(join(at.dataDir, "app", "Infinitary.app"))).toBe(false);
    await updating;
  });

  // INF-7992's approved plan: a computer's save is bounded at 30 minutes from
  // here, and the update is let go then, with Update now on its row.
  it("over the connection, lets the update go once its save passes 30 minutes, naming what it waits for, and Update now cuts that work", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    const at = await world({
      kept: true,
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        // Update now cuts from here: nothing there is waited for.
        if (now) return Promise.resolve("saved");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const before = at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");

    const letGo = at.computers.update(at.deviceId);
    await expect.poll(() => at.view()?.updateWork?.tasks).toEqual(["Fix the footer"]);
    expect(at.view()?.updateWork?.until).toBeTypeOf("number");
    expect(limits).toHaveLength(1);
    limits[0]?.();
    const answered = await letGo;
    if ("asks" in answered) throw new Error("Update asked a question.");
    // Let go as Update later lets it go: nothing replaced, and its work carries on.
    expect(at.kept()).toBe("the copy it kept");
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
    expect(at.crew).toEqual([`paused ${at.deviceId}`, `resumed ${at.deviceId}`]);
    const builder = { name: "Mac mini", user: "builder", onThisMac: true };
    expect(at.said.map((event) => event.text).at(-1)).toBe(
      m.devicesUpdateLetGoLimit({
        device: deviceLabel(builder),
        minutes: "30",
        tasks: "Fix the footer",
      }),
    );

    // Update now: no wait, the update goes through, and the row's offer is gone.
    const updating = at.computers.update(at.deviceId, { now: true });
    expect(await before.ended).toBe("updated");
    expect(at.view()?.updateLetGo).toBeUndefined();
    at.start({ appVersion: HOME_APP });
    const updated = await updating;
    if ("asks" in updated) throw new Error("Update asked a question.");
    expect(updated.otherVersion).toBeUndefined();
    expect(asked).toEqual([undefined, true]);
  });
});

describe("a computer whose update its save let go", () => {
  // INF-8000's review: a restart's save, which goes on at its limit, leaves
  // the update's Update now standing for the computer still behind, even
  // when Restart later lets that restart go.
  it("keeps Update now through a restart that Restart later let go, and Update now then cuts with no wait", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    const at = await world({
      kept: true,
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        if (now) return Promise.resolve("saved");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const before = at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
    const letGo = at.computers.update(at.deviceId);
    await expect.poll(() => limits).toHaveLength(1);
    limits[0]?.();
    await letGo;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    const restarting = at.computers.restart(at.deviceId);
    await expect.poll(() => at.view()?.updateWork?.state).toBe("saving");
    expect(at.computers.updateLater(at.deviceId)).toBe(true);
    expect(await restarting).toEqual({ letGo: true });
    expect(at.view()?.otherVersion?.updateBy).toBe("connection");
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    const updating = at.computers.update(at.deviceId, { now: true });
    expect(await before.ended).toBe("updated");
    at.start({ appVersion: HOME_APP });
    const updated = await updating;
    if ("asks" in updated) throw new Error("Update asked a question.");
    expect(updated.otherVersion).toBeUndefined();
    expect(asked).toEqual([undefined, undefined, true]);
  });

  // INF-8000's review: Update now belongs to the update its limit let go,
  // and goes once the computer no longer needs that update.
  it("saves as Update does on Update now before any let-go, and offers nothing once it runs the home's version", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    const at = await world({
      kept: true,
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const before = at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");

    // Update now with no let-go behind it waits for the running work as Update does.
    const letGo = at.computers.update(at.deviceId, { now: true });
    await expect.poll(() => at.view()?.updateWork?.tasks).toEqual(["Fix the footer"]);
    expect(asked).toEqual([undefined]);
    limits[0]?.();
    await letGo;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // It comes back on the home's version by another way: nothing is left to update now.
    await before.stop();
    at.start({ appVersion: HOME_APP });
    await expect.poll(() => at.view()?.otherVersion).toBeUndefined();
    expect(at.view()?.updateLetGo).toBeUndefined();
  });
});

describe("a computer whose Update now waits on the last save's release there", () => {
  // Review INF-8024: Update now waits for the save its limit let go to be
  // released there first. When that wait passes its own limit, nothing ran
  // that the feed could name: it says saving had not finished, never that work still ran.
  it("says saving its work had not finished when Update now's limit passes before that release, naming no task", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    const at = await world({
      kept: true,
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        // The first save waits on a running task; Update now waits on the release and names none.
        if (!now) waiting(["Fix the footer"]);
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
    const letGo = at.computers.update(at.deviceId);
    await expect.poll(() => at.view()?.updateWork?.tasks).toEqual(["Fix the footer"]);
    limits[0]?.();
    await letGo;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    const now = at.computers.update(at.deviceId, { now: true });
    await expect.poll(() => limits.length).toBe(2);
    limits[1]?.();
    const answered = await now;
    if ("asks" in answered) throw new Error("Update asked a question.");
    expect(asked).toEqual([undefined, true]);
    expect(at.kept()).toBe("the copy it kept");
    const builder = { name: "Mac mini", user: "builder", onThisMac: true };
    expect(at.said.map((event) => event.text).at(-1)).toBe(
      m.devicesUpdateLetGoLimitUnnamed({ device: deviceLabel(builder), minutes: "30" }),
    );
  });
});

describe("a computer added by its address, whose update over Remote Login asks a password", () => {
  // Review INF-8024: Update now is taken at the save, past the questions its
  // update asks first, so the password it asked for is answered with Update now still on.
  it("keeps Update now through the password question, and cuts at the save that follows", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    /** The computers the installer stand-in went on to install, once the pause before it returned. */
    const installed: string[] = [];
    const at = await world({
      kept: true,
      remoteLogin: "sam@mini.local",
      updateByAddress: async (deviceId, question) => {
        if (!question?.password)
          return { asks: "password", address: "sam@mini.local", for: "update", deviceId };
        await question.pause?.(() => {
          throw new Error("That computer is out of reach.");
        });
        installed.push(deviceId);
        const device = at.view();
        if (!device) throw new Error("The computer is not on the list.");
        return device;
      },
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        if (now) return Promise.resolve("saved");
        // Only the first save waits: a retry that lost Update now ends at once, so
        // the test fails on its mode, not on a save left pending past the fixture.
        if (asked.length > 1) return Promise.resolve("withdrawn");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion).toBeDefined();
    const password = "correct horse";

    const letGo = at.computers.update(at.deviceId, { password });
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await letGo;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // Update now asks the password again before anything there stops: its offer stands.
    expect(await at.computers.update(at.deviceId, { now: true })).toMatchObject({
      asks: "password",
    });
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
    // With the password, the update goes ahead there: its pause cuts with no wait,
    // and only then does the installer go on to install.
    const updating = at.computers.update(at.deviceId, { now: true, password });
    try {
      await expect.poll(() => asked).toEqual([undefined, true]);
      const updated = await updating;
      if ("asks" in updated) throw new Error("Update asked a question again.");
      expect(installed).toEqual([at.deviceId]);
      expect(at.view()?.updateLetGo).toBeUndefined();
    } finally {
      // Settled before the fixture closes its database, whichever way it went.
      await updating.catch(() => {});
    }
  });
});

describe("a computer paired over Remote Login whose update its save let go", () => {
  // Review INF-8024: a computer that caught up while its Update now got
  // ready - here, back on the home's version before its save - needs no
  // update, and nothing of its work is cut.
  it("never cuts its work on Update now once it runs the home's version", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    let catchUp: (() => Promise<void>) | undefined;
    const at = await world({
      kept: true,
      remoteLogin: "sam@mini.local",
      schedule,
      updateByAddress: async (_deviceId, options) => {
        await catchUp?.();
        await options?.pause?.(() => {
          throw new Error("That computer is out of reach.");
        });
        return at.view() as DeviceView;
      },
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        if (now) return Promise.resolve("saved");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const before = at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion).toBeDefined();
    const letGo = at.computers.update(at.deviceId);
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await letGo;
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // It comes back on the home's version while Update now gets ready, before its save.
    catchUp = async () => {
      await before.stop();
      at.start({ appVersion: HOME_APP });
      await expect.poll(() => at.work.version(at.deviceId)?.app).toBe(HOME_APP);
    };
    const done = await at.computers.update(at.deviceId, { now: true });
    if ("asks" in done) throw new Error("Update asked a question.");
    expect(done.otherVersion).toBeUndefined();
    // Its save was never asked again, with Update now or without.
    expect(asked).toEqual([undefined]);
    expect(at.view()?.updateLetGo).toBeUndefined();
  });
});

describe("a computer that connects on an older version than the home's", () => {
  // INF-7992's approved plan: an update by itself is let go at its limit,
  // never cut, and its card then says why and offers Update now.
  // The press itself, from the card through Devices to this computer's update with
  // no wait, is tests/browser/devices-tab-let-go-release-card.test.tsx.
  it("whose update by itself passes its save's limit is let go, never cut, and its card offers Update now", async () => {
    const { limits, schedule } = heldLimit();
    const asked: (boolean | undefined)[] = [];
    const at = await world({
      kept: true,
      nudge: true,
      schedule,
      pauseTasks: (_deviceId, { signal, waiting, now }) => {
        asked.push(now);
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    at.start({ appVersion: "0.1.20" });
    await expect.poll(() => limits.length).toBe(1);
    expect(at.nudged.updates).toEqual([at.deviceId]);
    limits[0]?.();
    await expect.poll(() => at.nudged.raised.length).toBe(1);
    expect(asked).toEqual([undefined]);
    expect(at.kept()).toBe("the copy it kept");
    expect(at.nudged.raised[0]?.id).toBe(deviceUpdateCardId(at.deviceId));
    expect(at.nudged.raised[0]?.body).toContain(
      m.devicesUpdateLetGoRow({ tasks: "Fix the footer", minutes: "30" }),
    );
    // Its default is Update now, which opens Devices to update with no wait.
    expect(at.nudged.raised[0]?.actions[0]).toMatchObject({
      label: "Update now",
      default: true,
      effect: { kind: "open", target: "devices", updateNow: at.deviceId },
    });
  });
});

/**
 * An administrator's lock at Stable on the computer (docs/managed-policy.md,
 * "The update channel"): the home refuses to send it an alpha, says why, and
 * touches nothing there; a computer nothing keeps on Stable is updated.
 */
describe("a computer its organization keeps on stable releases", () => {
  const ALPHA = "0.1.30-alpha.2";

  it("is refused this Mac's alpha up front, with the organization's reason, its crew never paused", async () => {
    const asked: string[] = [];
    const at = await world({
      kept: true,
      homeApp: ALPHA,
      keepsStable: (deviceId) => {
        asked.push(deviceId);
        return true;
      },
    });
    at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
    const builder = { name: "Mac mini", user: "builder", onThisMac: true };
    await expect(at.computers.update(at.deviceId)).rejects.toThrow(
      remoteLoginWords.policyStable(deviceLabel(builder), ALPHA).join(" "),
    );
    expect(asked).toEqual([at.deviceId]);
    expect(at.kept()).toBe("the copy it kept");
    expect(at.crew).toEqual([]);
  });

  it("gets this Mac's alpha when nothing keeps it on Stable", async () => {
    const at = await world({ kept: true, homeApp: ALPHA, keepsStable: () => false });
    const before = at.start({ appVersion: "0.1.20" });
    await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
    const updating = at.computers.update(at.deviceId);
    expect(await before.ended).toBe("updated");
    expect(at.kept()).toBe("the home's own copy");
    at.start({ appVersion: ALPHA });
    const updated = await updating;
    if ("asks" in updated) throw new Error("Update asked for a password.");
    expect(updated.otherVersion).toBeUndefined();
  });
});
