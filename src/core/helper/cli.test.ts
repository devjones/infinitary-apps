import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { OWN_IDENTITY } from "@shared/codeNames";
import * as m from "@shared/i18n/messages.generated";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { serviceLabel, serviceUnit, writeInstalled } from "./background";
import { runCli } from "./cli";
import * as worker from "./run";
import { workTaskXml, writeTaskFile } from "./windowsTask";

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
    const account = "DESKTOP-7Q2\\ada";
    const launcher = { executable: "C:\\Programs\\Infinitary\\Infinitary.exe", args: [] };
    const label = serviceLabel("dev");
    const file = join(dataDir, `${label}.xml`);
    const xml = workTaskXml({ launcher, account });
    writeTaskFile(file, xml);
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
      launcher,
      serviceManager: {
        account,
        schtasks: async (args) => {
          asked.push([...args]);
          if (args[0] === "/Query") return { ok: true, output: xml };
          if (args[0] === "/Delete") {
            expect(existsSync(file)).toBe(true);
            return { ok: true, output: "SUCCESS" };
          }
          throw new Error(`Unexpected Task Scheduler command: ${args.join(" ")}`);
        },
      },
      backgroundEnv: {},
      env: {},
      stdin: new PassThrough(),
      stdout: out,
      stopSignal: () => new Promise(() => {}),
    });
    expect(code).toBe(1);
    expect(asked).toEqual([
      ["/Query", "/TN", label, "/XML"],
      ["/Delete", "/TN", label, "/F"],
    ]);
    expect(existsSync(file)).toBe(false);
  });
});

it("reports a newer grant and pauses the registered worker without completing removal", async () => {
  const dataDir = scratchDir("infinitary-newer-join-");
  const grant = '{"version":2}';
  writeFileSync(join(dataDir, "home.json"), grant);
  const registered = `${serviceLabel("dev")}.service`;
  const unitDir = join(dataDir, "systemd", "user");
  mkdirSync(unitDir, { recursive: true });
  const file = join(unitDir, registered);
  const launcher = { executable: process.execPath, args: [] };
  writeFileSync(file, serviceUnit({ dataDir, launcher, env: {} }));
  writeInstalled(dataDir, { app: null, service: { label: registered, file } });
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const asked: string[][] = [];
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
    launcher,
    serviceManager: {
      configHome: dataDir,
      systemctl: async (args) => {
        asked.push([...args]);
        if (args.includes("--property=ActiveState")) return { ok: true, output: "active" };
        if (args.includes("--property=LoadState,FragmentPath,NeedDaemonReload,DropInPaths"))
          return {
            ok: true,
            output: `LoadState=loaded\nFragmentPath=${file}\nNeedDaemonReload=no\nDropInPaths=`,
          };
        return { ok: true, output: "" };
      },
    },
    backgroundEnv: {},
    env: {},
    stdin: new PassThrough(),
    stdout,
    stopSignal: () => new Promise(() => {}),
  });
  expect(code).toBe(1);
  expect(output.trim()).toBe(m.devicesWorkSavedByNewer());
  expect(asked).toContainEqual(["--user", "stop", registered]);
  expect(readFileSync(join(dataDir, "home.json"), "utf8")).toBe(grant);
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
