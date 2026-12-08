import type { FmUsage } from "@shared/events";
import type { BackendId } from "@shared/providers";
import {
  type ServedWebSearch,
  searchOrder,
  servedWebSearch,
  type WebSearchChoice,
  type WebSearchPlanRow,
  type WebSearchRow,
} from "@shared/webSearch";
import { type WebSource, webSearchAnswer } from "../pi/codexSearch";

/**
 * The app's routed `web_search` (docs/web-search.md): each search reads the
 * Web search list as it stands at the call and tries its rows in
 * `searchOrder`, the crewmate's own provider's row first when it is on. A row
 * that is off is never asked. It runs at the home for every crewmate, here or
 * on another computer, so the switches and the plan accounts it spends are
 * the home's.
 */

/** Who searches: the crewmate's task, and its own provider's row, account and model when it has one. */
export type WebSearchCaller = {
  taskId: string;
  own?: WebSearchPlanRow;
  accountId?: string;
  model?: { provider: string; id: string };
};

/** What one row's search came to. */
export type RowSearchOutcome = {
  searched: boolean;
  sources: WebSource[];
  failure?: string;
  /** The row's service said it is limited for now (Exa Free's rate limit). */
  limited?: true;
  /** What the search spent, on the account it ran on. */
  usage?: FmUsage;
  accountId?: string;
  model?: { provider: string; id: string };
};

/** One row's search; absent where this home cannot serve that row. */
export type RowSearch = (
  caller: WebSearchCaller,
  query: string,
  signal?: AbortSignal,
) => Promise<RowSearchOutcome>;

export type WebSearchServiceOptions = {
  /** The saved choice, read at each call (`SettingsStore.getWebSearch`). */
  choice(): WebSearchChoice;
  /** Whether a plan row has an account connected on this home. */
  connected(row: WebSearchPlanRow): boolean;
  rows: Partial<Record<WebSearchRow, RowSearch>>;
  /** Books a search's usage on the account it ran on (docs/usage.md). */
  recordUsage(input: {
    taskId: string;
    accountId?: string;
    model?: { provider: string; id: string };
    usage: FmUsage;
  }): void;
  now?: () => number;
};

/** Each row's name in the answers a crewmate reads and the lines that show its search. */
// i18n-exempt: served to a crewmate model; the rows' own names
export const WEB_SEARCH_SOURCE_NAMES: Record<WebSearchRow, string> = {
  codex: "Codex",
  claude: "Claude",
  exa: "Exa Free",
};

export type WebSearchAnswer = { text: string; isError: boolean; source?: WebSearchRow };

export class WebSearchService {
  constructor(private readonly options: WebSearchServiceOptions) {}

  /** Whether this home can send a row's searches now: it has the row, and a plan row has an account. */
  private serves = (row: WebSearchPlanRow) =>
    this.options.rows[row] !== undefined && this.options.connected(row);

  /** What a crewmate session opening now is served (`servedWebSearch`). */
  served(providerId: string | undefined, backend: BackendId): ServedWebSearch {
    return servedWebSearch(this.options.choice(), this.serves, providerId, backend);
  }

  /** Whether a row's switch is on now: a Claude crewmate's own WebSearch asks it before each search. */
  allowed(row: WebSearchRow): boolean {
    return this.options.choice()[row] !== false;
  }

  /** The rows this search would try, in order, read at the call. */
  order(caller: Pick<WebSearchCaller, "own">): WebSearchRow[] {
    return searchOrder(this.options.choice(), this.serves, caller.own).filter(
      (row) => this.options.rows[row] !== undefined,
    );
  }

  /** One search: never throws; the answer says which row answered, or why none did. */
  async search(
    caller: WebSearchCaller,
    query: string,
    signal?: AbortSignal,
  ): Promise<WebSearchAnswer> {
    const asked = JSON.stringify(query.replace(/\s+/g, " ").trim());
    const order = this.order(caller);
    if (order.length === 0)
      return {
        // i18n-exempt: served to a crewmate model
        text: `web_search ${asked} sent nothing: every source in Settings > Intelligence > Web search is off or not connected. Use addresses you know, and say in your report what you could not find.`,
        isError: true,
      };
    const misses: string[] = [];
    let empty: WebSearchRow | undefined;
    for (const row of order) {
      // Each row is read again before it is asked, so a switch turned off mid-search stops the rest.
      if (!this.allowed(row)) continue;
      const search = this.options.rows[row];
      if (!search) continue;
      const outcome = await search(caller, query, signal);
      if (outcome.usage)
        this.options.recordUsage({
          taskId: caller.taskId,
          ...(outcome.accountId ? { accountId: outcome.accountId } : {}),
          ...(outcome.model ? { model: outcome.model } : {}),
          usage: outcome.usage,
        });
      const name = WEB_SEARCH_SOURCE_NAMES[row];
      if (outcome.sources.length > 0)
        return {
          ...webSearchAnswer(
            query,
            { searched: outcome.searched, sources: outcome.sources },
            (this.options.now ?? Date.now)(),
            name,
          ),
          source: row,
        };
      if (signal?.aborted) break;
      // i18n-exempt: served to a crewmate model
      if (outcome.limited) misses.push(`${name} is limited for now`);
      else if (outcome.failure) misses.push(`${name} failed (${oneLine(outcome.failure)})`);
      else if (outcome.searched) empty ??= row;
      // i18n-exempt: served to a crewmate model
      else misses.push(`${name} answered without searching`);
    }
    if (empty)
      return {
        // i18n-exempt: served to a crewmate model
        text: `web_search ${asked} with ${WEB_SEARCH_SOURCE_NAMES[empty]} found no pages. Try other words.`,
        isError: false,
        source: empty,
      };
    return {
      // i18n-exempt: served to a crewmate model
      text: `web_search ${asked} found nothing: ${misses.join("; ") || "the search was stopped"}. Try again in a while, or use addresses you know; never open a browser to search.`,
      isError: true,
    };
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
