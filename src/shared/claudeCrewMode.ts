import { z } from "zod";

/**
 * How a Claude Code policy on the first mate's computer sets the mode Claude
 * runs in there (docs/harness-policies.md, "Claude Code's policy"), for
 * Settings, General. `bypass` is a computer whose policy leaves permission
 * bypass on, which Settings shows nothing for; `auto` is Claude Code's auto
 * mode; `stopped` is a mode in which no tool runs without a yes nobody can
 * give.
 */
export const claudeCrewModeSchema = z.object({
  crew: z.enum(["bypass", "auto", "stopped"]),
  firstMate: z.enum(["bypass", "default", "auto", "stopped"]),
});
export type ClaudeCrewMode = z.infer<typeof claudeCrewModeSchema>;
