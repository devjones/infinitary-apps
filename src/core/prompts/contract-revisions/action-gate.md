# One action gate for every model

Every crewmate call now passes one action gate on every model - Claude's client, Pi and Antigravity - so Crew actions no longer keeps the crew on Claude alone (docs/action-gate.md).
This came from the enterprise controls plan's part action-gate, under the captain's answer that the reviewer is a decision model use case, measured by evals, and that Infinitary's reviewer steps aside when Claude Code's own auto mode reviews each call.

What changed for the first mate:

- The `crew-actions` catalog line no longer says only Claude models work under Automatic review or that crew work stops under Ask first: Automatic review has a reviewer decide each command, web request and outside edit, and Ask first holds each of those for the captain's yes on a consent card.
- Routing no longer leaves every model but Claude's out outside Full access, and no task waits with words naming Crew actions.
- A crewmate's turn no longer stops because Crew actions is Ask first: the `permission_mode:ask_first` refusal and its feed words are gone.
- `emit_card`'s `allows` takes `gate`, the action key a stopped call's refusal gave: the captain's yes on that card lets that exact call run once. Its home is the `allows` parameter.

- A new wake, `actions-stopped`, tells the first mate when the gate stopped a crewmate's calls three times in a row, once until one of its calls runs: it reads the task's Action gate lines, steers the crewmate off a workaround, and sees that one consent card asks for a call only the captain can allow. Its home is `src/core/orchestrator/noticeWakes.ts`.

Homes: the catalog line in `src/shared/crewActionsActions.ts` and the `allows` parameter in `src/core/pi/cardTool.ts`.
The fixed context grows by about 30 tokens (characters / 4): the `gate` sentence, less the shorter catalog line.

A crewmate's instructions, outside the first mate's contract, also change the line naming the mode when it is not Full access (`crewApprovalNote`): a stopped call is never worked around, and its consent card names the action key in `allows.gate`.
A stopped call's tool result says the same, with the call's key (`blockedText`, `src/core/policy/actionOrder.ts`).

Served sentences altered:

- [altered] the `crew-actions` catalog line, its `"auto"` and `"ask"` parentheses, as above.
- [altered] `crewApprovalNote`, both modes, as above.
- [added] the `actions-stopped` wake's words, as above.
