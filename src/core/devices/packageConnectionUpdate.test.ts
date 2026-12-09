import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { escapeHtml } from "@shared/cardBodyMarkup";
import type { DeviceGrant, DeviceView } from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { said, saidMark } from "@shared/i18n/said";
import { type RemoteLoginPasswordQuestion, remoteLoginWords } from "@shared/remoteLogin";
import {
  type SystemPackageKind,
  UPDATE_SAVE_LIMIT_MS,
  WORK_PACKAGE_ORDER,
  WORK_PROGRESS_ORDER,
  WORK_RESTART_ORDER,
} from "@shared/workUpdate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  type Account,
  debFile,
  PASSWORD,
  standInSudo,
  userSystemd,
} from "../../../tests/helpers/ubuntuPackage";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import * as packageInstaller from "../helper/packageInstall";
import { installPackageHere, packageKindHere } from "../helper/packageInstall";
import * as platform from "../platform";
import { createManagedPolicy, type ManagedPolicyOwner } from "../policy/managedPolicy";
import { PACKAGE_TYPE_FILE } from "../update/linuxInstall";
import { RemoteLoginRefusedError } from "./remoteLogin";

/**
 * A joined Linux computer that runs Infinitary from its Ubuntu package, with
 * no SSH server there, updated from this Mac over its own connection
 * (docs/devices.md, "Updating a package over the connection"). INF-7875's
 * report: such a computer under WSL stayed on its old version after Update,
 * since only Remote Login could install its package.
 */

// Integration budget (docs/test-cohorts.md): real TLS on loopback, a real
// staging step under a stand-in sudo, and the computer's run started again.
vi.setConfig({ testTimeout: 20_000 });

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  vi.restoreAllMocks();
});

const OLD = "0.1.20";
const LINE =
  "curl -fsSL https://example.invalid/infinitary.deb -o /tmp/i.deb && sudo apt install /tmp/i.deb";
const RPM_LINE =
  "curl -fsSL https://example.invalid/infinitary.rpm -o /tmp/i.rpm && sudo dnf install /tmp/i.rpm";

/** Every file under these folders that holds these bytes. */
function filesHolding(text: string, ...folders: string[]): string[] {
  const found: string[] = [];
  const look = (path: string) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) look(join(path, name));
      return;
    }
    if (stat.isFile() && readFileSync(path).includes(text)) found.push(path);
  };
  for (const folder of folders) look(folder);
  return found;
}

type ByAddress = NonNullable<NonNullable<Parameters<typeof world>[0]>["updateByAddress"]>;

async function ubuntuComputer(
  account: Account,
  options: {
    changes?: readonly string[];
    nudge?: boolean;
    /** A SHA-256 the order names that the deb does not match. */
    named?: string;
    /** What its own resources say it was installed from. */
    packageKind?: SystemPackageKind | null;
    /** Bytes the deb carries beyond its small fixture. */
    extra?: number;
    /** Remote Login reaches it at an address, and updates it there. */
    sshServer?: boolean;
    /** The crew's save there, and the home's timers, in place of the world's. */
    pauseTasks?: NonNullable<Parameters<typeof world>[0]>["pauseTasks"];
    schedule?: NonNullable<Parameters<typeof world>[0]>["schedule"];
    managedPolicy?: ManagedPolicyOwner;
    manual?: boolean;
    letGoMs?: number;
    beforeServiceStatus?: () => Promise<void>;
  } = {},
) {
  vi.spyOn(platform, "hostPlatform").mockReturnValue("linux");
  vi.spyOn(platform, "thisDeviceSystem").mockReturnValue({ system: "linux", chip: "x64" });
  const bytes = debFile(scratchDir("infinitary-package-order-deb-"), options.extra);
  let started: { stop: () => Promise<void>; runOn: (app: string) => unknown } | undefined;
  // Without an SSH server, no Remote Login reaches it. With one, Remote
  // Login installs this Mac's package there (remoteLoginUbuntu.test.ts) and
  // its service starts the new program.
  const updateByAddress = vi.fn<ByAddress>(async (_id, asked) => {
    if (!options.sshServer)
      throw new RemoteLoginRefusedError("unreachable", [
        `Could not reach ${asked?.address}.`,
        "Check that Remote Login is on there, then ask again.",
      ]);
    await started?.stop();
    started?.runOn(HOME_APP);
    return at.view() as DeviceView;
  });
  const at = await world({
    fromAnotherMac: true,
    ...(options.manual ? { background: false } : {}),
    waitMs: 5_000,
    ...(options.nudge ? { nudge: true } : {}),
    updateByAddress,
    ...(options.pauseTasks ? { pauseTasks: options.pauseTasks } : {}),
    ...(options.schedule ? { schedule: options.schedule } : {}),
    deb: {
      bytes,
      lines: { deb: LINE, rpm: RPM_LINE },
      ...(options.named ? { named: options.named } : {}),
    },
  });
  const there = standInSudo(account);
  const manager = userSystemd(at.dataDir, at.appData);
  if (!("systemctl" in manager)) throw new Error("Expected systemd.");
  const background = {
    ...manager,
    systemctl: async (args: readonly string[]) => {
      if (args.includes("show")) await options.beforeServiceStatus?.();
      return manager.systemctl(args);
    },
  };
  const runOn = (app: string) =>
    at.start(
      {
        appVersion: app,
        systemPackage: true,
        packageKind: options.packageKind === undefined ? "deb" : options.packageKind,
        sudo: there.sudo,
        installedWorker: !options.manual,
        ...(options.letGoMs ? { letGoMs: options.letGoMs } : {}),
        ...(options.managedPolicy ? { managedPolicy: options.managedPolicy } : {}),
        ...(options.changes ? { changes: options.changes } : {}),
      },
      background,
    );
  const run = runOn(OLD);
  started = { stop: async () => run.stop(), runOn };
  await expect.poll(() => run.state().contact).toBe("in-reach");
  await expect.poll(() => at.view()?.otherVersion?.updateBy).toBe("connection");
  return { at, there, bytes, run, runOn, updateByAddress };
}

describe("a joined Ubuntu package computer with no SSH server", () => {
  // The approved remote switch ends an unaccepted request, not the local work a committed install owes.
  it.each(["committed package", "pending restart"])(
    "preserves the shutdown boundary for a %s",
    async (operation) => {
      const policyDir = scratchDir("infinitary-package-status-policy-");
      const owner = await createManagedPolicy({ standIns: { policyDir } });
      stops.push(() => owner.stop());
      const status = deferred<void>();
      const release = deferred<void>();
      let hold = false;
      const { at, there, bytes, run } = await ubuntuComputer("password", {
        managedPolicy: owner,
        beforeServiceStatus: async () => {
          if (!hold) return;
          status.resolve();
          await release.promise;
        },
      });
      hold = true;
      const packageInstall = operation === "committed package";
      if (!packageInstall) owner.subscribe(() => release.resolve());
      const order = packageInstall
        ? at.work.ask(
            at.deviceId,
            WORK_PACKAGE_ORDER,
            [
              {
                password: PASSWORD,
                size: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              },
            ],
            { anyVersion: true, secret: true },
          )
        : at.work.ask(at.deviceId, WORK_RESTART_ORDER, [], { anyVersion: true });
      const answered = order.catch(() => undefined);
      try {
        await status.promise;
        expect(there.installed()).toEqual(packageInstall ? bytes : null);
        writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
        await owner.refresh();
        expect(await run.ended).toBe(packageInstall ? "updated" : "policy-stopped");
      } finally {
        release.resolve();
        await answered;
      }
    },
  );

  it("does not restart the worker for a refused install when policy later restricts access", async () => {
    const policyDir = scratchDir("infinitary-package-refusal-");
    const owner = await createManagedPolicy({ standIns: { policyDir } });
    stops.push(() => owner.stop());
    const { at, bytes, run, there } = await ubuntuComputer("password", { managedPolicy: owner });
    // The staged download verifies; only the installer's private copy differs.
    writeFileSync(
      join(dirname(there.sudo), "bin", "cp"),
      '#!/bin/sh\n[ "$1" = -- ] || exit 1\nprintf changed > "$3"\n',
      { mode: 0o700 },
    );
    await expect(
      at.work.ask(
        at.deviceId,
        WORK_PACKAGE_ORDER,
        [
          {
            password: PASSWORD,
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
        { anyVersion: true, secret: true },
      ),
    ).resolves.toEqual({ failed: "mismatch" });
    writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
    await owner.refresh();
    await expect(run.ended).resolves.toBe("policy-stopped");
    expect(there.installed()).toBeNull();
  });

  it("retires an installed worker when policy stops an install whose result has not arrived", async () => {
    const policyDir = scratchDir("infinitary-package-interruption-");
    const owner = await createManagedPolicy({ standIns: { policyDir } });
    stops.push(() => owner.stop());
    const installed = deferred<void>();
    const release = deferred<void>();
    const localInstall = packageInstaller.installPackageHere;
    const install = vi
      .spyOn(packageInstaller, "installPackageHere")
      .mockImplementation(async (options) => {
        const result = await localInstall(options);
        if (!("installed" in result)) return result;
        installed.resolve();
        await release.promise;
        return result;
      });
    try {
      const { at, bytes, run, there } = await ubuntuComputer("password", {
        managedPolicy: owner,
        letGoMs: 100,
      });
      const answer = at.work
        .ask(
          at.deviceId,
          WORK_PACKAGE_ORDER,
          [
            {
              password: PASSWORD,
              size: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          ],
          { anyVersion: true, secret: true },
        )
        .catch(() => undefined);
      await installed.promise;
      expect(there.installed()).toEqual(bytes);
      writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
      await owner.refresh();
      expect(await run.ended).toBe("package-install-interrupted");
      await answer;
    } finally {
      release.resolve();
      install.mockRestore();
    }
  });

  it("leaves a manual Ubuntu package worker running when nothing will restart it", async () => {
    const { at, bytes, run, there } = await ubuntuComputer("password", { manual: true });
    const answer = at.work.ask(
      at.deviceId,
      WORK_PACKAGE_ORDER,
      [
        {
          password: PASSWORD,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
      { anyVersion: true, secret: true },
    );
    expect(await Promise.race([answer, run.ended])).toEqual({ restarts: false });
    expect(there.installed()).toEqual(bytes);
    await run.stop();
    expect(await run.ended).toBe("stopped");
  });

  it("asks its account's password before anything is saved, then installs this Mac's package over the connection and comes back on this Mac's version", async () => {
    const { at, there, bytes, run, runOn, updateByAddress } = await ubuntuComputer("password");
    expect(at.view()?.packageOrder).toBe(true);

    const asked = await at.computers.update(at.deviceId, {
      packageFallback: true,
      connection: true,
    });
    expect(asked).toEqual({
      asks: "password",
      address: "Mac mini",
      for: "update",
      deviceId: at.deviceId,
      connection: true,
    });
    expect(at.crew).toEqual([]);
    expect(there.asked()).toBe("");

    // Its service starts the new program once the old run ends.
    void run.ended.then(() => runOn(HOME_APP));
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect(answer).resolves.toMatchObject({ id: at.deviceId });
    expect(at.work.version(at.deviceId)?.app).toBe(HOME_APP);
    expect(there.installed()).toEqual(bytes);
    expect(at.crew).toEqual([`paused ${at.deviceId}`, `resumed ${at.deviceId}`]);
    expect(updateByAddress).not.toHaveBeenCalled();

    // The password lives only in that call: no feed line, list, note, run line or file holds it.
    const said = JSON.stringify([at.said, at.notes(), at.lines, at.pushed]);
    expect(said).not.toContain(PASSWORD);
    expect(filesHolding(PASSWORD, at.dataDir, at.appData, at.userData)).toEqual([]);
  });

  // INF-7992's approved plan: an update's save is let go at 30 minutes on every
  // route a computer is updated by, and only then Update now updates it with no wait.
  it("lets the update go when its save passes 30 minutes, installs nothing, and Update now then installs with no wait", async () => {
    const limits: (() => void)[] = [];
    const saves: (boolean | undefined)[] = [];
    const { at, there, bytes, run, runOn } = await ubuntuComputer("password", {
      schedule: (ms, fire) => {
        if (ms !== UPDATE_SAVE_LIMIT_MS) {
          const timer = setTimeout(fire, ms);
          return () => clearTimeout(timer);
        }
        limits.push(fire);
        return () => {};
      },
      pauseTasks: async (_deviceId, { signal, waiting, now }) => {
        saves.push(now);
        if (now) return "saved";
        if (saves.length > 1) throw new Error("Update now asked the crew to save with a wait");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const asked = { password: PASSWORD, packageFallback: true, connection: true } as const;

    const first = at.computers.update(at.deviceId, asked);
    await expect.poll(() => limits.length).toBe(1);
    await expect.poll(() => at.view()?.updateWork?.tasks).toEqual(["Fix the footer"]);
    limits[0]?.();
    await expect(first).resolves.toMatchObject({ id: at.deviceId });
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
    expect(saves).toEqual([undefined]);
    expect(there.installed()).toBeNull();
    expect(at.work.version(at.deviceId)?.app).toBe(OLD);

    void run.ended.then(() => runOn(HOME_APP));
    await expect(at.computers.update(at.deviceId, { ...asked, now: true })).resolves.toMatchObject({
      id: at.deviceId,
    });
    expect(saves).toEqual([undefined, true]);
    expect(there.installed()).toEqual(bytes);
    expect(at.work.version(at.deviceId)?.app).toBe(HOME_APP);
    expect(at.view()?.updateLetGo).toBeUndefined();
  });

  // Review INF-8139: Update now stays a cut with no wait through the password
  // Devices asks again - one sudo did not take, then one asked after a drop
  // left the computer on its old version - as Devices answers each with `now`.
  it("keeps Update now's cut with no wait through a password sudo did not take and one asked after a drop, then installs", async () => {
    const limits: (() => void)[] = [];
    const saves: (boolean | undefined)[] = [];
    const { at, there, bytes, run, runOn } = await ubuntuComputer("held", {
      schedule: (ms, fire) => {
        if (ms !== UPDATE_SAVE_LIMIT_MS) {
          const timer = setTimeout(fire, ms);
          return () => clearTimeout(timer);
        }
        limits.push(fire);
        return () => {};
      },
      pauseTasks: async (_deviceId, { signal, waiting, now }) => {
        saves.push(now);
        if (now) return "saved";
        if (saves.length > 1) throw new Error("Update now asked the crew to save with a wait");
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const sent = vi.spyOn(at.work, "ask");
    const orders = () =>
      sent.mock.calls.filter(([, order]) => order === "inf:package:install").length;
    // What Devices sends for each answer to this route's password question
    // (DevicesTab's onPassword), with what the question it answers named.
    let continues: string | undefined;
    const answer = async (password: string, now?: true) => {
      const answered = await at.computers.update(at.deviceId, {
        password,
        packageFallback: true,
        connection: true,
        ...(now ? { now } : {}),
        ...(continues ? { continues } : {}),
      });
      continues = (answered as RemoteLoginPasswordQuestion).continues;
      return answered;
    };

    const first = answer(PASSWORD);
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await expect(first).resolves.toMatchObject({ id: at.deviceId });
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });
    expect(orders()).toBe(0);

    await expect(answer("not the password", true)).resolves.toMatchObject({
      asks: "password",
      wrong: true,
    });
    expect(saves).toEqual([undefined, true]);

    const held = answer(PASSWORD, true);
    await expect.poll(() => saves.length).toBe(3);
    expect(saves).toEqual([undefined, true, true]);
    await expect.poll(() => there.holding()).toBe(true);
    await at.drop();
    await expect(held).resolves.toMatchObject({ asks: "password", connection: true });
    there.release();
    expect(there.installed()).toBeNull();
    // Answered while the held install still runs there, the computer would say it is updating.
    await expect
      .poll(async () => {
        const progress = await at.work.ask(at.deviceId, WORK_PROGRESS_ORDER, [], {
          anyVersion: true,
        });
        return (progress as { state: string }).state;
      })
      .toBe("idle");

    void run.ended.then(() => runOn(HOME_APP));
    await expect(answer(PASSWORD, true)).resolves.toMatchObject({ id: at.deviceId });
    expect(saves).toEqual([undefined, true, true, true]);
    expect(orders()).toBe(3);
    expect(there.installed()).toEqual(bytes);
    expect(at.work.version(at.deviceId)?.app).toBe(HOME_APP);
  });

  // Review INF-8139: the cut kept for a password asked again is that answer's
  // alone. Update now by another route there, past the abandoned question,
  // saves as Update does, and so does the package route's answer after it.
  it("keeps a password question's cut for its own answer alone, never for Update now by another route", async () => {
    const limits: (() => void)[] = [];
    const saves: (boolean | undefined)[] = [];
    const { at, there, run, runOn, updateByAddress } = await ubuntuComputer("password", {
      schedule: (ms, fire) => {
        if (ms !== UPDATE_SAVE_LIMIT_MS) {
          const timer = setTimeout(fire, ms);
          return () => clearTimeout(timer);
        }
        limits.push(fire);
        return () => {};
      },
      pauseTasks: async (_deviceId, { signal, waiting, now }) => {
        saves.push(now);
        if (saves.length > 1) return "saved";
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    let continues: string | undefined;
    const answer = async (password: string, now?: true) => {
      const answered = await at.computers.update(at.deviceId, {
        password,
        packageFallback: true,
        connection: true,
        ...(now ? { now } : {}),
        ...(continues ? { continues } : {}),
      });
      continues = (answered as RemoteLoginPasswordQuestion).continues;
      return answered;
    };
    const first = answer(PASSWORD);
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await expect(first).resolves.toMatchObject({ id: at.deviceId });
    await expect(answer("not the password", true)).resolves.toMatchObject({ wrong: true });
    expect(saves).toEqual([undefined, true]);

    // The question is left unanswered; Update now goes by the computer's address instead.
    updateByAddress.mockImplementationOnce(async (_id, asked) => {
      await asked?.pause?.(() => {
        throw new Error("That computer is out of reach.");
      });
      throw new RemoteLoginRefusedError("unreachable", [
        "Could not reach sam@ubuntu.local.",
        "Choose another address.",
      ]);
    });
    await expect(
      at.computers.update(at.deviceId, { address: "sam@ubuntu.local", now: true }),
    ).rejects.toThrow("Could not reach sam@ubuntu.local.");
    expect(saves).toEqual([undefined, true, undefined]);

    void run.ended.then(() => runOn(HOME_APP));
    await expect(answer(PASSWORD, true)).resolves.toMatchObject({ id: at.deviceId });
    expect(saves).toEqual([undefined, true, undefined, undefined]);
    expect(there.installed()).not.toBeNull();
  });

  // Review INF-8139: the kept cut is redeemed only by the answer to the
  // question that kept it - not by another window's answer to a question
  // asked before, nor by an answer to a question that save dropped.
  it("keeps a password question's cut from another answer by the same route", async () => {
    const limits: (() => void)[] = [];
    const saves: (boolean | undefined)[] = [];
    const { at } = await ubuntuComputer("password", {
      schedule: (ms, fire) => {
        if (ms !== UPDATE_SAVE_LIMIT_MS) {
          const timer = setTimeout(fire, ms);
          return () => clearTimeout(timer);
        }
        limits.push(fire);
        return () => {};
      },
      pauseTasks: async (_deviceId, { signal, waiting, now }) => {
        saves.push(now);
        if (saves.length > 1) return "saved";
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const answer = async (continues?: string) =>
      (await at.computers.update(at.deviceId, {
        password: "not the password",
        packageFallback: true,
        connection: true,
        now: true,
        ...(continues ? { continues } : {}),
      })) as RemoteLoginPasswordQuestion;
    const first = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await expect(first).resolves.toMatchObject({ id: at.deviceId });

    const asked = await answer();
    expect(asked).toMatchObject({ wrong: true, continues: expect.any(String) });
    const again = await answer(asked.continues);
    expect(saves).toEqual([undefined, true, true]);
    expect(again.continues).toEqual(expect.any(String));
    expect(again.continues).not.toBe(asked.continues);

    // Another window answers the question it was asked before the cut.
    const other = await answer();
    expect(saves).toEqual([undefined, true, true, undefined]);
    // Asked again past a save that cut nothing, it is named all the same, and carries no cut.
    expect(other).toMatchObject({ wrong: true, continues: expect.any(String) });

    // The question that other answer's save dropped no longer cuts either.
    await answer(again.continues);
    expect(saves).toEqual([undefined, true, true, undefined, undefined]);
  });

  // Review INF-8139: a let-go since a question was asked again is no one's
  // click yet - that question's late answer saves as Update does and leaves
  // it offered, and only a fresh Update now cuts for it.
  it("leaves a let-go since a password was asked again to a fresh Update now, not that question's answer", async () => {
    const limits: (() => void)[] = [];
    const saves: (boolean | undefined)[] = [];
    const { at } = await ubuntuComputer("password", {
      schedule: (ms, fire) => {
        if (ms !== UPDATE_SAVE_LIMIT_MS) {
          const timer = setTimeout(fire, ms);
          return () => clearTimeout(timer);
        }
        limits.push(fire);
        return () => {};
      },
      pauseTasks: async (_deviceId, { signal, waiting, now }) => {
        saves.push(now);
        // The first Update and another window's Update wait on running work.
        if (saves.length !== 1 && saves.length !== 3) return "saved";
        return new Promise((resolve) => {
          waiting(["Fix the footer"]);
          signal.addEventListener("abort", () => resolve("withdrawn"), { once: true });
        });
      },
    });
    const update = async (now?: true, continues?: string) =>
      (await at.computers.update(at.deviceId, {
        password: "not the password",
        packageFallback: true,
        connection: true,
        ...(now ? { now } : {}),
        ...(continues ? { continues } : {}),
      })) as RemoteLoginPasswordQuestion;
    const first = update();
    await expect.poll(() => limits.length).toBe(1);
    limits[0]?.();
    await expect(first).resolves.toMatchObject({ id: at.deviceId });
    const asked = await update(true);
    expect(asked).toMatchObject({ wrong: true, continues: expect.any(String) });

    // Meanwhile another window's Update waits, and is let go at its limit.
    const other = update();
    await expect.poll(() => saves.length).toBe(3);
    limits.at(-1)?.();
    await expect(other).resolves.toMatchObject({ id: at.deviceId });
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // The question asked before is answered late: it saves as Update does.
    const late = await update(true, asked.continues);
    expect(late).toMatchObject({ wrong: true, continues: expect.any(String) });
    expect(saves).toEqual([undefined, true, undefined, undefined]);
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // The question that answer was asked again is answered with Devices' now too: it still waits.
    await expect(update(true, late.continues)).resolves.toMatchObject({ wrong: true });
    expect(saves).toEqual([undefined, true, undefined, undefined, undefined]);
    expect(at.view()?.updateLetGo).toEqual({ tasks: ["Fix the footer"] });

    // Update now pressed on that let-go cuts.
    await update(true);
    expect(saves).toEqual([undefined, true, undefined, undefined, undefined, true]);
  });

  it("asks the password again when sudo did not take it, and installs nothing", async () => {
    const { at, there } = await ubuntuComputer("password");
    const answer = await at.computers.update(at.deviceId, {
      password: "not the password",
      packageFallback: true,
      connection: true,
    });
    expect((answer as RemoteLoginPasswordQuestion).asks).toBe("password");
    expect((answer as RemoteLoginPasswordQuestion).wrong).toBe(true);
    expect(there.installed()).toBeNull();
    expect(at.work.version(at.deviceId)?.app).toBe(OLD);
    expect(at.crew).toEqual([`paused ${at.deviceId}`, `resumed ${at.deviceId}`]);
  });

  it("asks the password again when the connection drops before the answer, and never sends the order again", async () => {
    const { at, there } = await ubuntuComputer("held");
    const sent = vi.spyOn(at.work, "ask");
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect.poll(() => there.asked()).not.toBe("");
    await at.drop();
    await expect(answer).resolves.toMatchObject({ asks: "password", connection: true });
    there.release();
    const orders = sent.mock.calls.filter(([, order]) => order === "inf:package:install");
    expect(orders).toHaveLength(1);
    expect(there.installed()).toBeNull();
    expect(at.work.version(at.deviceId)?.app).toBe(OLD);
  });

  // The review of the package install order: under an account sudo asks no
  // password of, the password must never reach root's step's input.
  it("never writes the password to root's step when sudo asks none, and still installs", async () => {
    const { at, there, bytes, run, runOn } = await ubuntuComputer("no-password");
    void run.ended.then(() => runOn(HOME_APP));
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect(answer).resolves.toMatchObject({ id: at.deviceId });
    expect(there.installed()).toEqual(bytes);
    expect(there.input()?.includes(bytes)).toBe(true);
    expect(there.input()?.includes(PASSWORD)).toBe(false);
  });

  // The review of the package install order: root's step that reads the
  // deb more slowly than the home sends it holds the transfer back, and
  // still receives the deb whole.
  it("installs the deb whole when root's step reads it more slowly than this Mac sends it", async () => {
    const { at, there, bytes, run, runOn } = await ubuntuComputer("slow-reader", {
      extra: 4 * 1024 * 1024,
    });
    void run.ended.then(() => runOn(HOME_APP));
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect(answer).resolves.toMatchObject({ id: at.deviceId });
    expect(there.installed()?.equals(bytes)).toBe(true);
  });

  it("refuses an account that cannot install software with the line for someone who can", async () => {
    const { at, there } = await ubuntuComputer("not-a-sudoer");
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    await expect(answer).rejects.toThrow(m.devicesPackageAdminLine({ line: LINE }));
    await expect(answer).rejects.toThrow(m.devicesPackageCannotInstall({ device: "Mac mini" }));
    expect(there.installed()).toBeNull();
    expect(at.work.version(at.deviceId)?.app).toBe(OLD);
  });

  it("leaves an older computer to Remote Login, and with none reaching it names the line that updates it there", async () => {
    const { at, there } = await ubuntuComputer("password", {
      changes: CONTRACT_CHANGES.names.filter((name) => name !== "package-install-order"),
      // A hello older than the change names no package kind.
      packageKind: null,
    });
    expect(at.view()?.packageOrder).toBeUndefined();
    await expect.poll(() => at.view()?.packageLine).toBe(LINE);
    // Its older hello names no package kind, so the line is marked as Ubuntu's guess.
    expect(at.view()?.packageLineUbuntu).toBe(true);
    const answer = await at.computers.update(at.deviceId, {
      packageFallback: true,
      connection: true,
    });
    // The answer carries its own Ubuntu guess beside its line, as the row does.
    expect(answer).toMatchObject({ asks: "package-address", line: LINE, lineUbuntu: true });
    expect(there.asked()).toBe("");
  });

  it("leaves an older computer that Remote Login reaches to Remote Login, which updates it", async () => {
    const { at, there } = await ubuntuComputer("password", {
      changes: CONTRACT_CHANGES.names.filter((name) => name !== "package-install-order"),
      // A hello older than the change names no package kind.
      packageKind: null,
      sshServer: true,
    });
    const sent = vi.spyOn(at.work, "ask");
    const answer = await at.computers.update(at.deviceId, { address: "sam@192.0.2.10" });
    expect(answer).toMatchObject({ id: at.deviceId });
    await expect.poll(() => at.work.version(at.deviceId)?.app).toBe(HOME_APP);
    expect(sent.mock.calls.filter(([, order]) => order === WORK_PACKAGE_ORDER)).toEqual([]);
    expect(there.asked()).toBe("");
  });

  it("names the line for an rpm package on a computer that runs Infinitary from one, and sends it no order", async () => {
    const { at, there } = await ubuntuComputer("password", { packageKind: "rpm" });
    expect(at.view()?.packageOrder).toBeUndefined();
    await expect.poll(() => at.view()?.packageLine).toBe(RPM_LINE);
    expect(at.view()?.packageLineUbuntu).toBeUndefined();
    const answer = await at.computers.update(at.deviceId, {
      packageFallback: true,
      connection: true,
    });
    expect(answer).toEqual({ asks: "package-address", line: RPM_LINE });
    expect(there.asked()).toBe("");
  });

  // The review of the package install order: a computer whose hello lists the
  // order but names no package kind gets no guessed line, in its row or its
  // address question alike.
  it("names no line for a computer whose hello lists the order but names no package kind", async () => {
    const { at } = await ubuntuComputer("password", { packageKind: null });
    expect(at.view()?.packageLine).toBeUndefined();
    const answer = await at.computers.update(at.deviceId, {
      packageFallback: true,
      connection: true,
    });
    expect(answer).toEqual({ asks: "package-address" });
  });

  it("refuses a package that does not match the SHA-256 the order named, and installs nothing", async () => {
    const { at, there } = await ubuntuComputer("password", { named: "0".repeat(64) });
    const answer = at.computers.update(at.deviceId, {
      password: PASSWORD,
      packageFallback: true,
      connection: true,
    });
    const [unverified] = remoteLoginWords.refused("build-unverified", {
      address: "Mac mini",
      name: "Mac mini",
      doing: "update",
    });
    await expect(answer).rejects.toThrow(unverified);
    expect(there.asked()).not.toBe("");
    expect(there.installed()).toBeNull();
    expect(at.work.version(at.deviceId)?.app).toBe(OLD);
  });

  it("starts no sudo for an order sent to a run that is not from the Ubuntu package", async () => {
    const { at, there, bytes } = await ubuntuComputer("password", { packageKind: null });
    expect(at.view()?.packageOrder).toBeUndefined();
    const answer = await at.work.ask(
      at.deviceId,
      WORK_PACKAGE_ORDER,
      [{ password: PASSWORD, size: bytes.length, sha256: "0".repeat(64) }],
      { anyVersion: true, secret: true },
    );
    expect(answer).toEqual({ failed: "install" });
    expect(there.asked()).toBe("");
  });

  it("names the line that updates an older computer there on its card, when nothing reaches it", async () => {
    const { at } = await ubuntuComputer("password", {
      changes: CONTRACT_CHANGES.names.filter((name) => name !== "package-install-order"),
      // A hello older than the change names no package kind.
      packageKind: null,
      nudge: true,
    });
    await expect.poll(() => at.view()?.packageLine).toBe(LINE);
    // The card's words are HTML, so the line's `&&` reads `&amp;&amp;` there.
    const shown = escapeHtml(LINE);
    await expect.poll(() => at.nudged.raised.some((card) => card.body.includes(shown))).toBe(true);
    // Update it opens that computer's row, which asks its address with the line and Copy (DevicesTab.test.tsx).
    const card = at.nudged.raised.find((raised) => raised.body.includes(shown));
    // Its older hello names no package kind, so the card says the line is for Ubuntu's.
    expect(card?.body).toContain(saidMark(said("devicesPackageLineUbuntu")));
    expect(card?.actions.find((action) => action.default)?.effect).toEqual({
      kind: "open",
      target: "devices",
      update: at.deviceId,
    });
  });

  it("is never updated by itself, which raises the card naming its password over the connection", async () => {
    const { at, there } = await ubuntuComputer("password", { nudge: true });
    await expect.poll(() => at.nudged.raised.length).toBe(1);
    expect(at.nudged.updates).toEqual([]);
    expect(at.nudged.raised[0]?.body).toContain(m.devicesPackageOrderCard());
    expect(at.crew).toEqual([]);
    expect(there.asked()).toBe("");
  });
});

describe("the computer's own side of the package install order", () => {
  it("reads which package it runs from the file its package keeps in its resources", () => {
    const resources = scratchDir("infinitary-package-kind-");
    expect(packageKindHere(resources)).toBeNull();
    writeFileSync(join(resources, PACKAGE_TYPE_FILE), "deb\n");
    expect(packageKindHere(resources)).toBe("deb");
  });

  it("zeroes the password's bytes once they are on sudo's input, before root's step ends", async () => {
    const there = standInSudo("held");
    const password = Buffer.from(PASSWORD, "utf8");
    const installing = installPackageHere({
      dataDir: scratchDir("infinitary-package-zeroed-"),
      grant: {} as DeviceGrant,
      order: { size: 10, sha256: "0".repeat(64) },
      password,
      sudo: there.sudo,
    });
    await expect.poll(() => there.asked()).not.toBe("");
    // Well before the held step lets go by itself, ten seconds in.
    await expect.poll(() => password.every((byte) => byte === 0), { timeout: 2_000 }).toBe(true);
    there.release();
    await expect(installing).resolves.toEqual({ failed: "fetch" });
  });
});
