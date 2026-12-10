import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { integrationKeys } from "../../../tests/helpers/integrationKeys";
import {
  closeOpened,
  opened,
  STAND_IN,
  serviceIn,
} from "../../../tests/helpers/mcpIntegrationHome";
import { NOTES_KEY_VARIABLE, publishNotes, SAMPLE_NOTES } from "../../../tests/helpers/mcpStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { integrationsSignedIn } from "./wiring";

vi.setConfig({ testTimeout: 10_000 });

// What the binding spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

afterEach(closeOpened);

// Intent: the task goal, a move names "each Google and MCP integration whose
// keys stay". An MCP server's row names no account, so the integrations
// service's own rows decide what the move can name.
describe("the integrations a move can name", () => {
  it("names an MCP server that keeps a key, and not one that keeps none", async () => {
    const KEY = "nk_live_4Fq9sT2vXw8LmC3pRb7Y";
    const root = scratchDir("home-move-mcp-");
    const { service, close } = serviceIn(root, integrationKeys().keys);
    opened.push({ service, close });
    const program = (name: string, key?: string) => {
      const file = join(root, `${name}.json`);
      publishNotes(file, { notes: [...SAMPLE_NOTES], ...(key ? { key } : {}) });
      return `'${process.execPath}' '${STAND_IN}' stdio modern '${file}'`;
    };
    await service.add("mcp", {
      name: "Team notes",
      runs: `${NOTES_KEY_VARIABLE}=${KEY} ${program("team", KEY)}`,
    });
    await service.add("mcp", { name: "Reading list", runs: program("reading") });
    const rows = service.view().integrations;
    expect(rows.map((row) => row.name)).toEqual(["Team notes", "Reading list"]);

    expect(integrationsSignedIn(rows, true)).toEqual([{ name: "Team notes", inSecrets: true }]);
  });
});
