import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acpPass, gateAction } from "../policy/actionKinds";
import { gateCall } from "../policy/gateCall";
import type { SessionSpec } from "../session/session";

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

type Json = Record<string, unknown>;
type Answer = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

/** The program's answer picking the option of `kind`, or cancelling when it offers none. */
export function pickOption(options: readonly Json[], kind: "allow_once" | "reject_once"): Answer {
  const pick = options.find((option) => option.kind === kind);
  return pick && typeof pick.optionId === "string"
    ? { outcome: { outcome: "selected", optionId: pick.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/**
 * The action gate's answers to a crewmate's program (docs/action-gate.md,
 * "Antigravity"). A call runs once, never always: a remembered grant would
 * skip the gate on the next such call and leave rules behind in the
 * program's settings.
 */
export class CrewGate {
  /**
   * The gate's words for each call it stopped since the last prompt went
   * out: the protocol's rejection carries none, so they head the next one.
   */
  private stopped: string[] = [];

  constructor(private readonly spec: () => Pick<SessionSpec, "cwd" | "approval" | "actionGate">) {}

  async answer(toolCall: unknown, options: readonly Json[]): Promise<Answer> {
    const call = typeof toolCall === "object" && toolCall !== null ? (toolCall as Json) : {};
    const tool =
      typeof call.name === "string" && call.name !== ""
        ? call.name
        : typeof call.kind === "string"
          ? call.kind
          : "tool";
    const spec = this.spec();
    const verdict = await gateCall(
      spec.approval?.(),
      spec.actionGate,
      gateAction("antigravity", tool, call.rawInput ?? {}, acpPass(spec.cwd, call)),
    );
    if (verdict.run) return pickOption(options, "allow_once");
    if (verdict.text) this.stopped.push(verdict.text);
    return pickOption(options, "reject_once");
  }

  /**
   * The next prompt's block of the words held since the last one. The
   * program joins a prompt's text blocks with nothing between them
   * (agy 1.5.26), so the words end with a blank line of their own.
   */
  words(): Json[] {
    const stopped = this.stopped.splice(0);
    return stopped.length > 0 ? [{ type: "text", text: `${stopped.join("\n\n")}\n\n` }] : [];
  }
}
