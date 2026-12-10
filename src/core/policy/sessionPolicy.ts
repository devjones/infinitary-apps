import {
  APPROVAL_MODES,
  allowedApprovalModes,
  type CrewApproval,
  crewApproval,
  FULL_ACCESS,
} from "@shared/approvalMode";
import { type EffectivePolicy, NO_POLICY, strictestPolicy } from "@shared/managedPolicy";
import type { ServedRunbook } from "@shared/runbooks";

/** What the home sent a crew session: its approval and the runbooks it served. */
export type SentSession = {
  /** Absent is Full access with no review rules, as every home sends it. */
  approval?: CrewApproval | undefined;
  /** Absent from a home built before runbooks crossed by id: it names none. */
  runbooks?: readonly ServedRunbook[] | undefined;
};

/** Why a session may not open under its computer's own policy. */
export type SessionRefusal = { kind: "kept-off"; runbooks: ServedRunbook[] } | { kind: "unnamed" };

export type SessionPolicy = {
  approval: CrewApproval;
  /** The runbooks the session serves: those the home sent that this policy leaves on. */
  runbooks: ServedRunbook[];
  refusal?: SessionRefusal;
};

/**
 * A crew session's approval mode and runbooks (docs/managed-policy.md, "On
 * every computer"): what the home sent, held to the policy of the computer
 * the session runs on, the strictest winning. Every computer calls it at a
 * session's open, the home with its own policy and a computer that runs
 * work with its own, so a policy that computer says late, or to a home that
 * cannot read it, still holds there.
 *
 * The sent approval is read as a policy that allows its mode and every
 * stricter one, with its review rules, and merged with the computer's own
 * by the policy's own rule, so the mode is never looser than either and the
 * review rules are both sets together.
 *
 * A runbook's text is already in the instructions the home wrote, so a
 * runbook this policy keeps off cannot be taken out here: the session is
 * refused instead, and opens once the home serves it without one. A home
 * that names no runbooks is refused only while this policy locks one off.
 */
export function sessionPolicy(sent: SentSession, own: EffectivePolicy): SessionPolicy {
  const asked = sent.approval ?? FULL_ACCESS;
  const allowsSent: EffectivePolicy = {
    ...NO_POLICY,
    allowedApprovalModes: APPROVAL_MODES.slice(APPROVAL_MODES.indexOf(asked.mode)),
    ...(asked.autoReview ? { autoReview: asked.autoReview } : {}),
  };
  const approval = crewApproval(strictestPolicy([allowsSent, own]), asked.mode);
  const keptOff = (runbook: ServedRunbook) =>
    own.runbooks[runbook.id] === false ||
    (runbook.source === "personal" && own.disablePersonalResources);
  if (!sent.runbooks) {
    const locksOff = Object.values(own.runbooks).includes(false);
    return { approval, runbooks: [], ...(locksOff ? { refusal: { kind: "unnamed" } } : {}) };
  }
  const off = sent.runbooks.filter(keptOff);
  return {
    approval,
    runbooks: sent.runbooks.filter((runbook) => !keptOff(runbook)),
    ...(off.length > 0 ? { refusal: { kind: "kept-off", runbooks: off } } : {}),
  };
}

/**
 * A session its computer's own policy refuses to open. The words go to the
 * home's first mate, which says them to the person in its own words.
 */
export class SessionPolicyRefusal extends Error {
  constructor(readonly refusal: SessionRefusal) {
    super(
      // i18n-exempt: served to the first mate, which words it for the captain.
      refusal.kind === "kept-off"
        ? `This computer's administrator policy keeps the runbooks ${refusal.runbooks.map(({ id }) => id).join(", ")} off, so a crewmate opens here once its home serves it without them.`
        : "This computer's administrator policy locks runbooks off, and its home does not name the runbooks it serves, so a crewmate opens here once the home is updated.",
    );
    this.name = "SessionPolicyRefusal";
  }
}

/**
 * The refusal for a session whose model is not Claude's while this
 * computer's own policy keeps its crew outside Full access: only Claude's
 * client enforces a mode itself (docs/managed-policy.md, "Approval modes").
 * A stricter mode the home sent alone is the home's routing to hold.
 */
export function approvalModelRefusal(backend: string, own: EffectivePolicy): Error | undefined {
  if (backend === "claude" || allowedApprovalModes(own).includes("full")) return undefined;
  return new Error(
    // i18n-exempt: served to the first mate, which words it for the captain.
    "This computer's administrator policy keeps its crew outside Full access, and only a Claude model works under that, so this crewmate opens here on a Claude model.",
  );
}

/**
 * Throws the refusal for a session this computer's own policy keeps out at
 * its open: a runbook kept off or left unnamed, then a model that cannot
 * enforce the mode (`sessionPolicy`, `approvalModelRefusal`).
 */
export function refuseOpen(backend: string, sent: SentSession, own: EffectivePolicy): void {
  const { refusal } = sessionPolicy(sent, own);
  if (refusal) throw new SessionPolicyRefusal(refusal);
  const refused = approvalModelRefusal(backend, own);
  if (refused) throw refused;
}
