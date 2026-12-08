import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAppTools } from "../pi/appTools";
import { FIRSTMATE_PROMPT_CORE } from "../pi/piResources";
import { BUILTIN_RUNBOOK_ORDER, Runbooks } from "../runbooks/runbooks";
import { openInMemoryDatabase } from "../storage/db";
import { SettingsStore } from "../storage/settingsStore";
import {
  ESCALATION_GUIDE,
  FIRSTMATE_GUIDES,
  FOLLOW_UPS_GUIDE,
  GUIDE_READ,
} from "./firstmateGuides";

/**
 * The rule (INF-10098, docs/orchestrator-contract.md, "Guides read when
 * their moment comes"): every guide the first mate's instructions name, the
 * read they name answers whole. A guide the prompt names and the read cannot
 * answer is a rule the first mate is told exists and can never read.
 *
 * A bounded check over the real bundled runbooks: every switch setting with
 * none on, each alone on, every one but each on, and all on, each read
 * through `app_state` as the first mate calls it.
 */
const root = join(__dirname, "../../../resources/runbooks");

type Manifest = { id: string; name: string; firstmate?: string; startsOff?: boolean };
const manifests: Manifest[] = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => JSON.parse(readFileSync(join(root, entry.name, "runbook.json"), "utf8")));
const withGuide = manifests.filter((manifest) => manifest.firstmate);

function appState(runbooks: Runbooks) {
  const tool = createAppTools({
    dispatch: () => {
      throw new Error("A guide read asks no core request.");
    },
    actor: () => ({ kind: "firstmate", wake: "captain" }),
    runbooks,
  }).find((candidate) => candidate.name === "app_state");
  if (!tool) throw new Error("Missing app_state");
  return async (name: string) => (await tool.run({ read: GUIDE_READ, args: { name } })).text;
}

/** The runbooks with exactly `on` switched on. */
function booksWith(on: ReadonlySet<string>): Runbooks {
  const settings = new SettingsStore(openInMemoryDatabase());
  settings.setRunbookStates(
    Object.fromEntries(BUILTIN_RUNBOOK_ORDER.map((id) => [id, on.has(id)])),
  );
  return new Runbooks(root, settings);
}

const ids = manifests.map((manifest) => manifest.id);
const settings: { label: string; on: Set<string> }[] = [
  { label: "none on", on: new Set() },
  { label: "all on", on: new Set(ids) },
  ...ids.map((id) => ({ label: `${id} alone`, on: new Set([id]) })),
  ...ids.map((id) => ({
    label: `all but ${id}`,
    on: new Set(ids.filter((other) => other !== id)),
  })),
];

describe("every guide the first mate is told of, its read answers whole", () => {
  it("checks the real bundle, which has guides to name", () => {
    expect(withGuide.length).toBeGreaterThan(10);
    expect(new Set(ids)).toEqual(new Set(BUILTIN_RUNBOOK_ORDER));
  });

  for (const { label, on } of settings) {
    it(`names exactly the on runbooks' guides and answers each whole: ${label}`, async () => {
      const books = booksWith(on);
      const index = books.firstmate().text;
      const named = [...index.matchAll(/^- ([^ ]+) \((.+?)\): /gm)].map((match) => match[1]);
      const expected = withGuide.filter((manifest) => on.has(manifest.id));
      expect(new Set(named)).toEqual(new Set(expected.map((manifest) => manifest.id)));
      if (expected.length === 0) expect(index).toBe("");
      const read = appState(books);
      for (const manifest of expected) {
        const whole = readFileSync(
          join(root, manifest.id, manifest.firstmate ?? ""),
          "utf8",
        ).trim();
        const byId = JSON.parse(await read(manifest.id));
        expect(byId.value, `${label}: ${manifest.id}`).toEqual({
          guide: manifest.id,
          runbook: manifest.name,
          text: whole,
        });
        // The index line shows the runbook's name beside its id, so a read by name answers the same.
        expect(JSON.parse(await read(manifest.name)).value.text).toBe(whole);
      }
      for (const manifest of withGuide.filter((each) => !on.has(each.id)))
        expect(await read(manifest.id)).toMatch(/could not answer: No runbook guide/);
    });
  }

  it("answers each guide the core's GUIDES line names whole, and names every one it has", async () => {
    const line = FIRSTMATE_PROMPT_CORE.slice(FIRSTMATE_PROMPT_CORE.indexOf("GUIDES hold"));
    const sentence = line.slice(line.indexOf("Yours:"), line.indexOf("Your runbooks'"));
    const read = appState(booksWith(new Set()));
    for (const name of Object.keys(FIRSTMATE_GUIDES)) {
      expect(sentence, name).toMatch(new RegExp(`(^|[ :])${name}( |,)`));
      const { value } = JSON.parse(await read(name));
      expect(value).toEqual({
        guide: name,
        text: FIRSTMATE_GUIDES[name as keyof typeof FIRSTMATE_GUIDES],
      });
    }
    // The two moved whole from the core keep their first and last words.
    expect(JSON.parse(await read("escalation")).value.text).toBe(ESCALATION_GUIDE);
    expect(ESCALATION_GUIDE).toMatch(
      /^Only when the user rejects a result.*Carry the host's other hold ways as actions\.$/,
    );
    expect(JSON.parse(await read("follow-ups")).value.text).toBe(FOLLOW_UPS_GUIDE);
    expect(FOLLOW_UPS_GUIDE).toMatch(
      /^Search tasks first;.*naming each key checked, its fate and those unchecked\.$/,
    );
  });
});
