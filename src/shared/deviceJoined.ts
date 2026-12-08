import type { DeviceAbility } from "./deviceAbilities";
import { PLACE_SAID } from "./deviceNames";
import { type Said, said } from "./i18n/said.ts";

/**
 * The feed's line for a computer that joined with one switch alone, its
 * link's add form having turned the other off (docs/devices.md, "Choosing
 * what it can do"), in the catalog's words.
 */
export function deviceJoinedOnlySaid(joined: {
  name: string;
  can: DeviceAbility;
  reachedOn?: "local" | "private" | undefined;
}): Said {
  // Whole sentences per way, since a computer that controls this one renames only a
  // top-level place blank (`placesAs`).
  const { name } = joined;
  const computer = PLACE_SAID.this;
  if (joined.can === "work")
    return joined.reachedOn === "private"
      ? said("feedComputerJoinedWorkOnlyPrivate", { name, computer })
      : joined.reachedOn === "local"
        ? said("feedComputerJoinedWorkOnlyLocal", { name, computer })
        : said("feedComputerJoinedWorkOnly", { name });
  return joined.reachedOn === "private"
    ? said("feedComputerJoinedControlOnlyPrivate", { name, computer })
    : joined.reachedOn === "local"
      ? said("feedComputerJoinedControlOnlyLocal", { name, computer })
      : said("feedComputerJoinedControlOnly", { name, computer });
}
