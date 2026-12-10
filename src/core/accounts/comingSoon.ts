import { catalogEntry, isComingSoonProvider } from "@shared/providers";
import type { ComputerSignIns } from "@shared/signIns";
import type { CardService } from "../orchestrator/cardService";
import { comingSoonCard, comingSoonCardId } from "../orchestrator/hostCards";

/**
 * Raises the card asking the person to move off each provider turned off
 * for now, once ever: when this computer, or a computer that runs work,
 * holds a saved sign-in for it. A card answered or put away stays down,
 * since its row is kept (`CardService.stored`); one still up is left as it
 * is.
 */
export function syncComingSoonCards(deps: {
  /** The coming-soon providers this computer holds a sign-in for (`AccountVault.comingSoonHeld`). */
  heldHere: () => readonly string[];
  /** What each computer that runs work last said, as the home reads it. */
  computers: () => readonly (ComputerSignIns | null)[];
  cards: Pick<CardService, "stored"> & {
    hostCards: Pick<CardService["hostCards"], "raiseHostCard">;
  };
}): void {
  const held = new Set(deps.heldHere());
  for (const signIns of deps.computers()) {
    for (const view of signIns?.providers ?? []) if (view.connected) held.add(view.id);
  }
  for (const providerId of held) {
    if (!isComingSoonProvider(providerId)) continue;
    const id = comingSoonCardId(providerId);
    if (deps.cards.stored(id)) continue;
    deps.cards.hostCards.raiseHostCard(
      comingSoonCard({ providerId, provider: catalogEntry(providerId)?.name ?? providerId }),
    );
  }
}
