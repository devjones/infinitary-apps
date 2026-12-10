# A rule wanted now is kept until the task that builds it merges

The Dec 9 session audit's finding 1, which the captain started.
On Dec 8 the captain gave a rule for later work and asked for a build that makes it permanent.
The flagged-correction wake said a current product request alone need not become a direction, so the first mate set it aside, and the captain repeated the rule twice before the build merged.

What the first mate is now told:

- The flagged-correction wake: when the captain wants the rule applied now and also asked for a build that makes it permanent, offer it with `untilTask` naming that build's open task; the app retires it when that task merges.
- `correction_case` takes `untilTask` on `offer`, and its saving wakes and its `recover` answer name the offer's task, so the save carries it.
- The `direction` line of `app_change` takes `until: {task}` on add and revise: the app retires the direction at that task's merge and tells the first mate if the task closes unmerged; a revise without it keeps the current one, and `until: null` clears it.
- A new wake, `direction-until-unmerged`, says a direction's task closed without merging, so the direction still stands, and asks the first mate to move it to a task now carrying the build or to ask the captain whether to keep or retire it.
- Served directions name the task as `"until": "<key> merges"`, and the directions block adds one line saying what that means only when a direction carries one.

Homes: the offer rule is the flagged-correction wake; the field's meaning is the `direction` line and `correction_case`'s `untilTask` parameter; the unmerged close is its own wake.
The first mate's fixed context grows by about seventy tokens for the `direction` line's sentence and the parameter description.
