import type { SecretsView } from "@shared/secrets";
import { isSearchService, type WebSearchView } from "@shared/webSearch";
import { contractChange, listsChange } from "./contractChanges";

/**
 * Search services a person adds with their own key (`web-search-services.md`).
 * A view from before the change reads the Web search list's row ids and a
 * Secrets entry's `consumer` as closed sets, so one added service would leave
 * its Web search list, or its whole Secrets page, unreadable there.
 */
export const WEB_SEARCH_SERVICES = contractChange("web-search-services");

/** The `consumer` of the keys added search services keep, which older views cannot read. */
const SERVICES_CONSUMER = "web-search";

const WEB_SEARCH_VIEWS = new Set(["inf:settings:web-search:get", "inf:settings:web-search:set"]);
const SECRETS_VIEWS = new Set(["inf:secrets:view", "inf:secrets:entry", "inf:secrets:action"]);

/**
 * An answer as a view without the change reads it: the Web search list
 * without the added services' rows or what may be added, and a search
 * service's key in Secrets without its `consumer`, which that view shows as
 * a key kept for a sign-in (`usage-connection.md`).
 */
export function webSearchServicesFor(
  channel: string,
  value: unknown,
  changes: readonly string[] | null | undefined,
): unknown {
  if (listsChange(changes, WEB_SEARCH_SERVICES) || !value || typeof value !== "object")
    return value;
  if (WEB_SEARCH_VIEWS.has(channel)) {
    const view = value as WebSearchView;
    if (!Array.isArray(view.rows)) return value;
    const { addable: _addable, ...rest } = view;
    return { ...rest, rows: view.rows.filter((row) => !isSearchService(row.id)) };
  }
  if (SECRETS_VIEWS.has(channel)) {
    const view = value as SecretsView;
    if (!Array.isArray(view.entries)) return value;
    return {
      ...view,
      entries: view.entries.map((entry) => {
        if (entry.consumer !== SERVICES_CONSUMER) return entry;
        const { consumer: _consumer, unnamed: _unnamed, ...rest } = entry;
        return rest;
      }),
    };
  }
  return value;
}
