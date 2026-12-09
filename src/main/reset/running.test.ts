import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { asAView } from "@core/askedFromAView";
import type { CoreServices } from "@core/coreServices";
import { claimLink } from "@core/devices/dial";
import { JoinedHome } from "@core/devices/joinedHome";
import type { CoreDispatch } from "@core/dispatcher";
import { resetHandlers } from "@core/dispatcher/resetHandlers";
import { readResetMark } from "@core/reset/mark";
import { describe, expect, it } from "vitest";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { ANOTHER_USER, home } from "../../../tests/helpers/connectionHome";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type RunningResetSeams, runReset } from "./running";
import { leaveWorkHome } from "./workHome";

/**
 * Reset Infinitary once confirmed (docs/reset.md, "Before it quits"): the
 * captain's ask that it goes back to how it was just installed "no matter
 * what", so no step that fails or hangs stops the mark that asks the next
 * start to wipe the folder.
 */

function seams(overrides: Partial<RunningResetSeams> = {}) {
  const dataDir = join(scratchDir("inf-reset-running-"), "Infinitary");
  mkdirSync(dataDir);
  const steps: string[] = [];
  const base: RunningResetSeams = {
    dataDir,
    atStart: [],
    confirm: async () => true,
    prepare: async () => steps.push("prepare"),
    stopFirstMate: async () => {
      steps.push(existsSync(`${dataDir}.reset`) ? "stop after mark" : "stop before mark");
    },
    endLeftovers: async () => steps.push("end leftovers"),
    restart: () => {
      steps.push("restart");
    },
    within: (work) => work,
  };
  return { steps, dataDir, seams: { ...base, ...overrides } };
}

describe("running a reset", () => {
  it("undoes the first mate's side, writes the mark, stops, ends leftovers, then restarts", async () => {
    const { steps, dataDir, seams: s } = seams();
    expect(await runReset(s)).toEqual({ outcome: "restarting" });
    expect(steps).toEqual(["prepare", "stop after mark", "end leftovers", "restart"]);
    expect(readResetMark(dataDir)).toMatchObject({ stage: "asked", outside: [] });
    // The folder itself stays for the next start, which this start still holds.
    expect(existsSync(dataDir)).toBe(true);
  });

  it("keeps the wipe unarmed until the managed worker's local retirement finishes", async () => {
    const { dataDir, steps, seams: s } = seams();
    let retired = false;
    s.finishWorker = async () => retired;

    expect(await runReset(s)).toEqual({ outcome: "unfinished" });
    expect(readResetMark(dataDir)).toBeUndefined();
    expect(steps).toEqual([]);

    retired = true;
    expect(await runReset(s)).toEqual({ outcome: "restarting" });
    expect(steps).toEqual(["prepare", "stop after mark", "end leftovers", "restart"]);
    expect(readResetMark(dataDir)).toMatchObject({ stage: "asked" });
  });

  it("changes nothing when the system's own confirmation is not given", async () => {
    for (const confirm of [async () => false, () => Promise.reject(new Error("no prompt"))]) {
      const cleared: string[] = [];
      const {
        steps,
        dataDir,
        seams: s,
      } = seams({
        confirm,
        clear: {
          "password-store": async () => {
            cleared.push("password-store");
            return true;
          },
        },
      });
      expect(await runReset(s)).toEqual({ outcome: "kept" });
      expect(steps).toEqual([]);
      expect(cleared).toEqual([]);
      expect(existsSync(`${dataDir}.reset`)).toBe(false);
    }
  });

  // docs/reset.md: a controller asks only after confirmation and local retirement,
  // and arms its own wipe only after the home commits.
  it("does not ask the home to reset before local cleanup or arm the wipe before acknowledgment", async () => {
    const cases = [
      [false, false, false, "kept", []],
      [false, false, true, "kept", []],
      [false, true, false, "kept", []],
      [false, true, true, "kept", []],
      [true, false, false, "unfinished", ["finish worker"]],
      [true, false, true, "unfinished", ["finish worker"]],
      [true, true, false, "unreached", ["finish worker", "ask home"]],
      [
        true,
        true,
        true,
        "restarting",
        ["finish worker", "ask home", "prepare", "stop after mark", "end leftovers", "restart"],
      ],
    ] as const;
    for (const [confirmed, retired, acknowledged, outcome, order] of cases) {
      const { steps, dataDir, seams: s } = seams({ confirm: async () => confirmed });
      s.finishWorker = async () => {
        steps.push("finish worker");
        return retired;
      };
      s.askHome = async () => {
        steps.push("ask home");
        expect(readResetMark(dataDir)).toBeUndefined();
        return acknowledged;
      };
      await expect(runReset(s)).resolves.toEqual({ outcome });
      expect(steps).toEqual(order);
      if (outcome === "restarting")
        expect(readResetMark(dataDir)).toMatchObject({ stage: "asked" });
      else expect(readResetMark(dataDir)).toBeUndefined();
    }
  });

  it("acknowledges the controlling computer after the wipe mark and before stopping the connection", async () => {
    const { steps, dataDir, seams: s } = seams();
    s.finishWorker = async () => {
      steps.push("finish worker");
      return true;
    };
    s.committed = async () => {
      expect(readResetMark(dataDir)).toMatchObject({ stage: "asked" });
      steps.push("acknowledge");
    };
    await expect(runReset(s)).resolves.toEqual({ outcome: "restarting" });
    expect(steps).toEqual([
      "finish worker",
      "prepare",
      "acknowledge",
      "stop after mark",
      "end leftovers",
      "restart",
    ]);
  });

  it("changes nothing on this computer when the first mate it controls did not answer", async () => {
    const { steps, dataDir, seams: s } = seams({ askHome: async () => false });
    expect(await runReset(s)).toEqual({ outcome: "unreached" });
    expect(steps).toEqual([]);
    expect(existsSync(`${dataDir}.reset`)).toBe(false);
  });

  it("does not authorize a local wipe when the home reply is lost after dispatch", async () => {
    const {
      steps,
      dataDir,
      seams: s,
    } = seams({
      askHome: async () => {
        throw new Error("Connection closed before reply");
      },
    });
    await expect(runReset(s)).resolves.toEqual({ outcome: "unfinished" });
    expect(steps).toEqual([]);
    expect(readResetMark(dataDir)).toBeUndefined();
  });

  it.each([false, true])(
    "commits both resets only if the shared controller receives the home reply (lost: %s)",
    async (lost) => {
      const controller = seams();
      const host = seams();
      let handlers!: ReturnType<typeof resetHandlers>;
      const at = await home({
        dispatch: (async (channel, _args, actor) => {
          if (channel !== "inf:home-reset:start" || actor?.kind !== "captain" || !actor.view)
            throw new Error(`Unexpected request: ${channel}`);
          return asAView(() => handlers["inf:home-reset:start"](), { view: actor.view });
        }) as CoreDispatch,
      });
      const link = at.pairing.invite({ kind: "mac", at: at.at }, { locality: "elsewhere" }).link;
      await at.connection.settled();
      const grant = await claimLink(link, {
        kind: "mac",
        name: "Studio",
        system: "macos",
        user: ANOTHER_USER,
      });
      new JoinedHome(controller.dataDir, () => {}).join(grant, 0);
      const client = await connectClient(grant, { as: "view" });
      const homeDone = deferred<void>();
      const connected = deferred<void>();
      handlers = resetHandlers({ devices: at.pairing } as unknown as CoreServices, {
        resetForController: async (afterReply) => {
          void runReset({
            ...host.seams,
            committed: async () => {
              expect(readResetMark(host.dataDir)).toMatchObject({ stage: "asked" });
              expect(readResetMark(controller.dataDir)).toBeUndefined();
              if (lost) await client.close();
              connected.resolve();
              await afterReply();
            },
          }).then(() => homeDone.resolve(), homeDone.reject);
          await Promise.race([connected.promise, homeDone.promise]);
        },
      });
      const result = await runReset({
        ...controller.seams,
        finishWorker: () =>
          leaveWorkHome({ dataDir: controller.dataDir, background: null, keepPairing: grant }),
        askHome: () =>
          Promise.race([
            client.invoke("inf:home-reset:start", []).then(({ ok }) => ok),
            client.closed.then(() => {
              throw new Error("Connection closed before reply");
            }),
          ]),
      });
      expect(result.outcome).toBe(lost ? "unfinished" : "restarting");
      await homeDone.promise;
      expect(host.steps).toContain("restart");
      expect(controller.steps.includes("restart")).toBe(!lost);
      expect(existsSync(`${controller.dataDir}.reset`)).toBe(!lost);
      expect(new JoinedHome(controller.dataDir, () => {}).readStrict()?.grant.deviceId).toBe(
        grant.deviceId,
      );
    },
  );

  it("leaves each kind it could not clear now, and each start-only kind, on the mark", async () => {
    const cleared: string[] = [];
    const { dataDir, seams: s } = seams({
      atStart: ["app-files"],
      clear: {
        "password-store": async () => false,
        "start-entries": async () => {
          cleared.push("start-entries");
          return true;
        },
      },
    });
    await runReset(s);
    expect(cleared).toEqual(["start-entries"]);
    expect(readResetMark(dataDir)?.outside).toEqual(["password-store", "app-files"]);
  });

  it("has the mark naming every kind still to clear before a clearer runs, which may end this program", async () => {
    const marked: string[][] = [];
    const { dataDir, seams: s } = seams({
      atStart: ["app-files"],
      clear: {
        "start-entries": async () => {
          marked.push([...(readResetMark(dataDir)?.outside ?? [])].sort());
          return true;
        },
      },
    });
    await runReset(s);
    expect(marked).toEqual([["app-files", "start-entries"]]);
    expect(readResetMark(dataDir)?.outside).toEqual(["app-files"]);
  });

  it("goes on when the first mate's side fails, hangs or a clearer throws", async () => {
    const {
      steps,
      dataDir,
      seams: s,
    } = seams({
      prepare: () => Promise.reject(new Error("first mate gone")),
      clear: { "password-store": () => Promise.reject(new Error("store locked")) },
      // The cap answers at once, as one that ran out would.
      within: (work) => Promise.race([work, Promise.resolve("timed-out" as const)]),
    });
    await runReset(s);
    expect(readResetMark(dataDir)?.outside).toEqual(["password-store"]);
    expect(steps).toEqual(["stop after mark", "end leftovers", "restart"]);
  });
});
