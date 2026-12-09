import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The program's hooks in a crewmate's folder (`<gemini-dir>/config/hooks.json`):
 * before every tool call the program asks over the protocol, whatever its own
 * permission rules would let run, so the action gate answers each one
 * (docs/action-gate.md, "Antigravity"). `force_ask` ignores a grant the
 * program remembered. The hook runs through `sh -c`, or `cmd /c` on Windows,
 * where `echo` prints the same line.
 */
export function crewHooks(platform: NodeJS.Platform) {
  return {
    "infinitary-action-gate": {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command:
                platform === "win32"
                  ? 'echo {"decision":"force_ask"}'
                  : `printf '%s' '{"decision":"force_ask"}'`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}

/** Write `crewHooks` into a crewmate's program folder, readable by its owner only. */
export async function writeCrewHooks(home: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(join(home, "config"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, "config", "hooks.json"),
    `${JSON.stringify(crewHooks(platform), null, 2)}\n`,
    { mode: 0o600 },
  );
}
