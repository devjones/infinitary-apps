import type { CanUseTool, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalMode } from "@shared/approvalMode";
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
 * Bypass when the policy allows it. Otherwise a crewmate asks for the
 * client's auto mode, where the client's own reviewer decides each action
 * under the company's rules, and falls back to ask-first mode, where its
 * turn stops (`notePermissionMode`), only when auto mode is off too. A
 * session that calls only the app's tools stays in ask-first mode with the
 * app's allow rule, unless the policy ignores that rule: then auto mode, so
 * the client's reviewer can let the app's tools run.
 *
 * A crewmate also stays within the crew's approval mode (`crew`,
 * docs/managed-policy.md, "Approval modes"): Full access takes the above,
 * Automatic review never asks for bypass, and Ask first asks for ask-first
 * mode, where its turn stops until a later version asks the captain itself.
 */
export function claudeRequestedMode(
  policy: ClaudeModePolicy,
  role: ClaudeModeRole,
  crew: ApprovalMode = "full",
): ClaudeRequestedMode {
  if (role === "crew" && crew === "ask") return "default";
  if (!policy.bypassOff && !(role === "crew" && crew === "auto")) return "bypassPermissions";
  if (policy.autoOff) return "default";
  if (role === "crew") return "auto";
  return policy.managedRulesOnly ? "auto" : "default";
}

/**
 * Whether a session whose client reports `reported` at start still works:
 * the mode it asked for, and one in which its tools run without a yes nobody
 * can give. A crewmate in ask-first mode does not, since every command and
 * edit would wait; a session of the app's own tools does there only while
 * the app's allow rule counts.
 */
export function claudeModeWorks(
  reported: string,
  requested: ClaudeRequestedMode,
  role: ClaudeModeRole,
  policy: ClaudeModePolicy,
): boolean {
  if (reported === "bypassPermissions" || reported === "auto") return true;
  if (reported !== "default" || requested !== "default") return false;
  return role === "app-tools" && !policy.managedRulesOnly;
}

/**
 * What an action the client's auto mode holds for a person's yes is
 * answered with: no person answers the client's own prompt, so the action is
 * refused and the crewmate is told how to ask. Served to the model.
 */
export const CLAUDE_AUTO_ASK_REFUSED_TEXT =
  // i18n-exempt: served to the crewmate, never shown.
  "A Claude Code policy on this computer runs this session in Claude Code's auto mode, and the client held this action for a person's yes, which no one can give here. It did not run. If the task needs it, ask the captain on a consent card, naming the exact action and why. This session's client holds the same action again even after their yes, so never work around the policy: do what their answer allows without that action, or report that it is blocked";

/**
 * Why a crewmate's turn stops while Crew actions is Ask first
 * (docs/managed-policy.md, "Approval modes"): its client runs in ask-first
 * mode, where each command and edit waits for a yes this version does not
 * ask the captain for yet. Served to the first mate, which words it for the
 * captain.
 */
export const CREW_ACTIONS_ASK_FIRST_TEXT =
  // i18n-exempt: served to the first mate, which words it for the captain.
  "Crew actions is Ask first for this crewmate, set by the captain in Settings or limited to it by the organization's policy, so each of its commands and edits would wait for a yes this version of Infinitary does not ask for yet. Its turn stopped. It can go on once Crew actions is Full access or Automatic review, where the organization's policy allows either";

/**
 * The same refusal for a session of the app's own tools, which has no card
 * of its own to ask on.
 */
export const CLAUDE_AUTO_ASK_REFUSED_APP_TEXT =
  // i18n-exempt: served to the model, never shown.
  "A Claude Code policy on this computer runs this session in Claude Code's auto mode, and the client held this tool call for a person's yes, which no one can give here. It did not run. Say what you were trying to do in your answer instead";

/**
 * The answer to every permission prompt of a session in auto mode
 * (`canUseTool`): a refusal that never interrupts the turn, so the model
 * reads why and goes on.
 */
export function claudeAutoAskRefusal(role: ClaudeModeRole): CanUseTool {
  const message = role === "crew" ? CLAUDE_AUTO_ASK_REFUSED_TEXT : CLAUDE_AUTO_ASK_REFUSED_APP_TEXT;
  return async () => ({ behavior: "deny", message });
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
