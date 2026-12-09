import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { OWN_IDENTITY } from "@shared/codeNames";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { serviceLabel } from "./background";
import { runCli } from "./cli";
import * as worker from "./run";

/**
 * Review INF-4743 of INF-4260's piece 10: a Windows PC's work runs as a
 * Task Scheduler task that starts `work run` every minute whatever its
 * folder holds, where launchd and systemd start it only while a home is
 * joined. After a removal whose `schtasks /Delete` failed, Infinitary
 * started every minute for as long as the person was signed in. A run that
 * finds no home joined takes its task away. schtasks is a stand-in that
 * writes down what it was asked: no test registers a task.
 */
describe("the work's run on a Windows PC with no home joined", () => {
  it("takes its own Task Scheduler task away and ends", async () => {
    const dataDir = join(scratchDir("infinitary-cli-work-"), "work");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const asked: string[][] = [];
    const out = new PassThrough();
    const code = await runCli(["run"], {
      version: "0.8.2",
      place: {
        packaged: false,
        flavor: "dev",
        spelling: OWN_IDENTITY,
        dataDir,
        folderSpelling: OWN_IDENTITY,
        move: null,
        retired: false,
      },
      launcher: { executable: "C:\\Programs\\Infinitary\\Infinitary.exe", args: [] },
      serviceManager: {
        account: "DESKTOP-7Q2\\ada",
        schtasks: async (args) => {
          asked.push([...args]);
          return { ok: true, output: "SUCCESS" };
        },
      },
      backgroundEnv: {},
      env: {},
      stdin: new PassThrough(),
      stdout: out,
      stopSignal: () => new Promise(() => {}),
    });
    expect(code).toBe(1);
    expect(asked).toEqual([["/Delete", "/TN", serviceLabel("dev"), "/F"]]);
  });
});

// The managed remote switch must not restart a committed update in the old executable (docs/helper.md).
it.each([
  ["updated", 0],
  ["restarted", 75],
  ["package-install-interrupted", 75],
] as const)(
  "exits the installed process after %s even when access became restricted during shutdown",
  async (reason, exitCode) => {
    const dataDir = scratchDir("infinitary-installed-cli-");
    const policyDir = scratchDir("infinitary-installed-policy-");
    const started = deferred<NonNullable<worker.StartHelperOptions["managedPolicy"]>>();
    const ended = deferred<worker.HelperEnded>();
    const interrupted = deferred<void>();
    const stop = async () => {};
    const helper = vi.spyOn(worker, "startHelper").mockImplementation(({ managedPolicy }) => {
      if (!managedPolicy) throw new Error("Expected the installed command's policy owner.");
      started.resolve(managedPolicy);
      return {
        ok: true,
        run: {
          ended: ended.promise,
          stop,
          state: () => {
            throw new Error("The CLI must not use the stopped worker's link.");
          },
          askCopy: async () => {
            throw new Error("The CLI must not ask the stopped worker.");
          },
        },
      };
    });
    const cli = runCli(["run", "--background"], {
      version: "0.8.2",
      place: {
        packaged: false,
        flavor: "dev",
        spelling: OWN_IDENTITY,
        dataDir,
        folderSpelling: OWN_IDENTITY,
        move: null,
        retired: false,
      },
      launcher: { executable: process.execPath, args: [] },
      serviceManager: null,
      backgroundEnv: {},
      env: { INFINITARY_MANAGED_POLICY_DIR: policyDir },
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stopSignal: () => interrupted.promise,
    });
    try {
      const owner = await started.promise;
      writeFileSync(join(policyDir, "managed-policy.json"), '{"disableRemoteAccess":true}');
      await owner.refresh();
      expect(owner.current().effective.disableRemoteAccess).toBe(true);
      const waitedForLift = deferred<"waited for policy lift">();
      const observe = owner.subscribe.bind(owner);
      vi.spyOn(owner, "subscribe").mockImplementation((listener) => {
        waitedForLift.resolve("waited for policy lift");
        return observe(listener);
      });
      ended.resolve(reason);
      await expect(Promise.race([cli, waitedForLift.promise])).resolves.toBe(exitCode);
      expect(helper).toHaveBeenCalledTimes(1);
    } finally {
      interrupted.resolve();
      await cli;
      helper.mockRestore();
    }
  },
);
