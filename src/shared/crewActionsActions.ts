import { z } from "zod";
import type { ActionLine } from "./actions";
import { approvalModeSchema, type CrewActionsView } from "./approvalMode";

/**
 * The catalog line for the person's Crew actions pick (docs/managed-policy.md,
 * "Approval modes"): the same request Settings → General sends, on the
 * captain's ask. The home refuses a mode the organization's policy does not
 * allow, naming the organization.
 */
export const crewActionsLines = {
  "crew-actions": {
    area: "general",
    tier: "asked",
    change: "inf:settings:crew-actions:set",
    current: "inf:settings:crew-actions:get",
    value: z.strictObject({ pick: approvalModeSchema }),
    line: 'Set Crew actions, how much crewmates do without a yes, when asked: "full" (Full access, every action runs), "auto" (Automatic review, a reviewer decides each action; only Claude models work in it today) or "ask" (Ask first, every action waits for a yes; crew work stops in it today). allowed lists what the organization\'s policy allows; mode is what the crew runs in.',
    toRequest: (v) => [v.pick],
    readValue: (c) => c as CrewActionsView,
    // i18n-exempt: an operation's saved title, written in English like every catalog line's done
    done: (v) =>
      v.pick === "full"
        ? "give the crew full access"
        : v.pick === "auto"
          ? "review crew actions automatically"
          : "ask first for crew actions",
  },
} as const satisfies Record<string, ActionLine>;
