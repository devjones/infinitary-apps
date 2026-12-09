import { z } from "zod";
import {
  type BackendId,
  CLAUDE_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  type CrewSearch,
  crewSearchFor,
} from "./providers";

/**
 * The Web search list in Settings → Intelligence (INF-10079's approved plan,
 * part 3; docs/web-search.md): the places a crewmate's web search may go, in
 * the order a search tries them. Codex and Claude are the person's own plans
 * and show while an account of theirs is connected; Exa Free, Exa's public
 * search with no account, always shows and comes last.
 */
export const WEB_SEARCH_ROWS = ["codex", "claude", "exa"] as const;
export type WebSearchRow = (typeof WEB_SEARCH_ROWS)[number];

/** Each row's name in the answers a crewmate reads and the lines that show its search. */
// i18n-exempt: served to a crewmate model; the rows' own names
export const WEB_SEARCH_SOURCE_NAMES: Record<WebSearchRow, string> = {
  codex: "Codex",
  claude: "Claude",
  exa: "Exa Free",
};

export const webSearchRowSchema = z.enum(WEB_SEARCH_ROWS);

/** A plan row's provider: an account of it serves that row's searches. */
export const WEB_SEARCH_PLAN_PROVIDERS = {
  codex: CODEX_PROVIDER_ID,
  claude: CLAUDE_PROVIDER_ID,
} as const satisfies Partial<Record<WebSearchRow, string>>;
export type WebSearchPlanRow = keyof typeof WEB_SEARCH_PLAN_PROVIDERS;

/**
 * The saved choice: each row's switch, a row never switched absent. An
 * absent row is allowed: connected plans start allowed, and Exa Free starts
 * allowed (the captain's `exa_default` answer on the plan), since it answers
 * only when nothing above it can.
 */
export const webSearchChoiceSchema = z
  .object({ codex: z.boolean(), claude: z.boolean(), exa: z.boolean() })
  .partial();
export type WebSearchChoice = z.infer<typeof webSearchChoiceSchema>;

/** Whether a row's switch is on under a choice. */
export function rowAllowed(choice: WebSearchChoice, row: WebSearchRow): boolean {
  return choice[row] !== false;
}

/** The list as Settings draws it: the rows shown, in order, each with its switch. */
export const webSearchViewSchema = z.object({
  rows: z.array(z.object({ id: webSearchRowSchema, allowed: z.boolean() })),
});
export type WebSearchView = z.infer<typeof webSearchViewSchema>;

/** The list shown: a plan row only while connected, Exa Free always, last. */
export function webSearchView(
  choice: WebSearchChoice,
  connected: (row: WebSearchPlanRow) => boolean,
): WebSearchView {
  return {
    rows: WEB_SEARCH_ROWS.filter((row) => row === "exa" || connected(row)).map((id) => ({
      id,
      allowed: rowAllowed(choice, id),
    })),
  };
}

/** The row a crewmate's own provider is, when it is one. */
export function ownSearchRow(
  providerId: string | undefined,
  backend: BackendId,
): WebSearchPlanRow | undefined {
  if (backend === "claude") return "claude";
  if (backend === "pi" && providerId === CODEX_PROVIDER_ID) return "codex";
  return undefined;
}

/**
 * The rows one search may go to, in the order it tries them: the crewmate's
 * own provider's row first when it is on, then every other row that is on,
 * in the list's order, a plan row only while it can serve. A row that is off
 * is never among them, whatever else holds: this is the rule that no query
 * reaches a row that is off (`webSearchRoute.test.ts` checks it in every case).
 * The own row needs no connected account here: the crewmate runs on one.
 */
export function searchOrder(
  choice: WebSearchChoice,
  serves: (row: WebSearchPlanRow) => boolean,
  own?: WebSearchPlanRow,
): WebSearchRow[] {
  const listed = WEB_SEARCH_ROWS.filter(
    (row) => row !== own && rowAllowed(choice, row) && (row === "exa" || serves(row)),
  );
  return own && rowAllowed(choice, own) ? [own, ...listed] : listed;
}

/**
 * What a crewmate session is served for web search as it opens: the search
 * its words name, whether its provider's own search stays (Claude's client
 * WebSearch, Codex's app search), and whether it gets the app's routed
 * `web_search`. A Claude crewmate whose row is on keeps WebSearch; one whose
 * row is off loses it and gets `web_search` while any other row is on.
 * Every Pi crewmate gets `web_search` while a row it may reach is on, and
 * Antigravity's program keeps its own search, which the app cannot route.
 */
export type ServedWebSearch = {
  words: CrewSearch | null;
  providerSearch: boolean;
  routed: boolean;
};

export const ROUTED_SEARCH: CrewSearch = { tool: "web_search" }; // i18n-exempt: a tool's own name

export function servedWebSearch(
  choice: WebSearchChoice,
  serves: (row: WebSearchPlanRow) => boolean,
  providerId: string | undefined,
  backend: BackendId,
): ServedWebSearch {
  if (backend === "antigravity")
    return { words: crewSearchFor(providerId, backend), providerSearch: true, routed: false };
  const own = ownSearchRow(providerId, backend);
  if (backend === "claude" && own && rowAllowed(choice, own))
    return { words: crewSearchFor(providerId, backend), providerSearch: true, routed: false };
  const routed = searchOrder(choice, serves, own).length > 0;
  return { words: routed ? ROUTED_SEARCH : null, providerSearch: false, routed };
}
