import type { CrewApproval } from "@shared/approvalMode";
import { describe, expect, it } from "vitest";
import { ACTION_GATE, approvalRefusal } from "./placedSpecs";

/**
 * Review INF-11094's R3 on the approval-modes-policy part of INF-10461's
 * plan: a computer that cannot ask the home's action gate (`action-gate.md`)
 * is refused a crewmate outside Full access or under review rules, and the
 * refusal holds only while that is still so, so its task goes on once the
 * mode returns to Full access.
 */
describe("a computer that cannot take the crew's approval", () => {
  const RULES = {
    environment: [],
    allow: [],
    soft_deny: ["Never push to a repository outside example-org"],
    hard_deny: [],
  };

  it("is refused while the crew runs outside Full access, until the mode returns to it", () => {
    let now: CrewApproval = { mode: "auto", autoReview: RULES };
    const refusal = approvalRefusal({ approval: () => now }, "work-mac", () => false);
    expect(refusal?.change).toBe(ACTION_GATE);
    expect(refusal?.deviceId).toBe("work-mac");
    expect(refusal?.stillRequired?.()).toBe(true);
    now = { mode: "full", autoReview: RULES };
    expect(refusal?.stillRequired?.()).toBe(true);
    now = { mode: "full" };
    expect(refusal?.stillRequired?.()).toBe(false);
  });

  it("is not refused at Full access with no rules, or once it lists the change", () => {
    expect(approvalRefusal({ approval: () => ({ mode: "full" }) }, "work-mac", () => false)).toBe(
      undefined,
    );
    expect(approvalRefusal({ approval: () => ({ mode: "ask" }) }, "work-mac", () => true)).toBe(
      undefined,
    );
  });
});
