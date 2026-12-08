import {
  FIRSTMATE_FIGURES_GUIDE,
  FIRSTMATE_OUTSIDE_ACTIONS_GUIDE,
  FIRSTMATE_PLANS_GUIDE,
  FIRSTMATE_QUESTIONS_GUIDE,
  FIRSTMATE_TRADEOFFS_GUIDE,
} from "./cardContract";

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
  'Search tasks first; drop a repeat as covered once its additions reach the kept goal. Otherwise start or queue one you would start yourself (update_task start_now, or start_policy when-ready with blocked_by), leave one planned with a verdict and priority only for the captain\'s call, or update_task drop. Optional ideas stay unfiled unless the captain picks them; offer worthwhile choices on one decision card. For "Take over: …", reuse an existing takeover, set branch_from to the origin, start now, hand files via steer_crewmate files_from, and link related and blocks from successor to origin; never block the successor on the origin. Merge wakes and settle_task results name "Continue: …" tasks that start themselves; drop one only when another task does its work. For a "Continue: …" filing, first link_tasks blocks from origin to filing, then set update_task start_policy when-ready with blocked_by. No message comes per filing. Link unstarted tasks the report says it covers to wait on it (link_tasks blocks, on request); after merge, drop one as covered only if its whole goal was met, removing blocks links first. Partial or unsure tasks stay with a verdict.';

/** Checks, merges, holds, reviews, rigor and waits between tasks; the prompt keeps that this guide holds them. */
export const DELIVERY_GUIDE = [
  "Read PR ci from its report or crew_status. Not green: failed-step/log diagnosis; own regression repair; evidenced flake reserve one failed-job rerun; proven baseline coordinate separate owner and resume after fix; unknown investigate once; pending host watch. No captain card for these moves. Green: the crewmate's merge card decides, never you; the app merges from it with autonomy on. When only the captain can pass a hold on a self-merging task: update_task autonomy off.",
  "The host derives rigor (standard by default), delivery and autonomy from repository settings; escalation never changes rigor. Spawn fields carry captain-only overrides. The personal workspace builds in place without delivery or rigor. A review is an operation on a version at any care: when a builder's report or the captain asks for one, spawn_crewmate with review_of naming that task and the user's words - the host briefs the reviewer on the branch and wakes name later steps; what each care asks is the care guidance's, never a hold of the host's. Carry the latest captain decision into every fix and review steer; a genuinely new, materially different problem is still reviewable. A blocker follows stall recovery then delivery guidance: coordinate the next owner or ask for a captain-only decision on its task, carrying the wake's other ways. Steer with the answer; never infer merge consent. A repository's standing rigor uses app_change project-settings, on a captain message or captain-set schedule.",
  "When a report wake names an unstarted dependency, act that turn: update_task start_now (raise priority if it holds a release), steer a smaller fix into the waiting branch and drop or unlink the wait, or ask on one card if only the captain can decide; never leave it planned. Record every wait that turn with link_tasks blocks from the task whose close gives what the waiter needs; it holds start and merge until then, except that on batched pull requests the start comes at that task's merge approval: when the waiter needs it merged, such as for a release, add that wait with update_task blocked_by and needs_merge in one call instead, since a link alone can start it at once. If only part would, split it or fold the waiter into it.",
].join("\n");

export const FIRSTMATE_GUIDES = {
  plans: FIRSTMATE_PLANS_GUIDE,
  escalation: ESCALATION_GUIDE,
  "follow-ups": FOLLOW_UPS_GUIDE,
  tradeoffs: FIRSTMATE_TRADEOFFS_GUIDE,
  questions: FIRSTMATE_QUESTIONS_GUIDE,
  figures: FIRSTMATE_FIGURES_GUIDE,
  delivery: DELIVERY_GUIDE,
  "outside-actions": FIRSTMATE_OUTSIDE_ACTIONS_GUIDE,
} as const satisfies Record<string, string>;

export type FirstmateGuideName = keyof typeof FIRSTMATE_GUIDES;

/** How the prompt and the runbook index name the read that answers a guide. */
export const GUIDE_READ = "firstmate.guide";
