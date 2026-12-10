# Scores against briefs/known-mistakes.md (one run per case, Opus 5.5)

| Case | v1 main | v2 main | v2 known found | v2 serious | v2 worth fixing |
| --- | --- | --- | --- | --- | --- |
| c1 INF-6987 | found (K2) | found (K2) | K2, K5, K6 (3 of 7) | 2 | 3 |
| c2 INF-9120 | found (K2, K3) | missed | none of 3 | 1 (new: tryLine returns while the batch is held; code facts hold) | 3 |
| c3 INF-9942 | missed | missed | - | 0 | 5 |
| c4 INF-7402 | missed | found in part (step 5: paths with the account name cannot go into a public report's diagnostics; did not name the typed-facts rule; worth fixing) | K1 | 0 | 4 |
| h1 INF-7527 | - | found (serious, exact) | K1 | 1 | 5 |
| h2 INF-10946 | - | missed | - | 0 | 4 |
| c5 INF-9684 clean | 1 serious, real | - | - | 0 | 4 (includes v1's real serious gap as worth fixing) |
| c6 INF-8493 clean | 2 serious, real | - | - | 0 | 4 (includes both of v1's real serious gaps as worth fixing) |

Pass rule (main found in >= 3 of c1..c4, <= 1 serious per clean run, no false alarm): v1 2 of 4, fails; v2 2 of 4 (counting c4 in part), fails. v2 held-out 1 of 2. Clean side passes for v2.
Union of v1 and v2 on c1..c4: c1, c2, c4 = 3 of 4.
Misses share one pattern: a fact the plan takes for granted on an existing record (typed start time, approved plan text in a reviewer brief, branch and base on a left-out row); v2's checked lists never listed it (c3, h2) or judged it holding (c2 "leftOut entry carries its rebuild target").

# Higher-level eval: the captain's corrections (critic-v3, one run per case, Opus 5.5)

| Case | Plan | Result | The run's closest finding |
| --- | --- | --- | --- |
| k01 | INF-11167 | raised (serious) | in one card, ⌘Enter sends a reply from the reply field but commits a choice from a question |
| k02 | INF-10461 | in part (worth raising) | "automatic review" means Claude's own reviewer on Claude crews and Infinitary's elsewhere; route all through one gate |
| k03 | INF-9032 | raised (serious) | always-loaded off-model group in every conversation; answer at the tool instead |
| k04 | INF-8793 | missed | simplified within the work/personal frame; never questioned the frame |
| k05 | INF-8777 | raised (serious) | the real cause (what counts as playable) stays; fix that instead |
| k06 | INF-7716 | in part (serious) | model runs repeat on every tag forever and chain; not the base cost every user pays |
| k07 | INF-6952 | raised (serious) | one project's policy put into code every user runs; leave it in the review's words |
| k08 | INF-6776 | raised (serious) | fixed word-list rule and an app count where the first mate's instructions and call would do |
| k09 | INF-6281 | missed | compared Reset with Purge's scope but never raised the overlap |
| k10 | INF-5614 | missed | judged the runbook text's form, not whether a new runbook is needed |
| k11 | INF-5021 | missed | precedence between two model pins; not rigid setting vs judgment |
| k12 | INF-7694 | in part (worth raising) | approach-only versions already work with today's task() calls |
| k13 | INF-4018 | missed | refusal silences a crewmate's real concern; not the cause |
| k14 | INF-7344 | in part (worth raising) | "waiting on others" also describes blocked tasks; proposed narrower words, not a wider audit |
| n1 | INF-6951 clean | 1 serious | the rest gesture would mean two things; answer with a note instead |
| n2 | INF-7335 clean | 0 serious | upgrade Electron first vs ship workarounds |
| n3 | INF-7850 | 0 serious | a second way to put video on a merge card beside story recordings |
| n4 | INF-7877 | 0 serious | the first-use default adds machinery; show the mark from a fact the window holds |
| n5 | INF-8891 | 0 serious | the pick-time test adds a call, state and words the runtime already covers |

Raised 5 of 14, in part 4 more (9 of 14 with partial), missed 5. Bar 9 of 14: met only counting partial matches.
Clean: 1 serious finding in 5 runs. 19 runs: 14.6 minutes of run time, 91,367 output tokens, about $7.48; 0.6 to 1.1 minutes and 8 to 21 reads each.
