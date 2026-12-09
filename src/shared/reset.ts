import { z } from "zod";

/**
 * Reset Infinitary (docs/reset.md): the row in Settings → General that takes
 * this computer's Infinitary back to how it was just installed.
 */

/** What the row's question counts before the person answers it. */
export const resetScopeSchema = z.strictObject({
  /** Open tasks, whose crewmates stop and whose working copies go. */
  tasks: z.number().int().nonnegative(),
});
export type ResetScope = z.infer<typeof resetScopeSchema>;

/**
 * What the row hears back: the app quits now and starts again on the welcome
 * screen; the system's own confirmation was not given and nothing changed; or,
 * on a computer that controls another's first mate, that computer did not
 * answer and nothing changed on either. An unfinished reset was confirmed
 * but could not finish local worker cleanup; the app has not armed the wipe.
 */
export const resetAnswerSchema = z.strictObject({
  outcome: z.enum(["restarting", "kept", "unreached", "unfinished"]),
});
export type ResetAnswer = z.infer<typeof resetAnswerSchema>;
