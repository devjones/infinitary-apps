import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { hostEnv } from "../hostEnv";

const SYSTEMD = "org.freedesktop.systemd1";
const commands = ["ExecStart", "ExecCondition", "ExecStartPre"] as const;
const properties = [
  ...commands,
  // i18n-exempt: a systemd D-Bus property name, not displayed text.
  "Environment",
  "EnvironmentFiles",
  "PassEnvironment",
  "UnsetEnvironment",
  "WorkingDirectory",
  "RootDirectory",
  "RootImage",
] as const;

const commandEntry = z.tuple([z.string(), z.array(z.string()), z.boolean()]).rest(z.unknown());
const values = z.object({ type: z.string(), data: z.unknown() });

export type SystemdRoute = {
  commands: Record<(typeof commands)[number], readonly (readonly string[])[]>;
  environment: readonly string[];
  unsetEnvironment: readonly string[];
};

export type ReadSystemdRoute = (label: string) => Promise<SystemdRoute | null>;

export function systemdRouteReader(program: string): ReadSystemdRoute {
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
        label,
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
      const [start, condition, preStart, env, envFiles, pass, unset, work, root, image] = lines.map(
        (line) => line.data,
      );
      if ([envFiles, pass].some((entries) => !Array.isArray(entries) || entries.length !== 0))
        return null;
      if ([work, root, image].some((directory) => directory !== "")) return null;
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
        commands: {
          ExecStart: argv(start),
          ExecCondition: argv(condition),
          ExecStartPre: argv(preStart),
        },
        environment: z.array(z.string()).parse(env),
        unsetEnvironment: z.array(z.string()).parse(unset),
      };
    } catch {
      return null;
    }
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
    commands: {
      ExecStart: entries("ExecStart").map(unitWords),
      ExecCondition: entries("ExecCondition").map(unitWords),
      ExecStartPre: entries("ExecStartPre").map(unitWords),
    },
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
