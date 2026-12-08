# Situational first mate guides load on demand

INF-10098, part of INF-10069's approved plan: every first mate request carried passages only some turns need, every on runbook's first-mate guide among them, so the fixed part a model reads before the first word of conversation was larger than the rules every turn needs.

What the first mate is now told:

- The core keeps every rule a turn always needs, and a GUIDES line names each of its own guides and the moment it is read: plans (a choice, Start or build words on a plan or answer card, or authorized work to file or start, before any create_task, update_task or link_tasks it brings), escalation and follow-ups (as the core's escalation and follow-ups lines say), tradeoffs (before a question whose options differ under two or more whole-product qualities), questions (before a card with a question's fields), figures (before a card that draws a figure), delivery (a hold, a review, a blocker or rigor beyond the core's rules, or a wait between tasks) and outside-actions (words that make an outside action wait on work finishing, a tag wait, or whether merged work shipped).
- A guide is read whole, before the turn's first other tool call, with `app_state` read `firstmate.guide` and its name, and read again after a summary of the conversation. The read's `about` says the same.
- After the instructions, the runbook text is an index: one line per on runbook with a first-mate guide, its id, name and the moment it is read (`firstmateWhen` in the runbook's manifest, else its description). The same read answers a runbook's guide whole by its id or name. While the built-in is off, a person's on copy that replaces it says so on its line, and a read of the built-in's id answers the copy; with both on, the read answers the built-in.
- The plans guide holds HANDOFF's planning and start passages; the tradeoffs guide holds the tradeoff-table rule of the card authoring text, which crewmates still read in their own card rules; the escalation and follow-ups guides hold the core's escalation and filing triage passages, while the core keeps never dropping a filing by age and the release-cut re-check. The delivery guide holds the core's review, override and self-merging hold rules and the follow-ups line's waits between tasks; the core keeps the checks, merge, rigor and blocker sentences, protected ones among them, and says other holds, reviews, rigor and waits between tasks follow the guide. The questions and figures guides hold the card authoring text's question-field and figure-drawing rules, and the outside-actions guide its passage on outside actions that wait on work; crewmates still read the question and figure rules in their own card rules. Each moved word for word.
- The answer-closed wake and the create and start refusal say to follow HANDOFF and the plans guide.
- A complete context says once how a later one reads; a later context's delivery is the one word `changes`.

The rule's homes: each guide's moment is said once, in the core's GUIDES line or the runbook index; the read's mechanics are said once, in the GUIDES line.
No typed tool is added.

The fixed part the budget measures (core and tools, no runbooks) falls from 22,328 tokens to 19,623, and every on runbook's guide, about 5,000 tokens with the default runbooks on, leaves every request for an index of about 300.
The first mate's budget falls from 29,658 to its derived 19,772, so the smallest local window promises a 33,476-token conversation.
