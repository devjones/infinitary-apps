# A branch the captain names and a review's fields move to the delivery guide

The prompt-budget check on main failed with the first mate's core 40 tokens over its budget (19,812 against 19,772), after `merge_from` added three bare parameters.
This trim leaves it at 19,651, 121 under; no crewmate reading changes.

- `spawn_crewmate`'s `into` keeps what it is and when it is set, and points to the delivery guide, which now carries its three former rules word for word: where the branch must live, that such a change opens its own pull request and merges alone at the captain's click, and that a branch for all of a project's work is the project's working branch.
- `spawn_crewmate`'s `shape.review_of` keeps what it is and points to the delivery guide, which now carries its former fields word for word: pass the user's original words and the same repo_id, and omit runs_on_ask.
- The core's GUIDES line names the new moment for the delivery guide: a branch the captain names for work. It costs about 9 tokens.
- `spawn_crewmate`'s `shape.skipped_plan_because` no longer lists the sequences guide's tests, which that guide says whole and which the first mate reads before it starts project work.
- `create_task`'s and `steer_crewmate`'s `ask_id` say "As spawn_crewmate's ask_id.", whose words they repeated.

Each moved rule has one home, held by the fixed-context ledger: the delivery guide (`into` and `review_of` rules) and the sequences guide (when the plan is skipped).

## The marked list from node scripts/served-sentences.ts

Crewmate: 0 sentences removed or altered. First mate: 9.

1. Prompt, the GUIDES line: kept. It says all it did and adds "a branch the captain names for work" to the delivery moment.
2. `shape.skipped_plan_because`: dropped as a repeat, "one nameable place, no changed rule, state or meaning, and a result checkable by looking". The copy that stays is the sequences guide's "Skip the plan only when you can name one place the change touches, no rule, state transition, or meaning changes, and the result is checkable by looking."
3. `shape.review_of`, "pass the user's original words and same repo_id": moved to the delivery guide, "review_of: pass the user's original words and same repo_id."
4. `shape.review_of`, "It runs on its builder's computer: omit runs_on_ask.": moved to the delivery guide, word for word.
5. `into`, "It must be a branch where the project lives, never infinitary-batch/ or the task's own branch, and never on the personal workspace.": moved to the delivery guide, "into, when the captain names a branch for one piece of work (spawn_crewmate, create_task or update_task): it must be a branch where the project lives, ...".
6. `into`, "A change going into a branch other than the project's own opens its own pull request and merges alone at the captain's click, even on a batched project.": moved to the delivery guide, word for word.
7. `into`, "When the captain names a branch for all of a project's work, offer the project's workingBranch instead.": moved to the delivery guide, word for word.
8. `steer_crewmate`'s `ask_id`: kept. "As spawn_crewmate's ask_id." points to the same words, still served on `spawn_crewmate`.
9. `create_task`'s `ask_id`: kept, as 8.

Dropped instructions: none. Item 2 removes only a copy of words the sequences guide still serves.
