import type { GateAction, GateVerdict } from "@shared/actionGate";
import { gateVerdictSchema } from "@shared/actionGate";
import type { CrewApproval } from "@shared/approvalMode";
import { actionKey, verdictOf } from "./actionOrder";

/** Asks the home's action gate about one call: this Mac's own, or the home's over `inf:work:action-gate`. */
export type ActionGateAsk = (action: GateAction, signal?: AbortSignal) => Promise<GateVerdict>;

/**
 * One call at a runtime's entry point (docs/action-gate.md, "Where each
 * runtime asks"). A call with its first-step pass, and every call under
 * Full access that its runtime did not hold, runs here with no record:
 * those steps read no fact the home holds alone. Every other call asks the
 * home, and a call nobody answers - no home gate, a failed or cut-off ask,
 * an answer that does not parse - does not run.
 */
export async function gateCall(
  approval: CrewApproval | undefined,
  ask: ActionGateAsk | undefined,
  action: GateAction,
  signal?: AbortSignal,
): Promise<GateVerdict> {
  const key = actionKey(action);
  if (action.pass && !action.held) return { run: true, step: "pass", key };
  const mode = approval?.mode ?? "full";
  if (mode === "full" && !action.held) return { run: true, step: "full", key };
  const unanswered = (): GateVerdict =>
    verdictOf(
      action.held
        ? { run: false, step: "held", usesGrant: false }
        : mode === "ask"
          ? { run: false, step: "ask", usesGrant: false }
          : { run: false, step: "reviewer", review: "failed", usesGrant: false },
      key,
    );
  if (!ask) return unanswered();
  try {
    const parsed = gateVerdictSchema.safeParse(await ask(action, signal));
    return parsed.success && parsed.data.key === key ? parsed.data : unanswered();
  } catch {
    return unanswered();
  }
}
