import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { launchdPrintShell } from "../../../tests/helpers/macRollbackManager";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { serviceLabel, servicePlist } from "./background";
import { FOLDER_ADMISSION_PREFIX, FolderBusyError, folderHolder, lockFolder } from "./lock";
import { setAside, setAsidePath, trialPathOf, watcherScript } from "./updateTrial";

// docs/helper.md: a matching plist path cannot prove that launchd holds the worker for rollback.
it.runIf(hostPlatform() === "darwin").each([
  ["before stop", "arguments"],
  ["after restore", "arguments"],
  ["before stop", "environment"],
  ["after restore", "environment"],
] as const)(
  "keeps Mac rollback pending at the same plist path %s with foreign %s",
  async (stage, changed) => {
    const home = scratchDir("infinitary-mac-rollback-");
    const dataDir = join(home, "work");
    const label = serviceLabel("dev");
    const app = join(dataDir, "app", "Infinitary Dev.app");
    const previous = setAsidePath(dataDir);
    const file = join(home, "Library", "LaunchAgents", `${label}.plist`);
    const old = servicePlist({
      label,
      dataDir,
      launcher: { executable: join(app, "Contents", "MacOS", "Infinitary"), args: [] },
      interactive: false,
      env: {},
    });
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(app), { recursive: true });
    writeFileSync(file, old);
    const restore = setAside(previous, [{ path: file }]);
    const program = join(dataDir, "launchctl");
    const foreign = join(dataDir, "foreign.plist");
    const replaced = old.replace(
      "<string>--background</string>",
      "<string>--background</string>\n<string>--other-profile</string>",
    );
    expect(replaced).not.toBe(old);
    writeFileSync(foreign, changed === "arguments" ? replaced : old);
    const environment =
      changed === "environment"
        ? `printf '%s\\n' 'environment = {' 'INFINITARY_HELPER_DATA_DIR => ${dataDir}-foreign' '}' &&`
        : "";
    writeFileSync(
      program,
      `#!/bin/sh\n${launchdPrintShell}\ncase "$1" in print) print_job '${file}' '${foreign}' && ${environment} touch '${program}-queried';; *) touch '${program}-mutated';; esac\n`,
      { mode: 0o755 },
    );
    const trial = trialPathOf(dataDir);
    const claim = `${trial}.test-claim`;
    writeFileSync(trial, "{}\n");
    writeFileSync(stage === "after restore" ? `${claim}.going` : claim, "{}\n");
    if (stage === "after restore") writeFileSync(`${claim}.ready`, "");
    const job = `gui/502/${label}`;
    const script = watcherScript(
      {
        trial,
        claim,
        previous,
        back: `${trial}.went-back`,
        seconds: 0,
        macWatcher: true,
        lostWatcher: true,
      },
      {
        restore,
        remove: [],
        commands: [
          [program, "bootout", job],
          [program, "bootstrap", "gui/502", file],
        ],
        macServices: [{ file, job, saved: restore.find(({ to }) => to === file)?.from }],
      },
    );
    const answer = spawnSync("/bin/sh", ["-c", script], {
      env: hostEnv(),
      encoding: "utf8",
      timeout: 4000,
    });
    expect(answer.status, answer.stderr).toBe(1);
    expect(existsSync(`${program}-queried`)).toBe(true);
    expect(existsSync(`${program}-mutated`)).toBe(false);
    expect(existsSync(trial)).toBe(true);
    expect(existsSync(previous)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(old);
  },
);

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
      const running = join(dir, "running.lock");
      const releasing = join(dir, "releasing");
      const earlier = join(dir, `${FOLDER_ADMISSION_PREFIX}1-earlier.lock`);
      const yielded = join(dir, "yielded");
      // The contender publishes its rank immediately after the shell reads its zero ticket.
      writeFileSync(earlier, "0\n");
      writeFileSync(
        join(dir, "cat"),
        `#!/bin/sh
if [ "$1" = '${running}' ] && [ -e '${releasing}' ]; then rm -f "$1" '${releasing}'; fi
/bin/cat "$@" || exit $?
if [ "$1" = '${earlier}' ]; then printf '1\\n' > "$1"; fi
`,
        { mode: 0o755 },
      );
      writeFileSync(join(dir, "sleep"), `#!/bin/sh\ntouch '${yielded}'\nrm -f '${earlier}'\n`, {
        mode: 0o755,
      });
      writeFileSync(trial, "{}\n");
      writeFileSync(claim, "{}\n");
      writeFileSync(app, "replacement");
      writeFileSync(previous, "original");
      const manager = join(dir, "launchctl");
      writeFileSync(manager, `#!/bin/sh\ncase "$1" in print) exit 113;; esac\n`, { mode: 0o755 });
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
          macServices: [{ job: "gui/502/infinitary", file: join(dir, "infinitary.plist") }],
        },
      );
      for (const decision of ["interrupt", "restore"]) {
        rmSync(restoring, { force: true });
        writeFileSync(running, "2147483647\n");
        if (decision === "restore") writeFileSync(releasing, "");
        const child = spawn("/bin/sh", ["-c", script], {
          env: { PATH: `${dir}:/usr/bin:/bin` },
          stdio: ["pipe", "ignore", "ignore"],
        });
        const ended = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
        try {
          await expect.poll(() => existsSync(restoring) || child.exitCode !== null).toBe(true);
          expect(existsSync(restoring)).toBe(true);
          expect(existsSync(yielded)).toBe(true);
          expect(folderHolder(dir)).toBe(child.pid);
          expect(() => lockFolder(dir)).toThrow(FolderBusyError);
        } finally {
          if (child.exitCode === null) child.stdin.end(`${decision}\n`);
          expect(await ended).toBe(decision === "restore" ? 0 : 1);
        }
        lockFolder(dir)();
      }
      expect(readFileSync(app, "utf8")).toBe("original");
      expect(existsSync(trial)).toBe(false);
    },
  );
});
