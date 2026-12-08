import { CLAUDE_PROVIDER_ID, CODEX_PROVIDER_ID } from "@shared/providers";
import type { CatalogModelView, Slot } from "@shared/quota";
import { WEB_SEARCH_PLAN_PROVIDERS, type WebSearchChoice } from "@shared/webSearch";
import { runCodexSearch } from "../pi/codexSearch";
import { usageFromMessage } from "../pi/piEvents";
import { orderCandidates } from "../routing/candidates";
import type { PiModelRef } from "../routing/routingEngine";
import { LOCAL_MACHINE_ID, type SessionBinding, type SessionFactory } from "../session/session";
import { runClaudeSearch } from "./claudeSearch";
import { exaSearch } from "./exaSearch";
import {
  type RowSearch,
  type RowSearchOutcome,
  type WebSearchCaller,
  WebSearchService,
  type WebSearchServiceOptions,
} from "./webSearchService";

/**
 * The home's Web search list rows (docs/web-search.md): Codex on a Codex plan
 * account through part 2's search session, Claude on a Claude plan account
 * through a one-shot WebSearch session, and Exa Free over HTTP. A plan row
 * runs on an account the account policy picks, except that a crewmate's own
 * row runs on its own account when this home holds it.
 */
export type HomeWebSearchOptions = {
  choice(): WebSearchChoice;
  /** This home's accounts of a provider, as the vault lists them. */
  accounts(providerId: string): { id: string; enabled: boolean }[];
  sessions: Partial<Record<"pi" | "claude", SessionFactory>>;
  bindAccount(accountId: string, providerId: string): Promise<SessionBinding>;
  /** The account policy's pick for a task's work on a provider (`selectForSpawn`). */
  selectAccount(taskId: string, providerId: string): Promise<string | undefined>;
  availableModels(): Array<PiModelRef & { slot?: Slot }>;
  catalog(): CatalogModelView[];
  recordUsage: WebSearchServiceOptions["recordUsage"];
  /** Where Exa Free is asked (`exaFreeUrl`). */
  exaUrl: string;
  fetch?: typeof fetch;
};

// i18n-exempt: served to a crewmate model
const failed = (failure: string): RowSearchOutcome => ({ searched: false, sources: [], failure });

export function homeWebSearch(options: HomeWebSearchOptions): WebSearchService {
  /** The cheapest model of a provider that work may use, as a question's walk orders them. */
  const modelOf = (providerId: string) =>
    orderCandidates({
      available: options.availableModels().filter((model) => model.provider === providerId),
      catalog: options.catalog(),
      buckets: ["low", "medium", "high"],
    }).models[0];
  /** The crewmate's own account when this home holds it and the row is its own, else the policy's pick. */
  const accountFor = async (
    caller: WebSearchCaller,
    row: "codex" | "claude",
  ): Promise<string | undefined> => {
    const providerId = WEB_SEARCH_PLAN_PROVIDERS[row];
    if (
      caller.own === row &&
      caller.accountId &&
      options.accounts(providerId).some((account) => account.id === caller.accountId)
    )
      return caller.accountId;
    return options.selectAccount(caller.taskId, providerId);
  };
  const rows: Partial<Record<"codex" | "claude" | "exa", RowSearch>> = {
    exa: (_caller, query, signal) =>
      exaSearch(query, {
        url: options.exaUrl,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(signal ? { signal } : {}),
      }),
  };
  const pi = options.sessions.pi;
  if (pi)
    rows.codex = async (caller, query, signal) => {
      const accountId = await accountFor(caller, "codex");
      // i18n-exempt: served to a crewmate model
      if (!accountId) return failed("no Codex account is free to search");
      const model =
        caller.own === "codex" && caller.model?.provider === CODEX_PROVIDER_ID
          ? caller.model
          : modelOf(CODEX_PROVIDER_ID);
      // i18n-exempt: served to a crewmate model
      if (!model) return failed("no Codex model is in use");
      let binding: SessionBinding;
      try {
        binding = await options.bindAccount(accountId, CODEX_PROVIDER_ID);
      } catch (caught) {
        return failed(caught instanceof Error ? caught.message : String(caught));
      }
      // i18n-exempt: served to a crewmate model
      if (binding.backend !== "pi") return failed("the Codex account did not bind");
      const outcome = await runCodexSearch(
        {
          open: pi.open,
          runtime: binding.runtime,
          accountId,
          machine: LOCAL_MACHINE_ID,
          owner: caller.taskId,
          model,
          cwd: "/",
        },
        query,
        signal,
      );
      const usage = outcome.usage ? usageFromMessage({ usage: outcome.usage }) : undefined;
      const { usage: _usage, ...rest } = outcome;
      return { ...rest, ...(usage ? { usage } : {}), accountId, model };
    };
  const claude = options.sessions.claude;
  if (claude)
    rows.claude = async (caller, query, signal) => {
      const accountId = await accountFor(caller, "claude");
      // i18n-exempt: served to a crewmate model
      if (!accountId) return failed("no Claude account is free to search");
      const model = modelOf(CLAUDE_PROVIDER_ID);
      const outcome = await runClaudeSearch(
        {
          open: claude.open,
          accountId,
          ...(model ? { model } : {}),
          machine: LOCAL_MACHINE_ID,
          owner: caller.taskId,
          cwd: "/",
        },
        query,
        signal,
      );
      return { ...outcome, accountId, ...(model ? { model } : {}) };
    };
  return new WebSearchService({
    choice: options.choice,
    connected: (row) =>
      options.accounts(WEB_SEARCH_PLAN_PROVIDERS[row]).some((account) => account.enabled),
    rows,
    recordUsage: options.recordUsage,
  });
}
