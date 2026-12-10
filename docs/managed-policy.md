# Administrator policy

An organization's administrator can turn parts of Infinitary off, or limit them to a list, on a computer they manage, with a policy that the person using it and the repositories it works in cannot loosen.
Each computer reads its own policy, and the home reads every computer's through the computer port (`docs/helper.md`, "A new feature").
The shape and the merge are `src/shared/managedPolicy.ts`; the reader is `src/core/policy/`.

## Keys

| Key | Kind | What it does |
| --- | --- | --- |
| `disableBrowser` | switch | `true` turns off the crew's browser (`docs/task-browser.md`). |
| `disableRemoteAccess` | switch | `true` turns off connections from other devices, and built-in Tailscale (`docs/connection.md`, `docs/devices.md`). |
| `restrictLoopbackMcp` | switch | `true` limits an MCP server, or its sign-in, on this computer to `localhost` or `127.0.0.1` with a written port from 1024 to 65535 (`docs/integrations.md`, "MCP servers"). |
| `disableDiagnostics` | switch | `true` turns off Diagnostics: its install ID, the events waiting and every paired phone's events are dropped, and nothing is kept or sent (`docs/sharing.md`, "The administrator's policy"). |
| `disableUsageConnection` | switch | `true` turns off the person's own reporting connection in Settings > Intelligence: none can be added or edited, and a saved one sends nothing and drops what waits, while it stays saved with Remove still offered (`docs/usage-report.md`, "Under an administrator's policy"). A company's Claude Code reporting setup is not this connection and keeps reporting. |
| `disablePersonalResources` | switch | `true` turns off the person's own global instructions and skills, and their own runbooks, copies of built-ins included (`docs/personal-resources.md`, `docs/runbooks.md`). |
| `disableClaudePluginSkills` | switch | `true` turns off skills from the person's turned-on Claude Code plugins (`docs/personal-resources.md`, "Claude Code plugins"). |
| `disableRepositorySkills` | switch | `true` turns off skills from a working copy's own folders; its `AGENTS.md` or `CLAUDE.md` still loads (`docs/claude-client.md`, `docs/antigravity-client.md`). |
| `disableBuiltInBrowserEngine` | switch | `true` turns off the crew's browser's built-in engine: it opens only in an installed Chrome or Edge, each browser in a fresh profile, under that browser's own managed policy (`docs/task-browser.md`, "Installed browser engines"). `disableBrowser` wins when both are set. |
| `allowedApprovalModes` | allow list of `full`, `auto` and `ask` | The crew's approval modes a person may pick in Settings > General, Crew actions ("Approval modes", below). |
| `autoReview` | named lists `environment`, `allow`, `soft_deny` and `hard_deny` | The rules Claude's reviewer decides each crew action by under Automatic review, in Claude Code's `autoMode` shape: each list holds rules in prose ("Approval modes", below). |
| `updateChannel` | choice of `stable` or `alpha` | Locks the update channel of the computer that updates ("The update channel" below, `docs/alpha.md`). |
| `runbooks` | locks by runbook id | `true` keeps a runbook on and `false` keeps it off, with no switch to change it ("The runbooks key" below, `docs/runbooks.md`). |

Each key declares its kind beside its schema in one table, `POLICY_KEY_RULES`, and a key is added there only with the part it limits.
A key is one of six kinds:

- A switch is a boolean; a source that leaves it out, or sets it to `false`, turns nothing off.
- An allow list names the only things that stay allowed; while no source names it, nothing is limited.
- A block list names things that are blocked; while no source names it, nothing is.
- Named lists are an object of lists, each of rules in prose; while no source names the key, every list is empty.
- A choice is one of the values its key lists, strictest first; while no source names it, the person chooses.
- Locks map each item to `true`, kept on, or `false`, kept off; an item no source names stays the person's to switch.

A list's item is one of the values its key knows, such as a mode; a list item the key does not know is listed in Settings with its source and allows or blocks nothing.
A named list's item is any text that is not blank; a list name the key does not know is listed the same way and adds nothing.
A choice the key does not know is listed in a row of its own, which says it counts as the strictest choice, so a later version's stricter value is never read as a looser one.
A locked item is a runbook's id; an id no runbook here has is listed in the key's row in Settings, and locks nothing until such a runbook is installed.
Every other key a source names is listed in Settings and does nothing, so a policy written for a later version of the app is never half-applied by an earlier one.
A Mac profile's own `Payload…` keys belong to the profile and are not listed.

This page covers reading, reporting and showing the policy; a part that a key turns off says on its own page how it reads the effective policy below.
Diagnostics and the usage report leave only from the computer that keeps the first mate, so `disableDiagnostics` and `disableUsageConnection` follow that computer's own policy alone.

## Sources

Each source is a place an administrator controls.
Nothing under the person's home folder or the app's data is ever a source, and no place is found through the person's own environment alone, since they can change it without an administrator.
The one thing kept in the app's data that counts is a policy address's last good copy ("A policy address" below), and only while a key a source on the computer pins still verifies its signature.
A source that is added can only turn more off, because the strictest value wins, so the one way to loosen the policy is to delete a source; the administrator keeps each policy folder read-only for standard users so no one else can.

| Computer | Source | Kind in the report |
| --- | --- | --- |
| Mac | A configuration profile for the preference domain `com.getinfinitary.infinitary`, read from `/Library/Managed Preferences/com.getinfinitary.infinitary.plist` | `mac-profile` |
| Mac | The same profile installed for this account, read from `/Library/Managed Preferences/<account>/com.getinfinitary.infinitary.plist` | `mac-profile-user` |
| Windows | Values under `HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Infinitary` | `windows-machine` |
| Windows | Values under `HKEY_CURRENT_USER\SOFTWARE\Policies\Infinitary` | `windows-user` |
| Every system | `managed-policy.json` in `/Library/Application Support/Infinitary`, `C:\ProgramData\Infinitary` or `/etc/infinitary` | `file` |
| Every system | Each `.json` file of `managed-policy.d` beside it, read in name order | `drop-in` |

A source on the computer may also name a policy address, which is read and merged as one more source ("A policy address").

## How each source holds a value

| Source | A switch | A list | Named lists | A choice | Locks |
| --- | --- | --- | --- | --- | --- |
| Mac profile | `<true/>` or `<false/>` | An `<array>` of `<string>` items | A `<dict>` whose keys are the list names, each an `<array>` of `<string>` items | A `<string>` | A `<dict>` of `<true/>` or `<false/>` by item |
| Windows key | A `REG_DWORD` of 0 or 1 | A `REG_MULTI_SZ`, or a subkey named for the key holding `REG_SZ` or `REG_EXPAND_SZ` values named `1`, `2`, `3`... in their number order, as Chrome's policies write one | A subkey named for the key holding one `REG_MULTI_SZ` value per list, named for the list | A `REG_SZ` or `REG_EXPAND_SZ` | A subkey named for the key holding a `REG_DWORD` of 0 or 1 named for each item |
| JSON file or drop-in | `true` or `false` | An array of strings | An object whose keys are the list names, each an array of strings | A string | An object of `true` or `false` by item; an empty array is no locks |

A list, and a key's locks, hold at most 256 items of at most 2,048 characters each, as does a choice; a longer list is not cut, since a shorter block list would loosen it, so the source is unreadable.
An item a list repeats counts once.
A Windows list item is read without the spaces around it, through `reg` and PowerShell alike; PowerShell expands an expandable string's `%NAME%` variables where `reg` keeps them as written, so a list item holds none.
A choice is read without the spaces around it.
A Windows subkey whose values are all `REG_MULTI_SZ` is read as named lists, each value's items without the spaces around them.
Any other subkey whose values are neither all numbered `REG_SZ` or `REG_EXPAND_SZ` nor all `REG_DWORD` of 0 or 1, or a key set both as a value and as a subkey, is neither a list nor locks; deeper subkeys are not part of the policy, and a key's default value is never read.

## Reading each source

A Mac profile is read as a file with `plutil -convert json`, never through the person's own preferences domain, which they can write.
A profile value of a type JSON cannot hold, such as a date or data, makes that profile unreadable.
The registry is read with Windows' own `reg.exe` in `C:\Windows\System32` in its 64-bit view; only on a PC with Windows installed elsewhere is it found through `SystemRoot`.
`reg` answers a missing key and a refused one with the same exit code, in the system's language, so it first lists the key's parent `SOFTWARE\Policies`: a hive whose Policies does not list the key has no source, at the cost of one `reg` a hive on a PC with no policy.
Where `reg` cannot list Policies or read a listed key - an organization can block registry tools, `reg` among them, for every account - Windows PowerShell from `C:\Windows\System32` reads every hive `reg` could not answer, in one start, through its registry provider's cmdlets, which that block leaves open; a key neither can read is unreadable.
The script calls only cmdlets and type checks, so it runs in Constrained Language Mode, where AppLocker or WDAC script rules put PowerShell, and it starts without the .NET profiler variables and with its module path pinned to Windows' own modules folder, since a standard user can set either.
Once `reg` has refused, later reads go to PowerShell alone.
A hive with no `SOFTWARE\Policies` key has no source; `reg` cannot list it, so PowerShell answers that, and any other error it meets stays unreadable.
Every program runs with the environment `hostEnv()` gives, and every source is read side by side.

On Windows, `C:\ProgramData\Infinitary` is always read; when `ProgramData` names another folder, that folder's `Infinitary` is read beside it, so a changed environment can only add a source.
`C:\ProgramData` lets every account make a folder in it, and the account that makes a folder owns it and can delete what is put there, so the administrator creates `Infinitary` and its `managed-policy.d` themselves, with standard users allowed only to read.

## The strictest value wins

Each key comes to the strictest value of every source, by its kind (`strictestOf`, `src/shared/managedPolicy.ts`):

- A switch is on - its part turned off - when any source sets it `true` or any source is unreadable.
- An allow list holds only what every source that names it lists, and nothing when any source is unreadable.
- A block list holds what any source lists; an unreadable source adds nothing to it.
- Named lists hold, list by list, every rule any source names; an unreadable source adds nothing to them.
- A choice comes to the strictest value any source sets, the first its key lists, and to that first value when any source is unreadable; `stable` wins over `alpha`.
- An item of a key's locks is off when any source sets it `false`, and on when every source that names it sets it `true`; an unreadable source locks nothing.

So adding a source never loosens any key, and no order of sources can turn back on, allow again, unblock, choose a looser value or unlock what another source set.

A source is unreadable when it is present but could not be read whole: a file that is not JSON or not an object, a known key whose value is not of its kind (a registry value other than the forms above), a list past its caps or holding an item that is not a string, named lists that are not an object of lists, a profile `plutil` cannot convert, a file or folder the app may not open, or a registry key neither `reg` nor PowerShell may read.
An unreadable source turns every switch on, empties every allow list, locks the update channel at Stable and is named in Settings, so the administrator sees which source to fix.
A source that is not there is not a source; a computer with no source at all is unmanaged.

A report carries at most 128 sources, and 64 unknown keys and 64 unknown list items per source; what the keys come to is worked out from every source before the list is cut.

## A policy address

An administrator can serve the policy from an HTTPS address of their own, so a change reaches every computer without pushing a profile or a file again.
A source on the computer names it with three keys, which only such a source reads; in the address's own answer they are listed as keys this version does not apply, so an answer never names another address or its own keys.

| Key | Holds |
| --- | --- |
| `policyAddress` | The address, `https` only, with no user name or password in it; a `#` part is dropped. A Windows value is a `REG_SZ`. |
| `policyKeys` | One to four Ed25519 public keys that may sign the policy, each in base64 as its raw 32 bytes or as its DER public key info, as `openssl pkey -pubout -outform DER` prints it. A Windows value is a `REG_MULTI_SZ`, or a numbered subkey as any list. |
| `policyRefreshMinutes` | How often it is read again, in whole minutes from 15 to 1440; 60 when left out. A Windows value is a `REG_DWORD`. |

A source whose address keys are not of these forms, or that names an address with no keys, is unreadable.
Two sources naming the same address read it once, with only the keys every one of them pins and as often as the most frequent asks.
Staged rollout gives each group of computers, such as an MDM group, a profile naming its own address; the app sends nothing about the computer that would let one address serve groups differently.

### What the address answers

The address answers a JSON object `{ "policy": "<base64>", "signature": "<base64>" }`: `policy` is the policy's exact bytes, a JSON object, and `signature` the Ed25519 signature over those bytes.
The policy holds `serial`, a whole number of 0 or more, an optional `expires`, an ISO time, and any key of the table above but the three address keys; any other key is listed and applies nothing, as in any source.

To make a key and sign a policy with OpenSSL 3:

```sh
openssl genpkey -algorithm ed25519 -out policy-signing.pem
# The value for policyKeys:
openssl pkey -in policy-signing.pem -pubout -outform DER | base64
# Sign policy.json exactly as served, and write the answer:
openssl pkeyutl -sign -inkey policy-signing.pem -rawin -in policy.json -out policy.sig
printf '{"policy":"%s","signature":"%s"}' "$(base64 < policy.json | tr -d '\n')" "$(base64 < policy.sig | tr -d '\n')" > answer.json
```

The signing key stays off every computer the policy manages; a second pinned key lets the administrator move to a new key without a gap.

### How it is read

Each computer reads it at its start and every `policyRefreshMinutes` (`src/core/policy/policyAddress.ts`): one GET with no cookie, sign-in or anything else naming the computer or person, `Infinitary/<version>` as its User-Agent, certificates checked against the computer's trusted list (`computerRoots`, `src/core/trustedRoots.ts`), redirects refused, no conditional header such as `If-None-Match` (an ETag is a token the server chooses, which could tell computers apart), and the whole read held to 10 seconds and 1 MiB.
The read connects to the address directly and goes through no proxy, so on a network that only reaches the outside through a proxy the address gives no answer: the last good copy applies until its `expires`, and the address is unreadable after it or with none.
While it has no good copy and gets no answer, it is tried again each minute.

A copy is accepted only when a pinned key verifies its signature, its serial is not below the last one accepted and it has not expired; it is then applied, and kept as the last good copy in the app's data, in `policy-address/` under the app's folder, one file per address, which the address's reader alone writes.
With no answer - no connection, a certificate the computer does not trust, a timeout or a status other than 200 or a redirect - the last good copy applies until its `expires`.
With no good copy, or an answer with a bad signature, an older serial, an expired copy, a redirect or a body that is not a signed policy, the address is unreadable: every switch on, every allow list empty, the update channel locked at Stable, named in Settings with why.
At its expiry a held copy turns unreadable at once, without waiting for a read.
A kept copy is checked again against the keys pinned now each time it is read, so a copy no pinned key signed, or one edited in place, is not applied; deleting it leaves the address unreadable until it answers, which only tightens.
A person who keeps an older signed copy can put it back in place of a newer one, so `expires` bounds how long an older copy can apply.

At the start, an address with a good copy applies it at once and is read in the background; with none, the owner waits up to 10 seconds for its answer, then starts with the address unreadable and applies the answer when it comes.
An address added while the app runs is read the same way before the policy counts it.

## Approval modes

How much the crew does without a person's yes is one of three modes, least strict first (`src/shared/approvalMode.ts`):

| Mode | In Settings | A Claude crewmate's client runs in |
| --- | --- | --- |
| `full` | Full access | Permission bypass, or auto mode where a Claude Code policy turns bypass off (`docs/harness-policies.md`) |
| `auto` | Automatic review | Auto mode, with `autoReview` passed to its reviewer as flag settings `autoMode`; never bypass |
| `ask` | Ask first | Ask-first mode, where its turn stops, since this version asks no person for each action |

Everyone gets the Crew actions setting in Settings > General, Full access by default, saved on the first mate's computer (`crew-approval-mode`).
The crew runs in the person's pick when the policy allows it, and otherwise in the nearest allowed mode stricter than it, or, when none is stricter, the nearest less strict one (`crewApprovalMode`).
A task's mode reads its effective policy, the strictest of its home's and its computer's (`taskPolicy`; `crewApprovals`, `src/core/policy/crewApprovals.ts`), so a computer that allows only `ask` keeps its tasks there whatever the home allows.

The policy allows every mode while no source names `allowedApprovalModes`, and otherwise only those every source lists.
When nothing is left - sources that share no mode, or an unreadable source, which empties the list - only `ask` is allowed, so a broken policy fails closed.
Automatic review is not allowed while the merged `autoReview` lists hold more than 64 rules in one list or 16,000 characters in all, since Claude's client takes them on its command line, which Windows caps at 32,767 characters with everything else a session passes; the rules are never cut, as a cut deny rule would loosen the review.
The merged rules reach a Claude crewmate in every mode that allows them, since Claude's client also runs auto mode under Full access where its own policy turns bypass off.

Outside Full access only Claude's client takes a crewmate, since only it enforces the mode itself: routing leaves every other model out (`Router` option `crewMode`), a task no Claude model can take waits saying so (`placementCrewActionsWait`), and an open conversation on another backend is let go at its next turn and opens again on a model the mode leaves, or waits.
A Claude conversation keeps the mode and rules it opened under in its instructions and its client, so when they change, either way, it too is let go at its next turn and opens again under them (`approvalLeftOut`, `src/core/orchestrator/useOnHold.ts`).
The Models board marks each model left out with a dashed outline and a note naming the mode.
A crewmate's instructions name the mode when it is not Full access (`crewApprovalNote`, `src/core/pi/piResources.ts`).

The home works out each crewmate's mode and rules and sends them to the computer that runs it, at the open and with each prompt (`crew-approval.md`); that computer holds them to its own policy ("A session's own computer", below), and its Claude client asks for the mode that gives.
A computer that does not list the change would run its crewmate with full access, so outside Full access, or under review rules, the home sends a crewmate there no message, and the task waits, started, for that computer to update or for the crew to return to Full access with no review rules (`approvalRefusal`, `src/core/placed/placedSpecs.ts`); its conversation still opens there, with no approval, and runs nothing until a message is sent.

## Read before anything starts, then kept current

`createManagedPolicy` (`src/core/policy/managedPolicy.ts`) reads every source before it answers, and the home's `createServices` awaits it before it builds the services that start a browser or a listener; a computer that runs work's `startHelper` awaits it before it opens its connection to the home.
Its owner then watches each source's folder and reads them again every 30 seconds, since the registry has no watch and a folder made later is only watched once a read finds it.
A change is applied at once, whichever way it goes: turning a key off and turning it back on both take effect without a restart.

## On every computer

The owner is built once for every computer (`docs/helper.md`, "A new feature").
The home's own adapter answers `Computer.policy()` with its owner's current policy.
A computer that runs work says its policy over `inf:work:policy` when it reaches the home and on every change, once both sides support the `managed-policy` contract change; the device adapter answers with what it last said, or null before it said anything.
A report carries its policy addresses in `addresses`, beside `sources`, so a side that reads only the six kinds of `sources` still reads it, and `effective` counts them either way (`policy-address.md`); a report carries at most 16 addresses, with what they come to worked out from every one.
To a home that does not list the `managed-policy-lists` change it says only its switches, in the shape that home reads (`policyForHome`, `src/core/policy/reportPolicy.ts`), so a list key there is applied by that computer alone; a home reads an older computer's report as no allow limit, nothing blocked and no unknown list items.
A task's effective policy is the strictest of its home's and its computer's, key by key by the same rules (`taskPolicy`, `src/core/policy/computerPolicies.ts`), so a home's policy reaches work it sends to other computers, and a computer's own policy holds for work sent to it.
MCP servers run only on the home, so `restrictLoopbackMcp` reads the home's own policy, followed as it changes (`startHomeIntegrations`).
A side built before that key sends no value for it, which reads as off (`restrict-loopback-mcp.md`).
A crew session's approval mode and runbooks are worked out once more where it runs ("A session's own computer", below), so a computer's own policy holds even before its home has read it.
Diagnostics and the reporting connection leave from the computer that keeps them, so each key reads that computer's own policy (`startHomeSharing`, `usageReportRoutes`); a side built before them sends no value, which reads as off (`policy-locked-switches.md`).

## A session's own computer

One function gives every crew session its approval mode and runbooks: what the home sent, held to the policy of the computer that runs the session, the strictest winning (`sessionPolicy`, `src/core/policy/sessionPolicy.ts`).
The home calls it with the task's policy as it opens a session (`crewSessions.ts`), and a computer that runs work calls it with its own policy at each open, and for the mode at each prompt (`sessionHost.ts`).

- The mode is the least strict one at least as strict as the home's that the computer's own policy allows, or `ask` when none is; the review rules are both sides' together, and Automatic review leaves when they are past their caps.
  A home that sends no approval, as an older home does, or as any home sends Full access, gets the computer's own policy that way, never Full access the policy does not allow.
- While its own policy keeps the crew outside Full access, a session whose model is not Claude's is refused there, at its open and at each prompt, since only Claude's client enforces a mode; the home's next open routes it again (`approvalModelRefusal`).
  A stricter mode the home sent alone is the home's routing to hold, since it places only Claude crewmates outside Full access.
- The home names each runbook it serves a session, by id and source, in the open's `runbooks` (`session-policy.md`).
  The runbooks' text is already in the instructions the home wrote, so a runbook the computer's own policy keeps off, by a lock or by `disablePersonalResources` on a person's own runbook, cannot be taken out there: the open is refused with words naming the runbooks (`SessionPolicyRefusal`), and it opens once the home serves it without them, which it does as soon as it has read that policy.
  A home without the change names no runbooks, and the computer refuses its crew sessions only while its own policy locks a runbook off.

## A refused change

Every writer of a part a key turns off refuses with `PolicyLocked` (`src/shared/managedPolicy.ts`), which carries the key and a reason naming the organization and the setting, in the person's language.
The sharing service refuses turning Diagnostics on, while turning it off is the person's own choice and is taken, and the reporting connection refuses a save; a window, the first mate's settings actions and any other caller reach these through the same channels, so they read the same refusal.
Removing a saved reporting connection is never refused, since it only stops sending and forgets.

## The skill and personal-resource keys

These three keys hold crew sessions, read at each session's open from the task's policy, so a key turned on or off applies at that task's next open.
A conversation already open keeps what it read until it opens again.

- `disablePersonalResources`: `crewSessions.ts` opens every crew session without personal resources, and a computer that runs work reads neither the home's kept copy nor its own home folder when its own policy sets the key (`sessionHost.ts`).
  `PersonalSync` sends a computer nothing while the key holds for it.
  Global instructions and skills in Settings > Intelligence is a locked row (see "In Settings"); turning it on, from Settings or the first mate's `personal-resources` action, is refused with `PolicyLocked`.
  The person's own runbooks stop serving: each one's row in Settings > Runbooks is a locked row that also says a built-in its copy replaced is used, and a built-in that a turned-on copy replaced serves in its place, unless a runbook the policy locks on replaces it too (`Runbooks`).
  Copying a built-in is refused.
- `disableClaudePluginSkills`: `personalPluginSource` serves no plugin, so `personalSet` sends no plugin files and no session reads a kept plugin.
  A computer too old to leave plugin skills out is asked for no personal resources at all (`askedSpec`).
- `disableRepositorySkills`: the crew session's spec carries `noRepositorySkills`, and `projectResources.ts` lists no skill from the working copy for Claude's staged project skills, Pi's loader, Antigravity's instructions and the name precedence beside personal skills.
  The working copy's instruction file still loads, the runbook skills the app serves still do, and the crewmate's prompt says that the policy keeps project skills out instead of naming them.
  The personal workspace's seeded skills are the app's, so a task there keeps them.
  A computer whose version cannot leave project skills out takes no turn: the task waits, open, for its update and carries on by itself once it lists `policy-skill-switches` (`docs/helper.md`, "Waiting for its update").
  Antigravity loads a working copy's own Antigravity skills itself, and a crewmate agent with `inheritCustomizations: false` still hands them to its model, so no Antigravity crewmate starts under this key; the refusal names the policy and says Claude models and the other providers' models still run (`docs/antigravity-client.md`).

A computer that says its policy from an earlier version names none of these keys, which read as `false` for it; its home's own policy still holds for work it sends there.

## The update channel

`updateChannel` locks the channel of the computer whose copy updates, read from that computer's own policy (`lockedChannel`, `src/core/update/channelLock.ts`); the person's saved choice stays saved for when no policy locks it.

- A direct Mac copy, a Windows PC and a Linux copy read only the locked channel's releases, and the Update channel row in Settings > General shows its value and sources in place of Stable and Alpha.
  Changing the channel, from Settings or the first mate's settings actions, is refused with `PolicyLocked`.
  A copy on an alpha locked to Stable is offered nothing older: it waits for the next stable newer than itself.
  A lock that changes lets go of what the last channel found, as a person's change would, unless an update is already being installed.
- A Homebrew copy follows its cask, and its row names that cask; under a lock to the other channel it is offered the commands that move it to the locked channel's cask once that cask's release is newer than the copy.
- A Linux copy from a package recipe shows the lock with the command that updates it from the locked channel.
- An app open on another computer reads that computer's own policy beside its window: locked to Stable, it does not follow a home on an alpha, and tells the home why (`policy`, `docs/view.md`, "Following the home's version").
  A home built before `policy-locked-values` hears `installation` with the policy's words as the problem.
- A computer that runs work refuses an update to an alpha while its policy keeps it on Stable (`policy-stable`, `fromHome.ts`), and the home's Update says why: the home checks the policy that computer said before it sends anything (`Computers.update`), and the computer checks its own again when the update arrives, for a home that did not.
  A computer on Ubuntu's package reads no reason and is told nothing by an older home.

A policy that cannot be read locks the channel at Stable everywhere this section names, as an unreadable source does.

## The runbooks key

`runbooks` locks runbooks by id on the home, where they serve from (`Runbooks`, `src/core/runbooks/runbooks.ts`).
A task's runbooks serve under the strictest of its home's locks and those its computer said (`crewServing`), so a runbook a computer that runs work locks off serves to no crewmate there, and one it locks on serves to its crewmates when the home has it; the computer refuses a session the home served a runbook its own policy keeps off ("A session's own computer").
A runbook locked on serves whatever its switch says; one locked off serves nowhere.
A locked runbook's switch is refused with `PolicyLocked` naming that runbook, from Settings, the first mate's `runbook` action and every other caller of `Runbooks.set`; installing a runbook from a plugin leaves a locked one's switch as it is.
A runbook locked on turns off a built-in it replaces that no lock names; that built-in's row names the runbook kept on in its place, with no switch, and `Runbooks.set` refuses it with the same words.
`disablePersonalResources` wins over a lock that keeps a person's own runbook on: the runbook serves nowhere, and its row says the organization turned the person's own runbooks off.
A built-in locked off can still be copied into the person's own runbooks, through the first mate's runbook copy action (`Runbooks.copy`), and the copy is the person's own runbook with the same guidance; only `disablePersonalResources` keeps such a copy from serving, so a policy that keeps a built-in off sets both keys.
The Set by your organization row lists such a personal runbook as kept off while `disablePersonalResources` holds, as its own row reads.

## In Settings

Settings > General shows a Set by your organization section only on a computer some source manages, with one read-only row per key a source names: what a switch turns off or limits, what a list allows only or blocks, or how many review rules each named list holds, and the sources behind it.
While `disableBrowser` is on too, the Built-in browser engine row says the crew opens no browser at all, since that key wins, so it never offers an installed Chrome or Edge beside a Task browsers row that reads Off.
An unreadable source, a source with unknown keys, a source with unknown list items and a source with unknown choices each get a row naming the source.
Where the organization's managed Claude Code settings name a collector the app can send to, the section shows on that computer too, with a row naming its host as where usage and error reports go (`usage.reporting`'s `managed`; `docs/usage-report.md`, "Errors, the heartbeat and kept batches").
Each policy address gets a row naming the address, the serial of the last copy accepted and when it last answered, marked Applied or Unreadable, and while it is unreadable, why.
The rows have no switch; nothing a person does in the app changes them.
The Update channel row names the channel and what it means, and the Runbooks row names the runbooks kept on and off, and those not installed here by their ids.
The window reads the policy over `inf:policy:get` and follows the `inf:policy` push.

A setting a key locks also changes where it lives: its row shows its value, such as Off, in place of its control, with a line under it naming the sources that set it, as a value a repository's own settings file sets does (`docs/project-files.md`, "In Settings and on the phone").
The pieces are `useManagedPolicy`, `PolicyLockedValue` and `PolicyLockedLine` (`src/renderer/src/settings/policyLock.tsx`), so every locked row reads alike.
Settings > General's Diagnostics and Update channel rows, Settings > Intelligence's Usage reporting and Global instructions and skills rows, and each personal or locked runbook's row in Settings > Runbooks use them, the Update channel row with the sources its update status carries (`PolicySourcesLine`); the reporting row keeps Remove beside its value while a connection is saved, the one button Tab reaches there, and offers no Add or Edit.
No phone page shows Diagnostics, Usage reporting or the update channel, and the phones' Settings shows no Global instructions and skills row; the phone's Runbooks page carries the personal runbook's policy words on that row's line, and keeps a locked runbook's switch with the organization's words under it while the home refuses its change (`phonePages.ts`).
Settings > General's Crew actions row offers the three modes in a select, with a mode the policy does not allow shown but not pickable, a line naming the mode the crew runs in when the pick is not allowed, and the sources behind the limit; setting a mode the policy does not allow is refused with `PolicyLocked`, from the window and the first mate's `crew-actions` action alike.

## In a journey

An unpackaged run with `INFINITARY_MANAGED_POLICY_DIR` set reads every source from that folder instead of the system's places: its `Managed Preferences/` folder stands in for the Mac profiles, and the folder itself holds `managed-policy.json` and `managed-policy.d/` (`src/core/standIns.ts`).
A packaged app never reads it.
Every journey's launch (`tests/e2e/launch.ts`), every Vitest run (`tests/helpers/vitestGlobalSetup.ts`) and every phone test run (`scripts/test-phone.ts`, `scripts/phone-test-home.ts`) set it to a folder no source is in unless the test names its own, so no test reads the computer it runs on.
