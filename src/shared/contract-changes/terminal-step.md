A required action can declare `terminal`: the exact command a step runs, the computers where it may open, and the folder and commit it must run at; its completion can be `{ kind: "terminal" }`, which the command's exit status 0 completes.
A step's card can carry the run-terminal-step host action, whose argument names the task, the step's generation and those computers.
A view that does not list this change gets the step as before: completion `manual` with the label "I ran it", the command added as its last instruction, no `terminal`, and no run-terminal-step action.
A view that lists it gets run-terminal-step only when the window stands in front of a computer the step names.
A captain action can carry `ran`, the run and computer whose exit status 0 completed it; a view that does not list this change gets it without.
The home sends the inf:computer:terminal-step order, which opens the step in that computer's own terminal and answers how it ended, only to a computer that runs work and lists this change.
