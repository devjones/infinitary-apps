# Can run and Runs your first mate as switches

Part 3 of the plan for a computer's switches (Can control your first mate, Can take work, Can run your first mate, Runs your first mate), from the captain's ask that "runs first mate" be active on one computer only.
Moving the first mate and keeping a copy of its record are now two switches on a computer's row in Settings → Devices, and the ⋯ menu no longer holds them.
The `home-move` line now says turning on that computer's Runs your first mate shows what differs after the move, and its card says this computer would still control the first mate and keep a copy.
The `standby-keep` line now says only the captain's turning on that computer's Can run your first mate starts a copy, and its card says to turn it on in that computer's row.
The `keep-home` card says the other stops running the first mate and keeps a copy, where it said it steps down.
Each line is read through `app_state`, so the fixed context does not grow.
These lines are not in the prompt or a tool's description: `node scripts/served-sentences.ts` lists no served sentence removed or altered.
