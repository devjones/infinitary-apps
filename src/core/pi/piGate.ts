import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { gateAction, piPass } from "../policy/actionKinds";
import { gateCall } from "../policy/gateCall";
import type { SessionSpec } from "../session/session";
import { piToolsOf } from "./toolSpec";

/**
 * Puts a crewmate's action gate (docs/action-gate.md) behind Pi's own check
 * on each tool call. Installed before the session wraps the check with its
 * safe stop, so a stop that stands once the gate answers still blocks the
 * call. Only the app's own tools pass as the app's: Pi's shell and web
 * search are custom tools too, and the gate decides each of their calls.
 */
export function gatePiCalls(
  agent: AgentSession["agent"] | undefined,
  spec: Pick<SessionSpec, "cwd" | "tools" | "approval" | "actionGate">,
): void {
  if (!agent) return;
  const appTools: ReadonlySet<string> = new Set(piToolsOf(spec.tools).map((tool) => tool.name));
  const before = agent.beforeToolCall;
  agent.beforeToolCall = async (context, signal) => {
    const result = await before?.call(agent, context, signal);
    if (result?.block) return result;
    const { name } = context.toolCall;
    const input = context.args;
    const verdict = await gateCall(
      spec.approval?.(),
      spec.actionGate,
      gateAction("pi", name, input, piPass(spec.cwd, name, input, appTools)),
      signal,
    );
    return verdict.run ? result : { block: true, reason: verdict.text ?? "" };
  };
}
