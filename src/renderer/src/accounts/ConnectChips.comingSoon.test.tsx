import { type ProviderView, runComingSoonProviders } from "@shared/providers";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProviderChips } from "./ConnectChips";

// The ask: turn Antigravity off for now; a new install sees Antigravity
// greyed out with a message saying coming soon. The window never turns
// Antigravity on, so it draws from what the core sends.
beforeEach(() => runComingSoonProviders(false));
afterEach(() => runComingSoonProviders(true));

const noop = () => {};

const DETAIL =
  "Infinitary has turned Antigravity off for now. It is coming back soon; until then, use another subscription.";

/** The Antigravity row a computer sends while Antigravity is off (`buildProviderViews`). */
const ANTIGRAVITY: ProviderView = {
  id: "google-antigravity",
  name: "Antigravity",
  tier: "subscription",
  authTypes: [],
  unavailable: { note: "coming soon", detail: DETAIL, comingSoon: true },
  connected: false,
  billedPerToken: false,
};

const CLAUDE: ProviderView = {
  id: "anthropic-claude",
  name: "Claude",
  tier: "subscription",
  authTypes: ["oauth"],
  connected: false,
  billedPerToken: false,
};

function chip(html: string): string {
  const match = html.match(
    /<button[^>]*data-connect-provider="google-antigravity"[^>]*>.*?<\/button>/,
  );
  if (!match) throw new Error(`no Antigravity chip in ${html}`);
  return match[0];
}

describe("the Antigravity chip while Antigravity is off", () => {
  it("is greyed out on the first screen, saying coming soon, with nothing to install", () => {
    const html = renderToStaticMarkup(
      <ProviderChips
        providers={[CLAUDE, ANTIGRAVITY]}
        accounts={[]}
        busyProviderId={null}
        onConnect={noop}
        variant="stage"
      />,
    );
    const antigravity = chip(html);
    expect(antigravity).toContain('aria-disabled="true"');
    expect(antigravity).toContain("coming soon");
    expect(antigravity).toContain(
      'aria-description="Infinitary has turned Antigravity off for now. It is coming back soon; until then, use another subscription."',
    );
    expect(html).not.toContain("data-connect-install");
  });

  it("keeps the computer's own words on another computer's chip, never the install sentence", () => {
    const html = renderToStaticMarkup(
      <ProviderChips
        providers={[ANTIGRAVITY]}
        accounts={[]}
        busyProviderId={null}
        onConnect={noop}
        variant="foot"
        place="there"
        placeName="Mac mini"
      />,
    );
    expect(chip(html)).toContain(`aria-description="${DETAIL}"`);
    expect(html).not.toContain("Antigravity CLI");
  });

  it("stays with the providers that can run the first mate, never under crew only", () => {
    const html = renderToStaticMarkup(
      <ProviderChips
        providers={[CLAUDE, ANTIGRAVITY]}
        accounts={[]}
        busyProviderId={null}
        onConnect={noop}
        variant="foot"
      />,
    );
    expect(html).toContain('data-connect-provider="google-antigravity"');
    expect(html).not.toContain('data-connect-group="crew"');
  });
});
