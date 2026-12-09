import type { CanUseTool, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeCrewMode } from "@shared/claudeCrewMode";

/**
 * The permission mode a Claude session asks its client for, chosen from the
 * three keys of the client's policy that decide which modes it accepts
 * (docs/harness-policies.md, "Claude Code's policy"). Infinitary is the
 * harness and adopts no vendor's policy, but the Claude client enforces its
 * company's managed tier inside every session, so a session asks only for a
 * mode that tier allows and the crew keeps working inside it.
 */

/** What the client's managed tier says about the modes it accepts; each key read as the client reads it. */
export type ClaudeModePolicy = {
  /** `permissions.disableBypassPermissionsMode: "disable"`. */
  bypassOff: boolean;
  /** `permissions.disableAutoMode: "disable"`, or the same key at the top level. */
  autoOff: boolean;
  /** `allowManagedPermissionRulesOnly: true`: the app's own allow rule is ignored. */
  managedRulesOnly: boolean;
};

export const OPEN_CLAUDE_MODE_POLICY: ClaudeModePolicy = {
  bypassOff: false,
  autoOff: false,
  managedRulesOnly: false,
};

/** The modes a session may ask for; `default` is the client's ask-first mode. */
export type ClaudeRequestedMode = "bypassPermissions" | "auto" | "default";

/**
 * A session with the coding built-ins (a crewmate) runs commands and edits;
 * every other session (the first mate's seat, the question's one-shots)
 * calls only the app's own tools.
 */
export type ClaudeModeRole = "crew" | "app-tools";

/**
 * The three keys from the effective managed tier (`resolveSettings` with no
 * filesystem source, so only the policy tier is merged). The client turns a
 * mode off only on the exact value `"disable"` (read from the 0.3.234 SDK's
 * client), so any other value leaves it on, as in the client.
 */
export function claudeModePolicy(effective: Settings | undefined): ClaudeModePolicy {
  const settings = (effective ?? {}) as Record<string, unknown>;
  const permissions = (
    settings.permissions && typeof settings.permissions === "object" ? settings.permissions : {}
  ) as Record<string, unknown>;
  return {
    bypassOff: permissions.disableBypassPermissionsMode === "disable",
    autoOff: permissions.disableAutoMode === "disable" || settings.disableAutoMode === "disable",
    managedRulesOnly: settings.allowManagedPermissionRulesOnly === true,
  };
}

/**
 * Bypass when the policy allows it, whatever the crew's approval mode:
 * Infinitary's own action gate decides each crewmate call in every client
 * mode (docs/action-gate.md, "Claude"). Otherwise a crewmate asks for the
 * client's auto mode, where the client's own reviewer decides each action
 * under the company's rules and Infinitary's reviewer stands aside, and
 * ask-first mode only when auto mode is off too; there the gate answers
 * each of the client's prompts. A session that calls only the app's tools
 * stays in ask-first mode with the app's allow rule, unless the policy
 * ignores that rule: then auto mode, so the client's reviewer can let the
 * app's tools run.
 */
export function claudeRequestedMode(
  policy: ClaudeModePolicy,
  role: ClaudeModeRole,
): ClaudeRequestedMode {
  if (!policy.bypassOff) return "bypassPermissions";
  if (policy.autoOff) return "default";
  if (role === "crew") return "auto";
  return policy.managedRulesOnly ? "auto" : "default";
}

/**
 * Whether a session whose client reports `reported` at start still works:
 * one in which its tools run without a yes nobody can give. A crewmate's
 * ask-first prompts are answered by the action gate, so it works there too;
 * a session of the app's own tools works there only when it asked for that
 * mode and the app's allow rule counts.
 */
export function claudeModeWorks(
  reported: string,
  requested: ClaudeRequestedMode,
  role: ClaudeModeRole,
  policy: ClaudeModePolicy,
): boolean {
  if (reported === "bypassPermissions" || reported === "auto") return true;
  if (reported !== "default") return false;
  if (role === "crew") return true;
  return requested === "default" && !policy.managedRulesOnly;
}

/**
 * What a tool call of a session of the app's own tools is answered with
 * when the client's auto mode holds it for a person's yes: such a session
 * has no card of its own to ask on. A crewmate's held calls go to the
 * action gate instead (`claudeActionGate`).
 */
export const CLAUDE_AUTO_ASK_REFUSED_APP_TEXT =
  // i18n-exempt: served to the model, never shown.
  "A Claude Code policy on this computer runs this session in Claude Code's auto mode, and the client held this tool call for a person's yes, which no one can give here. It did not run. Say what you were trying to do in your answer instead";

/**
 * The answer to every permission prompt of an app-tools session in auto
 * mode (`canUseTool`): a refusal that never interrupts the turn, so the
 * model reads why and goes on.
 */
export function claudeAutoAskRefusal(): CanUseTool {
  return async () => ({ behavior: "deny", message: CLAUDE_AUTO_ASK_REFUSED_APP_TEXT });
}

/**
 * What the policy comes to for the crew and the first mate, as Settings
 * shows it: the mode each asks for, or stopped where that mode lets none of
 * its tools run.
 */
export function claudeCrewMode(policy: ClaudeModePolicy): ClaudeCrewMode {
  const crew = claudeRequestedMode(policy, "crew");
  const seat = claudeRequestedMode(policy, "app-tools");
  return {
    crew: crew === "bypassPermissions" ? "bypass" : crew === "auto" ? "auto" : "stopped",
    firstMate:
      seat === "bypassPermissions"
        ? "bypass"
        : claudeModeWorks(seat, seat, "app-tools", policy)
          ? seat
          : "stopped",
  };
}
