import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { routeInUnit, sameSystemdRoute, systemdRouteReader } from "./systemdRoute";

const PROGRAM = "/opt/infinitary/infinitary";
const HOME = "/home/operator";
const UNIT = "com.getinfinitary.infinitary.run.service";
const MANAGER = "org.freedesktop.systemd1";
const MANAGER_PATH = "/org/freedesktop/systemd1";
const UNIT_PATH = `${MANAGER_PATH}/unit/com_2egetinfinitary_2einfinitary_2erun_2eservice`;

type BusValue = { type: string; data: unknown };
const unit = `[Service]\nExecStart="${PROGRAM}" "run"\n`;
const exec = (...argv: string[]) => [argv[0], argv, false, 0, 0, 0, 0, 0, 0, 0];

/** The busctl JSON interface: ask for a real unit name, then read each named property. */
function bus(overrides: Record<string, BusValue> = {}) {
  const file = join(scratchDir("inf-systemd-route-"), "busctl");
  const command = (data: unknown = []) => ({ type: "a(sasbttttuii)", data });
  const properties = {
    ExecStart: command([exec(PROGRAM, "run")]),
    ExecCondition: command(),
    ExecStartPre: command(),
    ExecStartPost: command(),
    ExecStop: command(),
    ExecStopPost: command(),
    Environment: { type: "as", data: [] },
    UnsetEnvironment: { type: "as", data: [] },
    WorkingDirectory: { type: "s", data: "~" },
    RootDirectory: { type: "s", data: "" },
    RootImage: { type: "s", data: "" },
    ProtectHome: { type: "s", data: "no" },
    EnvironmentFiles: { type: "a(sb)", data: [] },
    PassEnvironment: { type: "as", data: [] },
    BindPaths: { type: "a(ssbt)", data: [] },
    BindReadOnlyPaths: { type: "a(ssbt)", data: [] },
    TemporaryFileSystem: { type: "a(ss)", data: [] },
    MountImages: { type: "a(ssba(ss))", data: [] },
    ExtensionImages: { type: "a(sba(ss))", data: [] },
    ExtensionDirectories: { type: "as", data: [] },
    ...overrides,
  };
  writeFileSync(
    file,
    `#!${process.execPath}\nconst args = process.argv.slice(2);\nconst eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);\nconst prefix = ["--user", "--json=short"];\nconst path = ${JSON.stringify(UNIT_PATH)};\nif (eq(args, [...prefix, "call", ${JSON.stringify(MANAGER)}, ${JSON.stringify(MANAGER_PATH)}, ${JSON.stringify(`${MANAGER}.Manager`)}, "GetUnit", "s", ${JSON.stringify(UNIT)}])) console.log(JSON.stringify({ type: "o", data: [path] }));\nelse if (eq(args.slice(0, 6), [...prefix, "get-property", ${JSON.stringify(MANAGER)}, path, ${JSON.stringify(`${MANAGER}.Service`)}])) {\n  const props = ${JSON.stringify(properties)};\n  for (const name of args.slice(6)) { if (!Object.hasOwn(props, name)) process.exit(1); console.log(JSON.stringify(props[name])); }\n} else process.exit(1);\n`,
    { mode: 0o700 },
  );
  return systemdRouteReader(file, HOME);
}

describe("the effective route of a systemd user service", () => {
  it.each(["~", HOME, `!${HOME}`])(
    "accepts the home working directory %s under the full unit name",
    async (directory) => {
      const observed = await bus({ WorkingDirectory: { type: "s", data: directory } })(
        UNIT.slice(0, -".service".length),
      );
      expect(observed).not.toBeNull();
      if (!observed) return;
      expect(sameSystemdRoute(observed, routeInUnit(unit))).toBe(true);
    },
  );

  it("refuses a filesystem binding that redirects a worker's home", async () => {
    const observed = await bus({
      BindPaths: { type: "a(ssbt)", data: [["/srv/replacement", HOME, false, 0]] },
    })(UNIT);
    expect(observed).toBeNull();
  });

  it("does not equate a changed stop action with the saved worker route", async () => {
    const observed = await bus({
      ExecStopPost: { type: "a(sasbttttuii)", data: [exec("/usr/bin/logger", "stopped")] },
    })(UNIT);
    expect(observed).not.toBeNull();
    if (!observed) return;
    expect(sameSystemdRoute(observed, routeInUnit(unit))).toBe(false);
  });
});
