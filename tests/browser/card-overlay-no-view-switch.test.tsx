import { CARD_OVERLAY_ATTRIBUTE } from "@shared/cardOverlay";
import { expect, test } from "vitest";
import { page } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { answerStack, stageAtRest } from "./stack";
import { openWindow } from "./window";

/**
 * The card overlay shows only the stack (the captain on the quiet view
 * switch in the floating window: "don't even render this in the floating
 * overlay. over there it should be always the card stack view, with no
 * alternatives"): its pager has no view switch beside it.
 */

const TITLES = ["Overlay card 1", "Overlay card 2", "Overlay card 3"];

test("the overlay's pager draws no view switch", async () => {
  const home = await seededHome({ titles: TITLES, paragraphs: [1, 1, 1] });
  const bridge = fakeBridge(home);
  answerStack(bridge, home);
  bridge.answer("inf:overlay:start", { cardId: null });
  bridge.answer("inf:overlay:ready", { ok: true });
  bridge.answer("inf:overlay:pointer", { ok: true });
  bridge.answer("inf:overlay:wide", { ok: true });
  bridge.answer("inf:overlay:hide", { ok: true });
  document.documentElement.setAttribute(CARD_OVERLAY_ATTRIBUTE, "");
  await page.viewport(592, 680);
  await openWindow(bridge);
  await expect.element(page.getByRole("region", { name: TITLES[0], exact: true })).toBeVisible();
  await stageAtRest();
  await expect.element(page.getByRole("button", { name: "Next card", exact: true })).toBeVisible();
  expect(document.querySelector("[data-card-view-switch]")).toBeNull();
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
