# Rarely needed field details move to the guides that already open at their moment

The prompt-budget check on main failed with the first mate's core 474 tokens over its budget; this trim restores about 500 tokens of room and leaves 19 under the budget.

- `update_task`'s `hold` parameter keeps one sentence of what a hold is and says the delivery guide holds its fields and rules. The guide, read whenever a hold, a review, a blocker or a wait comes up, now carries the former parameter text word for word.
- `update_task`'s `start_plan` keeps its first sentence; the shape of its `changes` field now sits in a new start-plan guide, read before `update_task` `start_plan`.
- `create_task`'s `side_effect` and `moment` keep their first clause and point to the outside-actions guide, which now carries their former rules word for word.
- Shorter wording, same meaning: the emote list, the `ask_id` lines of `emit_card` and the work tools (each still says it takes every id the message answers, and that the work carries their pictures), the Wrapped action sentence, `unstick`, `moment_tag`, and the `intelligence` field.
- `tasks` no longer lists its filter names, which its parameters name.

Every other rule is unchanged. Each moved rule has one home: the guide named in its tool field.
