import { OWN_IDENTITY } from "@shared/codeNames";
import { launchctlAt } from "../../src/core/helper/background";
import { runCli } from "../../src/core/helper/cli";

const [, , dataDir, home, program, executable] = process.argv;
if (!dataDir || !home || !program || !executable)
  throw new Error("A scratch work folder is required.");
process.env.HOME = home;
process.exitCode = await runCli(
  ["update", "--from-home", "--home", "K".repeat(43), "--device", "mini"],
  {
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
    launcher: { executable, args: [] },
    serviceManager: { launchctl: launchctlAt(program) },
    backgroundEnv: {},
    env: {},
    stdin: process.stdin,
    stdout: process.stdout,
    stopSignal: () => new Promise(() => {}),
  },
);
