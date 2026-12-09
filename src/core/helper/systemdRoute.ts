import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { hostEnv } from "../hostEnv";

const SYSTEMD = "org.freedesktop.systemd1";
const commands = [
  "ExecStart",
  "ExecCondition",
  "ExecStartPre",
  "ExecStartPost",
  "ExecStop",
  "ExecStopPost",
] as const;
const routingProperties = [
  "EnvironmentFiles",
  "PassEnvironment",
  "BindPaths",
  "BindReadOnlyPaths",
  "TemporaryFileSystem",
  "MountImages",
  "ExtensionImages",
  "ExtensionDirectories",
] as const;
// These directives can move files or run another command even when the
// worker's own ExecStart and enrollment paths stay the same.
export const unsupportedWorkerEffects =
  "ExecStop(Post)?|ExecStartPost|Bind(ReadOnly)?Paths|TemporaryFileSystem|MountImages|ExtensionImages|ExtensionDirectories|RootDirectory|RootImage|ProtectHome|WorkingDirectory|EnvironmentFile|PassEnvironment";
const unexpectedEffect = new RegExp(`^\\s*(${unsupportedWorkerEffects})\\s*=`, "m");

export function safeWorkerUnitEffects(text: string): boolean {
  return !unexpectedEffect.test(text);
}

const properties = [
  ...commands,
  // i18n-exempt: a systemd D-Bus property name, not displayed text.
  "Environment",
  "UnsetEnvironment",
  "WorkingDirectory",
  "RootDirectory",
  "RootImage",
  "ProtectHome",
  ...routingProperties,
] as const;

const commandEntry = z.tuple([z.string(), z.array(z.string()), z.boolean()]).rest(z.unknown());
const values = z.object({ type: z.string(), data: z.unknown() });

export type SystemdRoute = {
  commands: Record<(typeof commands)[number], readonly (readonly string[])[]>;
  environment: readonly string[];
  unsetEnvironment: readonly string[];
};

export type ReadSystemdRoute = (label: string) => Promise<SystemdRoute | null>;

export function systemdRouteReader(program: string, home = userInfo().homedir): ReadSystemdRoute {
  const read = (args: string[]) =>
    new Promise<string | null>((resolve) => {
      execFile(
        program,
        ["--user", "--json=short", ...args],
        { env: hostEnv(), timeout: 5000 },
        (error, stdout) => resolve(error ? null : stdout.trim()),
      );
    });
  return async (label) => {
    try {
      const object = await read([
        "call",
        SYSTEMD,
        "/org/freedesktop/systemd1",
        `${SYSTEMD}.Manager`,
        "GetUnit",
        "s",
        label.endsWith(".service") ? label : `${label}.service`,
      ]);
      const path =
        object &&
        z.object({ type: z.literal("o"), data: z.tuple([z.string()]) }).parse(JSON.parse(object))
          .data[0];
      if (!path?.startsWith("/org/freedesktop/systemd1/unit/")) return null;
      const raw = await read(["get-property", SYSTEMD, path, `${SYSTEMD}.Service`, ...properties]);
      if (!raw) return null;
      const lines = raw.split("\n").map((line) => values.parse(JSON.parse(line)));
      if (lines.length !== properties.length) return null;
      const data = new Map(properties.map((property, index) => [property, lines[index]?.data]));
      if (routingProperties.some((name) => !z.array(z.never()).safeParse(data.get(name)).success))
        return null;
      // The user manager runs in the account's home when no directory is set.
      if (!["", "~", home, `!${home}`].includes(z.string().parse(data.get("WorkingDirectory"))))
        return null;
      if (
        data.get("RootDirectory") !== "" ||
        data.get("RootImage") !== "" ||
        data.get("ProtectHome") !== "no"
      )
        return null;
      const argv = (data: unknown) =>
        z
          .array(commandEntry)
          .parse(data)
          .map(([executable, args, ignoreFailure]) => {
            if (ignoreFailure || executable !== args[0] || !isAbsolute(executable))
              throw new Error("Unrecognized systemd command");
            return args;
          });
      return {
        commands: readCommands((name) => argv(data.get(name))),
        // i18n-exempt: a systemd D-Bus property name, not displayed text.
        environment: z.array(z.string()).parse(data.get("Environment")),
        unsetEnvironment: z.array(z.string()).parse(data.get("UnsetEnvironment")),
      };
    } catch {
      return null;
    }
  };
}

function readCommands(
  read: (key: (typeof commands)[number]) => readonly (readonly string[])[],
): SystemdRoute["commands"] {
  return {
    ExecStart: read("ExecStart"),
    ExecCondition: read("ExecCondition"),
    ExecStartPre: read("ExecStartPre"),
    ExecStartPost: read("ExecStartPost"),
    ExecStop: read("ExecStop"),
    ExecStopPost: read("ExecStopPost"),
  };
}

// The units this app writes quote each word; ExecCondition alone starts with a literal /bin/sh -c.
function unitWords(line: string): string[] {
  const word = /"((?:[^"\\]|\\["\\])*)"|([^\s"]+)/gy;
  const words: string[] = [];
  let start = 0;
  while (start < line.length) {
    word.lastIndex = start;
    const next = word.exec(line);
    if (!next) throw new Error("Unrecognized unit command");
    words.push(
      next[1] === undefined
        ? (next[2] ?? "")
        : next[1].replace(/\\(["\\])/g, "$1").replace(/%%/g, "%"),
    );
    start = word.lastIndex;
    if (start < line.length && line[start++] !== " ") throw new Error("Unrecognized unit command");
  }
  return words;
}

export function routeInUnit(text: string): SystemdRoute {
  const entries = (key: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith(`${key}=`))
      .map((line) => line.slice(key.length + 1));
  return {
    commands: readCommands((name) => entries(name).map(unitWords)),
    // i18n-exempt: a systemd unit directive, not displayed text.
    environment: entries("Environment").flatMap(unitWords).sort(),
    unsetEnvironment: entries("UnsetEnvironment").flatMap(unitWords).sort(),
  };
}

export function sameSystemdRoute(observed: SystemdRoute, expected: SystemdRoute): boolean {
  return (
    commands.every(
      (field) =>
        JSON.stringify(observed.commands[field]) === JSON.stringify(expected.commands[field]),
    ) &&
    JSON.stringify([...observed.environment].sort()) === JSON.stringify(expected.environment) &&
    JSON.stringify([...observed.unsetEnvironment].sort()) ===
      JSON.stringify(expected.unsetEnvironment)
  );
}
