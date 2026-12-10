import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTIGRAVITY_PROVIDER_ID } from "./antigravity.ts";
import {
  CLAUDE_PROVIDER_ID,
  catalogEntry,
  catalogServesRole,
  isComingSoonProvider,
  isOfferedProvider,
  isProviderOff,
  isRetiredProvider,
  PROVIDER_CATALOG,
  providerServesRole,
  runComingSoonProviders,
} from "./providers.ts";

// The ask: turn Antigravity off for now; a new install sees it greyed out,
// saying coming soon, and nothing runs on it.
describe("Antigravity turned off for now", () => {
  beforeEach(() => runComingSoonProviders(false));
  afterEach(() => runComingSoonProviders(true));

  it("stays in the catalog, offered nowhere and serving no role", () => {
    expect(catalogEntry(ANTIGRAVITY_PROVIDER_ID)?.name).toBe("Antigravity");
    expect(isComingSoonProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(true);
    expect(isProviderOff(ANTIGRAVITY_PROVIDER_ID)).toBe(true);
    expect(isOfferedProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(false);
    expect(providerServesRole(ANTIGRAVITY_PROVIDER_ID, "firstmate")).toBe(false);
    expect(providerServesRole(ANTIGRAVITY_PROVIDER_ID, "crewmate")).toBe(false);
  });

  it("keeps its chip with the providers that can run the first mate", () => {
    expect(catalogServesRole(ANTIGRAVITY_PROVIDER_ID, "firstmate")).toBe(true);
    // Not retired: a retired provider loses its chip as well.
    expect(isRetiredProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(false);
  });

  it("leaves every other catalog provider offered and serving its roles", () => {
    for (const entry of PROVIDER_CATALOG) {
      if (entry.id === ANTIGRAVITY_PROVIDER_ID) continue;
      expect(isOfferedProvider(entry.id), entry.id).toBe(true);
      expect(isProviderOff(entry.id), entry.id).toBe(false);
      for (const role of ["firstmate", "crewmate"] as const)
        expect(providerServesRole(entry.id, role), `${entry.id} ${role}`).toBe(
          entry.roles.includes(role),
        );
    }
    expect(providerServesRole(CLAUDE_PROVIDER_ID, "firstmate")).toBe(true);
  });

  it("runs again, as every test file runs it, once turned on", () => {
    runComingSoonProviders(true);
    expect(isComingSoonProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(false);
    expect(isOfferedProvider(ANTIGRAVITY_PROVIDER_ID)).toBe(true);
    expect(providerServesRole(ANTIGRAVITY_PROVIDER_ID, "firstmate")).toBe(true);
  });
});
