import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { launchdPrintShell } from "../../../tests/helpers/macRollbackManager";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { serviceLabel, servicePlist } from "./background";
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
