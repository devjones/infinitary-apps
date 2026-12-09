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
 * screen; the person did not confirm and nothing changed; or no request was
 * sent to the home, although local worker cleanup may already be complete.
 * An unfinished reset stopped at local cleanup or sent a request without
 * receiving the home's commitment. Neither outcome arms the local wipe.
 */
export const resetAnswerSchema = z.strictObject({
  outcome: z.enum(["restarting", "kept", "unreached", "unfinished"]),
});
export type ResetAnswer = z.infer<typeof resetAnswerSchema>;
