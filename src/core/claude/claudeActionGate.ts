import type { CanUseTool, HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { GateVerdict } from "@shared/actionGate";
import type { CrewApproval } from "@shared/approvalMode";
import { claudePass, gateAction } from "../policy/actionKinds";
import { type ActionGateAsk, gateCall } from "../policy/gateCall";

/**
 * A Claude crewmate's two entry points to the action gate
 * (docs/action-gate.md, "Claude"):
 *
 * - The `PreToolUse` hook, which the client asks before every call in
 *   every mode, bypass included. It only refuses or passes a call on to
 *   the client's own permission check, never allows one, so a company's
 *   managed rules still hold.
 * - `canUseTool`, which the client asks when its own check holds a call:
 *   in auto mode its reviewer escalated it, or a managed `ask` rule
 *   matched. Such a call is held: only the captain's yes on a consent card
 *   lets it run. In ask-first mode, where the client runs only when a
 *   Claude Code policy turns off both bypass and auto mode, the client asks
 *   for every call no rule allows: a read or an edit inside the working
 *   copy runs on the hook's verdict, and any other call is held, since that
 *   policy asks a person's yes for each.
 */

export type ClaudeActionGateInput = {
  cwd: string;
  approval: () => CrewApproval | undefined;
  ask: ActionGateAsk | undefined;
  /**
   * The mode the client runs in: the one it reported at start, or the one
   * the session asked for before it reported any. A policy can put the
   * client in another mode than the one asked for.
   */
  clientMode: () => string;
};

/** The most hook verdicts kept for the permission check that may follow. */
const KEPT_VERDICTS_MAX = 256;

export function claudeActionGate(input: ClaudeActionGateInput): {
  hook: HookCallback;
  canUseTool: CanUseTool;
} {
  const ran = new Map<string, GateVerdict>();
  const keep = (id: string, verdict: GateVerdict) => {
    ran.set(id, verdict);
    if (ran.size > KEPT_VERDICTS_MAX) {
      const oldest = ran.keys().next().value;
      if (oldest !== undefined) ran.delete(oldest);
    }
  };
  const decide = (tool: string, toolInput: unknown, held: boolean, signal?: AbortSignal) =>
    gateCall(
      input.approval(),
      input.ask,
      gateAction("claude", tool, toolInput, claudePass(input.cwd, tool, toolInput), {
        ...(held ? { held: true as const } : {}),
        // The client's own reviewer decides each call in auto mode: Infinitary's is not asked as well.
        ...(input.clientMode() === "auto" ? { runtimeReviews: true as const } : {}),
      }),
      signal,
    );
  const hook: HookCallback = async (hookInput, toolUseId, options) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const verdict = await decide(hookInput.tool_name, hookInput.tool_input, false, options.signal);
    if (!verdict.run)
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.text ?? "",
        },
      };
    const id = toolUseId ?? hookInput.tool_use_id;
    if (id) keep(id, verdict);
    return {};
  };
  const canUseTool: CanUseTool = async (tool, toolInput, options) => {
    const mode = input.clientMode();
    const held =
      mode === "auto" ||
      options.matchedAskRule !== undefined ||
      (mode === "default" && claudePass(input.cwd, tool, toolInput) === undefined);
    const earlier = ran.get(options.toolUseID);
    ran.delete(options.toolUseID);
    // The hook's verdict stands unless the client held the call; a held call
    // still runs on the hook's consent, since that already used the
    // captain's one yes for this exact call.
    const verdict =
      earlier?.run && (!held || earlier.step === "consent")
        ? earlier
        : await decide(tool, toolInput, held, options.signal);
    return verdict.run
      ? { behavior: "allow", updatedInput: toolInput }
      : { behavior: "deny", message: verdict.text ?? "" };
  };
  return { hook, canUseTool };
}
