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

Each key declares its kind beside its schema in one table, `POLICY_KEY_RULES`, and a key is added there only with the part it limits.
A key is one of three kinds:

- A switch is a boolean; a source that leaves it out, or sets it to `false`, turns nothing off.
- An allow list names the only things that stay allowed; while no source names it, nothing is limited.
- A block list names things that are blocked; while no source names it, nothing is.

A list's item is one of the values its key knows, such as a kind of device; a list item the key does not know is listed in Settings with its source and allows or blocks nothing.
No key this version applies is a list yet.
Every other key a source names is listed in Settings and does nothing, so a policy written for a later version of the app is never half-applied by an earlier one.
A Mac profile's own `Payload…` keys belong to the profile and are not listed.

This page covers reading, reporting and showing the policy; a part that a key turns off says on its own page how it reads the effective policy below.
Diagnostics and the usage report leave only from the computer that keeps the first mate, so `disableDiagnostics` and `disableUsageConnection` follow that computer's own policy alone.

## Sources

Each source is a place an administrator controls.
Nothing under the person's home folder or the app's data is ever a source, and no place is found through the person's own environment alone, since they can change it without an administrator.
A source that is added can only turn more off, because the strictest value wins, so the one way to loosen the policy is to delete a source; the administrator keeps each policy folder read-only for standard users so no one else can.

| Computer | Source | Kind in the report |
| --- | --- | --- |
| Mac | A configuration profile for the preference domain `com.getinfinitary.infinitary`, read from `/Library/Managed Preferences/com.getinfinitary.infinitary.plist` | `mac-profile` |
| Mac | The same profile installed for this account, read from `/Library/Managed Preferences/<account>/com.getinfinitary.infinitary.plist` | `mac-profile-user` |
| Windows | Values under `HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Infinitary` | `windows-machine` |
| Windows | Values under `HKEY_CURRENT_USER\SOFTWARE\Policies\Infinitary` | `windows-user` |
| Every system | `managed-policy.json` in `/Library/Application Support/Infinitary`, `C:\ProgramData\Infinitary` or `/etc/infinitary` | `file` |
| Every system | Each `.json` file of `managed-policy.d` beside it, read in name order | `drop-in` |

## How each source holds a value

| Source | A switch | A list |
| --- | --- | --- |
| Mac profile | `<true/>` or `<false/>` | An `<array>` of `<string>` items |
| Windows key | A `REG_DWORD` of 0 or 1 | A `REG_MULTI_SZ`, or a subkey named for the key holding `REG_SZ` or `REG_EXPAND_SZ` values named `1`, `2`, `3`... in their number order, as Chrome's policies write one |
| JSON file or drop-in | `true` or `false` | An array of strings |

A list holds at most 256 items of at most 2,048 characters each; a longer list is not cut, since a shorter block list would loosen it, so the source is unreadable.
An item a list repeats counts once.
A Windows list item is read without the spaces around it, through `reg` and PowerShell alike; PowerShell expands an expandable string's `%NAME%` variables where `reg` keeps them as written, so a list item holds none.
A Windows subkey with any value not numbered or not a `REG_SZ` or `REG_EXPAND_SZ`, or a key set both as a value and as a subkey, is not a list; deeper subkeys are not part of the policy, and a key's default value is never read.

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

So adding a source never loosens any key, and no order of sources can turn back on, allow again or unblock what another source set.

A source is unreadable when it is present but could not be read whole: a file that is not JSON or not an object, a known key whose value is not of its kind (a registry value other than the forms above), a list past its caps or holding an item that is not a string, a profile `plutil` cannot convert, a file or folder the app may not open, or a registry key neither `reg` nor PowerShell may read.
An unreadable source turns every switch on, empties every allow list and is named in Settings, so the administrator sees which source to fix.
A source that is not there is not a source; a computer with no source at all is unmanaged.

A report carries at most 128 sources, and 64 unknown keys and 64 unknown list items per source; what the keys come to is worked out from every source before the list is cut.

## Read before anything starts, then kept current

`createManagedPolicy` (`src/core/policy/managedPolicy.ts`) reads every source before it answers, and the home's `createServices` awaits it before it builds the services that start a browser or a listener; a computer that runs work's `startHelper` awaits it before it opens its connection to the home.
Its owner then watches each source's folder and reads them again every 30 seconds, since the registry has no watch and a folder made later is only watched once a read finds it.
A change is applied at once, whichever way it goes: turning a key off and turning it back on both take effect without a restart.

## On every computer

The owner is built once for every computer (`docs/helper.md`, "A new feature").
The home's own adapter answers `Computer.policy()` with its owner's current policy.
A computer that runs work says its policy over `inf:work:policy` when it reaches the home and on every change, once both sides support the `managed-policy` contract change; the device adapter answers with what it last said, or null before it said anything.
To a home that does not list the `managed-policy-lists` change it says only its switches, in the shape that home reads (`policyForHome`, `src/core/policy/reportPolicy.ts`), so a list key there is applied by that computer alone; a home reads an older computer's report as no allow limit, nothing blocked and no unknown list items.
A task's effective policy is the strictest of its home's and its computer's, key by key by the same rules (`taskPolicy`, `src/core/policy/computerPolicies.ts`), so a home's policy reaches work it sends to other computers, and a computer's own policy holds for work sent to it.
MCP servers run only on the home, so `restrictLoopbackMcp` reads the home's own policy, followed as it changes (`startHomeIntegrations`).
A side built before that key sends no value for it, which reads as off (`restrict-loopback-mcp.md`).
Diagnostics and the reporting connection leave from the computer that keeps them, so each key reads that computer's own policy (`startHomeSharing`, `usageReportRoutes`); a side built before them sends no value, which reads as off (`policy-locked-switches.md`).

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
  The person's own runbooks stop serving: each one's row in Settings > Runbooks is a locked row that also says a built-in its copy replaced is used, and a built-in that a turned-on copy replaced serves in its place (`Runbooks`).
  Copying a built-in is refused.
- `disableClaudePluginSkills`: `personalPluginSource` serves no plugin, so `personalSet` sends no plugin files and no session reads a kept plugin.
  A computer too old to leave plugin skills out is asked for no personal resources at all (`askedSpec`).
- `disableRepositorySkills`: the crew session's spec carries `noRepositorySkills`, and `projectResources.ts` lists no skill from the working copy for Claude's staged project skills, Pi's loader, Antigravity's instructions and the name precedence beside personal skills.
  The working copy's instruction file still loads, the runbook skills the app serves still do, and the crewmate's prompt says that the policy keeps project skills out instead of naming them.
  The personal workspace's seeded skills are the app's, so a task there keeps them.
  A computer whose version cannot leave project skills out takes no turn: the task waits, open, for its update and carries on by itself once it lists `policy-skill-switches` (`docs/helper.md`, "Waiting for its update").
  Antigravity loads a working copy's own Antigravity skills itself, and a crewmate agent with `inheritCustomizations: false` still hands them to its model, so no Antigravity crewmate starts under this key; the refusal names the policy and says Claude models and the other providers' models still run (`docs/antigravity-client.md`).

A computer that says its policy from an earlier version names none of these keys, which read as `false` for it; its home's own policy still holds for work it sends there.

## In Settings

Settings > General shows a Set by your organization section only on a computer some source manages, with one read-only row per key a source names: what a switch turns off or limits, or what a list allows only or blocks, and the sources behind it.
An unreadable source, a source with unknown keys and a source with unknown list items each get a row naming the source.
Where the organization's managed Claude Code settings name a collector the app can send to, the section shows on that computer too, with a row naming its host as where usage and error reports go (`usage.reporting`'s `managed`; `docs/usage-report.md`, "Errors, the heartbeat and kept batches").
The rows have no switch; nothing a person does in the app changes them.
The window reads the policy over `inf:policy:get` and follows the `inf:policy` push.

A setting a key locks also changes where it lives: its row shows its value, such as Off, in place of its control, with a line under it naming the sources that set it, as a value a repository's own settings file sets does (`docs/project-files.md`, "In Settings and on the phone").
The pieces are `useManagedPolicy`, `PolicyLockedValue` and `PolicyLockedLine` (`src/renderer/src/settings/policyLock.tsx`), so every locked row reads alike.
Settings > General's Diagnostics row, Settings > Intelligence's Usage reporting and Global instructions and skills rows, and each personal runbook's row in Settings > Runbooks use them; the reporting row keeps Remove beside its value while a connection is saved, the one button Tab reaches there, and offers no Add or Edit.
No phone page shows Diagnostics or Usage reporting, and the phones' Settings shows no Global instructions and skills row; the phone's Runbooks page carries the personal runbook's policy words on that row's line (`phonePages.ts`).

## In a journey

An unpackaged run with `INFINITARY_MANAGED_POLICY_DIR` set reads every source from that folder instead of the system's places: its `Managed Preferences/` folder stands in for the Mac profiles, and the folder itself holds `managed-policy.json` and `managed-policy.d/` (`src/core/standIns.ts`).
A packaged app never reads it.
Every journey's launch (`tests/e2e/launch.ts`), every Vitest run (`tests/helpers/vitestGlobalSetup.ts`) and every phone test run (`scripts/test-phone.ts`, `scripts/phone-test-home.ts`) set it to a folder no source is in unless the test names its own, so no test reads the computer it runs on.
