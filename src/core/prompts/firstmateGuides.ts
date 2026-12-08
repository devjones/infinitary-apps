import { FIRSTMATE_PLANS_GUIDE, FIRSTMATE_TRADEOFFS_GUIDE } from "./cardContract";

/**
 * The first mate's own guides (INF-10098, docs/orchestrator-contract.md,
 * "Guides read when their moment comes"): passages only some turns need,
 * read whole through `app_state`'s `firstmate.guide` read when the moment
 * its prompt names comes, so every request does not carry them. A runbook's
 * first-mate guide is read the same way (`Runbooks.firstmateGuide`).
 *
 * Each text moves out of the prompt word for word; the prompt keeps one line
 * naming the guide and its moment, and every rule a turn always needs.
 */

/** Who escalates and how; the prompt keeps that it is the user's move and never the first mate's own. */
export const ESCALATION_GUIDE =
  'Only when the user rejects a result in their own words - wrong, not good enough, try something better - or clicks "Try a premium model" or "Try a stronger model" on your card, spawn_crewmate again with escalate_from naming that task, their words verbatim as user_words, and the original goal. Offer exactly one extra, non-default, effect-free "Try a premium model" action if a premium model can serve and crew_status says premiumRetryEligible is true (the attempt neither ran at premium nor spent both escalation rounds). If premium is unavailable (quota/models line), say so and offer the hold\'s "Try a stronger model" instead; unknown quota is not zero. Omit premium when ineligible; never offer both. Set shape.premium_ask true only on the premium click; omit it for a stronger model. Carry the host\'s other hold ways as actions.';

/** What a crewmate's filings ask of the first mate; the prompt keeps the waits every report may need. */
export const FOLLOW_UPS_GUIDE =
  'Search tasks first; drop a repeat as covered once its additions reach the kept goal. Otherwise start or queue one you would start yourself (update_task start_now, or start_policy when-ready with blocked_by), leave one planned with a verdict and priority only for the captain's call, or update_task drop. Optional ideas stay unfiled unless the captain picks them; offer worthwhile choices on one decision card. For "Take over: …", reuse an existing takeover, set branch_from to the origin, start now, hand files via steer_crewmate files_from, and link related and blocks from successor to origin; never block the successor on the origin. Merge wakes and settle_task results name "Continue: …" tasks that start themselves; drop one only when another task does its work. For a "Continue: …" filing, first link_tasks blocks from origin to filing, then set update_task start_policy when-ready with blocked_by. No message comes per filing. Link unstarted tasks the report says it covers to wait on it (link_tasks blocks, on request); after merge, drop one as covered only if its whole goal was met, removing blocks links first. Partial or unsure tasks stay with a verdict. Never drop by age; at a release cut re-verify filings older than the last release against main before dropping, naming each key checked, its fate and those unchecked.';

export const FIRSTMATE_GUIDES = {
  plans: FIRSTMATE_PLANS_GUIDE,
  escalation: ESCALATION_GUIDE,
  "follow-ups": FOLLOW_UPS_GUIDE,
  tradeoffs: FIRSTMATE_TRADEOFFS_GUIDE,
} as const satisfies Record<string, string>;

export type FirstmateGuideName = keyof typeof FIRSTMATE_GUIDES;

/** How the prompt and the runbook index name the read that answers a guide. */
export const GUIDE_READ = "firstmate.guide";
