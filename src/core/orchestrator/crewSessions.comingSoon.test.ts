import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { runComingSoonProviders } from "@shared/providers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { retiredRestartReason, retiredResumeText } from "./crewSessions";

// The ask: turn Antigravity off for now. A task whose conversation Antigravity
// holds cannot be reopened anywhere else, and the first mate is told why in
// the words of the switch, never that the subscription is gone for good.
beforeEach(() => runComingSoonProviders(false));
afterEach(() => runComingSoonProviders(true));

it("tells the first mate an Antigravity task stays shut while Antigravity is off", () => {
  expect(retiredResumeText("INF-9458", ANTIGRAVITY_PROVIDER_ID)).toBe(
    "Task INF-9458 ran on Antigravity, which Infinitary has turned off for now, so its session cannot be resumed. Spawn a follow-up crewmate instead.",
  );
  expect(retiredRestartReason(ANTIGRAVITY_PROVIDER_ID)).toBe(
    "it ran on a subscription Infinitary has turned off for now",
  );
});

it("keeps a retired subscription's words", () => {
  expect(retiredResumeText("INF-12", "cursor")).toBe(
    "Task INF-12 ran on a subscription Infinitary no longer offers, so its session cannot be resumed. Spawn a follow-up crewmate instead.",
  );
  expect(retiredRestartReason("cursor")).toBe("it ran on a subscription no longer offered");
});
