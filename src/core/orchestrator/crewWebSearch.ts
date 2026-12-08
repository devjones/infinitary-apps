import { ownSearchRow } from "@shared/webSearch";
import { contractChange } from "../connection/contractChanges";
import { LOCAL_MACHINE_ID, type SessionBinding } from "../session/session";
import type { CrewmateSpec } from "./crewSession";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";

/** The routed `web_search` and the provider search switch, served there (`web-search-list.md`). */
const WEB_SEARCH_LIST = contractChange("web-search-list");

/**
 * The web search a crewmate session opening now is served, from the Web
 * search list as it stands (docs/web-search.md): its words, whether its
 * provider's own search stays, and the routed `web_search`, whose every call
 * reads the list again at the home. An unsafe data reader, and a computer
 * without the change, keep what they had.
 */
export function crewWebSearch(
  options: Pick<CrewSupervisorOptions, "webSearch" | "machines">,
  taskId: string,
  crewmate: CrewmateSpec,
  binding: SessionBinding,
): Pick<CrewmateSpec, "search" | "providerSearch" | "onWebSearch"> {
  const service = options.webSearch;
  if (!service || crewmate.fenced) return {};
  const here = crewmate.machineId === LOCAL_MACHINE_ID;
  if (!here && !options.machines?.listsChange?.(crewmate.machineId, WEB_SEARCH_LIST)) return {};
  const model = crewmate.model;
  const served = service.served(model?.provider, binding.backend);
  const own = ownSearchRow(model?.provider, binding.backend);
  const caller = {
    taskId,
    ...(own ? { own } : {}),
    ...(binding.accountId ? { accountId: binding.accountId } : {}),
    ...(model ? { model } : {}),
  };
  return {
    search: served.words,
    // A function cannot cross to another computer, so only a session here
    // hears a switch turned off before its next Claude WebSearch.
    ...(!served.providerSearch
      ? { providerSearch: false as const }
      : here && own
        ? { providerSearch: () => service.allowed(own) }
        : {}),
    ...(served.routed
      ? {
          onWebSearch: async (input: { query: string }, signal?: AbortSignal) =>
            (await service.search(caller, input.query, signal)).text,
        }
      : {}),
  };
}
