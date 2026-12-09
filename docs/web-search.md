# Web search

Crewmates find pages on the web with a search tool, never with a search engine in their task's browser.
The Web search list in Settings > Intelligence, after Models, names the sources a crewmate may search with, each with a switch.

## The list

- **Codex**: the person's Codex plan, counted on its allowance; queries go to OpenAI.
  Shown only while a Codex account is connected and on, here or on a computer that runs work.
- **Claude**: the person's Claude plan, counted on its allowance; queries go to Anthropic.
  Shown only while a Claude account is connected and on, here or on a computer that runs work.
- **Exa Free**: Exa's free public search, with no account; Exa may keep queries.
  Always shown, always last.

Every row starts allowed, Exa Free included.
`SettingsStore` is the one writer of the choice (`getWebSearch`, `setWebSearchRow`, key `web-search`), which keeps only the rows turned off or on by the person; a row never switched is on.
The renderer reads and writes it through `inf:settings:web-search:get` and `inf:settings:web-search:set` (`src/shared/channels/settings.ts`), and the list is drawn by `WebSearchSection.tsx`, read again whenever the accounts here or on a computer that runs work change.
A plan row shows for an account only a computer that runs work holds, since a crewmate there searches with it ("Where it runs"), so its switch is always reachable (`webSearchSettingsView`, `src/core/settingsChannels.ts`).
Each row is a Settings row with a switch, so Tab reaches every switch and Space turns it on or off.
The list's rows, their order and what a row shown means are one function, `webSearchView` (`src/shared/webSearch.ts`).

The phone shows no Web search list: its Intelligence page lists accounts only, and turning a source on or off stays on the computer (`docs/ios.md`).

## Which source a search uses

`searchOrder` (`src/shared/webSearch.ts`) gives the rows a search tries, read at each call: the crewmate's own provider's row first when it is on, then every other row that is on, in the list's order.
A plan row the crewmate's computer has no connected account for is skipped.
A row that is off is never asked: `WebSearchService.search` (`src/core/search/webSearchService.ts`) reads the switch again just before it asks each row, so a switch turned off while a search runs stops the rows after it.
A row that finds pages answers; a row that finds none, fails or is limited for now passes the search to the next row.

What a crewmate session is served is read when it opens (`servedWebSearch`, `crewWebSearch.ts`):

- A Claude crewmate keeps its client's own WebSearch while the Claude row is on.
  Its session asks the row's switch before each WebSearch call and refuses the call once the row is off (`claudeWebSearchGate`, `src/core/claude/claudeClientTools.ts`).
  A Claude crewmate opened while its row is off has WebSearch taken away and is served the app's `web_search` instead.
- A Codex crewmate is served the app's `web_search`, whose first row is its own Codex row, so its part 2 search (`docs/task-browser.md`, "Finding pages without the browser") follows the Codex switch at every call.
- An Antigravity crewmate keeps its program's own search, which the list does not govern.
- Every other crewmate is served the app's `web_search` while any row it may reach is on.
- With every row off or unreachable, a crewmate has no search tool and reads the no-search-tool line (`crewmateSearchLine`, `src/core/pi/piResources.ts`).

The app's `web_search` (`WEB_SEARCH_TOOL`, `src/core/pi/webSearchTool.ts`) takes one query and answers up to ten pages between reader-data marks, each with its title, address and excerpt, naming the source that answered (`web_search "<query>" with Exa Free: 3 pages.`).
A source's own words on an error never reach the crewmate: the answer names the source and a fixed reason.
When no row finds anything it says which rows were limited or failed and that the crewmate should try again later or use addresses it knows, never a browser; with every row off it says it sent nothing.

## The sources

The rows are one module for every computer (`webSearchRows`, `src/core/search/webSearchRows.ts`); each computer gives its own accounts.

- **Codex** runs part 2's search session (`runCodexSearch`, `src/core/pi/codexSearch.ts`) on a Codex account of the computer it runs on ("Where it runs"): the crewmate's own when it is a Codex crewmate, otherwise the one that computer picks, on the cheapest Codex model work may use.
- **Claude** runs a one-shot Claude client session whose only tool is WebSearch and whose only user words are the query (`runClaudeSearch`, `src/core/search/claudeSearch.ts`), on a Claude account of the computer it runs on, from the root folder of the drive so no path of a working copy leaves with it.
  The pages are read off WebSearch's own output, never from the model's words.
- **Exa Free** sends the query alone, as a POST to `https://mcp.exa.ai/mcp?tools=web_search_exa` with no key, header or cookie of the person's (`exaSearch`, `src/core/search/exaSearch.ts`), asking for five pages.
  A rate-limited answer (HTTP 429, or Exa's `ai.exa/rateLimited` mark) reads as limited for now.
  An unpackaged run may name a stand-in on this computer in `INFINITARY_EXA_URL` (`exaFreeUrl`); the hermetic journeys point it at a closed port unless a spec serves its own.

A search's activity line names its source once the answer comes back: `Searched the web with Exa Free for "<query>"` (`CrewActions`, `src/core/tasks/crewActions.ts`), and a Claude crewmate's own WebSearch reads `Searched the web with Claude for "<query>"` once Claude answers it; a WebSearch the switch refused keeps `Searched the web for "<query>"`, since nothing was sent.

A plan row's search is counted on the account it ran on, under the task that asked (`recordUsage`, `docs/usage.md`).

## Where it runs

A search runs on the crewmate's own computer, on that computer's own accounts, and the switches are always the home's.
For a crewmate here the home runs it (`homeWebSearch`, `src/core/search/homeWebSearch.ts`): a plan row runs on the account the account policy picks (`selectForSpawn`), and a crewmate's own row on its own account when this home holds it.
On a computer that runs work the search runs there, beside the crewmate (`besideWebSearch`, `src/core/helper/besideWebSearch.ts`): its plan rows bind that computer's own accounts as its conversations do (`bindHere`), and a row with no account there is skipped.
That computer asks its home only `inf:work:web-search-choice`, before each search and again before each row, which answers the list as it stands and the model each plan row searches with, since only the home knows which models work may use.
An unanswered ask reads every row as off, so the search sends nothing.
What a plan row's search spent there is booked at the home with `inf:work:web-search-usage`, on the account and model it ran on there.

A home serves `web_search` to a placed crewmate, and sends `providerSearch: false` to take away its own provider's search, only when that computer's hello lists the `web-search-list` change (`src/shared/contract-changes/web-search-list.md`); a crewmate on an older computer keeps its own provider's search as before.
A placed Claude crewmate that keeps its WebSearch is sent `providerSearch: "ask"`: before each WebSearch its session there reads the Claude row in `inf:work:web-search-choice`, and an unanswered ask refuses the search.
