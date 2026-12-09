# Harness policies

Infinitary is the harness its first mate and crew run in.
It runs models through third-party runtimes - Pi in process, and the Claude Code client and the Antigravity program the person installed - but it is not an orchestrator that calls other harnesses and follows each one's policy.
An administrator sets the crew's rules in one place, Infinitary's own policy (`docs/managed-policy.md`), and the same rules hold whichever model routing picks.

Two runtimes are whole programs with a company policy of their own, which they enforce inside every session whatever Infinitary asks: the Claude Code client and Antigravity.
Infinitary adopts neither policy, but it reads what Claude Code's would refuse, so a Claude crewmate keeps working within it instead of stopping ("Claude Code's policy", below).
A model on either of those runtimes answers to two policies, Infinitary's and its program's; a model through Pi answers to Infinitary's alone.

## Each control beside its Claude Code and Codex equivalent

| What it controls | Infinitary | Claude Code | Codex |
| --- | --- | --- | --- |
| Where an administrator sets rules | The administrator policy: a Mac configuration profile, Windows policy keys, or a policy file and its drop-ins (`docs/managed-policy.md`) | Managed settings: `managed-settings.json`, a device-management profile, the Windows registry, server-managed settings | `requirements.toml` and managed configuration |
| How a rule merges | The strictest value of every source wins, and an unreadable source counts as turning everything off | The managed tier ranks above every other settings tier | Requirements constrain what configuration may choose |
| What the crew may touch | Each crewmate works alone in its own git worktree, a social boundary rather than a filesystem jail (`docs/architecture.md` §4); a fenced session reads only inside its working copy | Permission rules (`permissions.allow`, `ask`, `deny`) and the sandbox (`sandbox`) | `sandbox_mode` and its writable roots |
| When a person is asked | A consent card for anything sensitive or costly, the captain's click for every merge (`docs/required-actions.md`, `docs/delivery-rigor.md`), and under Ask first the captain's yes for each command, web request and outside edit (`docs/action-gate.md`) | Permission modes (`defaultMode`, auto mode, ask-first mode) and `ask` rules | `approval_policy` |
| Which approval modes the crew may run in | `allowedApprovalModes` in the administrator policy, within which the person picks Crew actions (`docs/managed-policy.md`, "Approval modes") | `permissions.disableBypassPermissionsMode` and `disableAutoMode` | `approval_policy` in `requirements.toml` |
| Each tool call a crewmate makes | The action gate on every model: the first-step passes, administrator rules, then the approval mode (`docs/action-gate.md`) | `PreToolUse` hooks and permission rules | `approval_policy` and the sandbox |
| The rules an automatic reviewer decides by | `autoReview` in the administrator policy, which Infinitary's reviewer decides by, or Claude's own reviewer as `autoMode` where a Claude Code policy forces auto mode (`docs/action-gate.md`, "The reviewer") | `autoMode` (`environment`, `allow`, `soft_deny`, `hard_deny`) | No equivalent |
| Which outside tools are reached | Integrations, each action allowed always, for a task, once, or asked each time (`docs/integrations.md`) | `allowedMcpServers` and `deniedMcpServers` | `mcp_servers` |
| The task browser and connections from other devices | `disableBrowser` and `disableRemoteAccess` in the administrator policy | No equivalent | No equivalent |
| Which model runs | Routing over the accounts the person connected (`docs/routing-rules.md`) | `model` and `availableModels` | `model` |
| Usage records for the company | The app's local receiver passes a company's Claude Code reporting setup on (`docs/usage.md`) | `env` reporting keys and `otelHeadersHelper` | `otel` |

Codex's requirements are not read: a Codex model runs through Pi, inside Infinitary, where Infinitary's policy is the only one.
An existing Codex policy is written again in Infinitary's, and until it is, a Codex model follows only Infinitary's rules.

## What Claude Code and Antigravity still enforce

- **The Claude Code client** reads its managed tier in every session, whatever `settingSources` says (`docs/claude-client.md`, "Access a company set up"): its `deny` and `ask` rules, its sandbox, its auto mode's own rules (`autoMode`) and the modes it accepts.
  `claudeBypassPolicy.integration.test.ts` holds on the real client that its `deny` rules, `ask` rules, its auto mode's reviewer and, on a Mac, its sandbox keep holding in each mode the app asks for (under bypass the app passes no permission prompt, so the client refuses an action its `ask` rule holds on its own), and that its MCP server lists leave the app's own tools, an in-process server neither list names, and a crewmate's commands running.
- **Antigravity** runs its own agent loop and answers to the person's Google account and Google's terms (`docs/antigravity-client.md`); a crewmate's program asks before every call, and Infinitary answers each question through the action gate, with allow-once or a refusal (`docs/action-gate.md`, "Antigravity"); whatever the program refuses on its own stays refused.

A program's policy that breaks the crew is named in Settings, never loosened: Infinitary passes no setting that weakens a company's managed tier, and never runs a refused action another way.

## Claude Code's policy

Before each client starts, the session reads the managed tier with the client library's own settings reader (`readClaudeWorkSettings`, `src/core/claude/claudeAccess.ts`), the same read that admits Claude work at all, and keeps three keys, each read as the client reads it (`claudeModePolicy`, `src/core/claude/claudePermissionMode.ts`):

| Key | What it turns off |
| --- | --- |
| `permissions.disableBypassPermissionsMode: "disable"` | Permission bypass |
| `permissions.disableAutoMode: "disable"`, or `disableAutoMode: "disable"` at the top level | Auto mode |
| `allowManagedPermissionRulesOnly: true` | Every permission rule not in the managed tier, the app's own `mcp__infinitary` allow rule among them |

The session then asks for the mode its role takes under the policy (`claudeRequestedMode`): bypass when allowed, otherwise auto mode for a crewmate, and ask-first mode for the first mate and the question unless the policy accepts only its own rules.
A crewmate asks for the same mode whatever Crew actions is, since the action gate decides each of its calls in every client mode (`docs/action-gate.md`, "Claude"):

| Policy | A crewmate asks for | The first mate and the question ask for |
| --- | --- | --- |
| Bypass allowed | `bypassPermissions` | `bypassPermissions` |
| Bypass off, auto mode allowed | `auto` | `default`, with the app's allow rule; `auto` when the policy accepts only its own rules |
| Bypass and auto mode off | `default`, where the action gate answers each prompt and holds every call but a read or an inside edit for the captain's yes | `default`, with the app's allow rule |

`claudePermissionMode.bounded.test.ts` checks every managed tier over the four places those keys live, each absent or set to one of five values, for both roles: a session never asks for a mode its policy forbids, and asks for the one the table names.

The client says which mode it runs in only in its init message; the rolling session compares that with the mode it asked for (`notePermissionMode`, `claudeRollingSession.ts`).
Bypass and auto mode work; ask-first mode works only for a session of the app's own tools whose allow rule counts.
A client that runs in any other mode, including one that falls back to ask-first because its model or provider does not run auto mode, is treated as the policy refusing the crew: a crewmate's turn stops and the note goes up ("A policy that turns bypass off", `docs/claude-client.md`).

In auto mode the client's own reviewer decides each action under the company's rules.
An action it holds for a person's yes reaches the session's permission prompt (`canUseTool`), which no person answers: the session refuses it with `CLAUDE_AUTO_ASK_REFUSED_TEXT`, which tells the crewmate to ask the captain on a consent card and never to work around the policy, since the client holds the same action again even after a yes.
The refusal never interrupts the turn, so the crewmate reads why and goes on.

## In Settings

Settings, General shows a Claude Code policy section when a policy on the first mate's computer turns permission bypass off (`ClaudePolicySection.tsx`): one read-only row says whether Claude crewmates there work in auto mode or are stopped, and a second appears when the first mate's own tools are refused.
The window reads it over `inf:claude-policy:get` each time Settings opens; nothing in the app changes it.
A computer that runs work reads its own Claude Code policy for the crew it runs, and a crewmate stopped there puts up that computer's own note (`docs/claude-client.md`, "A policy that turns bypass off").

## In a journey

An unpackaged run with `INFINITARY_CLAUDE_POLICY_FIXTURE` set reads that JSON file as the Claude organization's server-managed settings, for the first mate's computer's Claude sessions and its Settings rows (`src/core/standIns.ts`); a packaged app never reads it.
The boxed client gets the same policy through its own `--managed-settings` flag, the way an administrator's managed settings reach it.
