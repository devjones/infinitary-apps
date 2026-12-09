import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { type EffectivePolicy, NO_POLICY } from "@shared/managedPolicy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  api,
  model,
  placed,
  sessionHostHooks,
  TASK,
} from "../../../tests/helpers/sessionHostWorld";
import { PersonalSync } from "../placed/personalSync";
import { HomePersonalSet } from "../session/homePersonalSet";

/**
 * A computer that runs work adds its own administrator's policy to what its
 * home read for a task (docs/managed-policy.md, from the approved plan for
 * organizations adopting the app): with `disablePersonalResources` set only
 * here, a crewmate reads neither the home's kept set nor this computer's own
 * home folder, and with `disableRepositorySkills` set only here it lists no
 * skill from the working copy while its AGENTS.md still loads. Real Pi
 * serves the conversation over the real pairing and connection.
 */

sessionHostHooks();

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function plantSkill(root: string, name: string): void {
  put(
    join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill.\n---\nFollow ${name}.\n`,
  );
}

let turns = 0;
let opens = 0;

async function served(at: Awaited<ReturnType<typeof placed>>): Promise<string> {
  turns++;
  const asked = api.requests.length;
  const endsBefore = endsOf(at);
  model([{ text: "Done." }]);
  await at.order("inf:session:prompt", [{ orderId: `rows:${turns}`, task: TASK, text: "Go." }]);
  // A fresh conversation numbers its turns from 1 again, so its turn number
  // cannot tell its end from the last one's: count the ends instead. The next
  // fresh open is refused while this turn still runs.
  await expect.poll(() => api.requests.length, { timeout: 5_000 }).toBeGreaterThan(asked);
  await expect.poll(() => endsOf(at), { timeout: 5_000 }).toBeGreaterThan(endsBefore);
  return JSON.stringify(api.requests.at(asked)?.body?.system ?? "");
}

function endsOf(at: Awaited<ReturnType<typeof placed>>): number {
  return at.home.events.filter((record) => record.event.type === "turn_ended").length;
}

async function open(
  at: Awaited<ReturnType<typeof placed>>,
  spec: Record<string, unknown> = {},
): Promise<void> {
  // Each key applies at a conversation's next open, so each reading opens afresh.
  opens++;
  await at.order("inf:session:open", [
    {
      orderId: `open:${TASK}:${opens}`,
      task: TASK,
      spec: { ...at.spec, ...spec, ...(opens > 1 ? { fresh: true } : {}) },
    },
  ]);
}

describe("a computer's own policy on what its crewmates read", () => {
  beforeEach(() => {
    opens = 0;
  });

  it("reads neither the home's kept set nor its own home folder under its own disablePersonalResources", async () => {
    const own = scratchDir("infinitary-policy-computer-");
    put(join(own, "AGENTS.md"), "The computer's own rule.\n");
    plantSkill(join(own, ".agents", "skills"), "computer-rivets");
    vi.stubEnv("HOME", own);
    const home = scratchDir("infinitary-policy-home-");
    put(join(home, "AGENTS.md"), "The home's rule.\n");
    plantSkill(join(home, ".agents", "skills"), "home-rivets");

    let policy: EffectivePolicy = NO_POLICY;
    const at = await placed({
      homeChanges: ["personal-sync"],
      personal: true,
      policy: () => policy,
    });
    const set = new HomePersonalSet({
      enabled: () => true,
      saved: { get: () => undefined, set: () => {} },
      now: () => Date.now(),
      home,
    });
    const sync = new PersonalSync({
      devices: {
        ask: async (_device, channel, args) => at.order(channel as "inf:session:personal", args),
        inReach: () => true,
        version: () => ({
          contract: PROTOCOL_VERSION,
          takesWork: true,
          changes: ["personal-sync"],
        }),
      },
      personal: set,
      log: () => {},
    });
    sync.heard(at.deviceId, (await at.order("inf:session:roster", [])).personal);
    await sync.bring(at.deviceId);

    // Without the key the home's kept set is read.
    await open(at, { personalResources: true });
    const before = await served(at);
    expect(before).toContain("The home's rule.");
    expect(before).toContain("<name>home-rivets</name>");

    policy = { ...NO_POLICY, disablePersonalResources: true };
    await open(at, { personalResources: true });
    const after = await served(at);
    for (const absent of [
      "The home's rule.",
      "home-rivets",
      "The computer's own rule.",
      "computer-rivets",
    ]) {
      expect(after, absent).not.toContain(absent);
    }
    expect(at.opened.at(-1)?.personalResources).toBe(false);
  });

  it("lists no working-copy skill under its own disableRepositorySkills, or the home's, and still loads AGENTS.md", async () => {
    vi.stubEnv("HOME", scratchDir("infinitary-policy-computer-"));
    let policy: EffectivePolicy = NO_POLICY;
    const at = await placed({ policy: () => policy });
    await open(at);
    const cwd = at.opened.at(-1)?.cwd as string;
    put(join(cwd, "AGENTS.md"), "The project's rule.\n");
    plantSkill(join(cwd, ".claude", "skills"), "project-rivets");

    await open(at);
    const before = await served(at);
    expect(before).toContain("The project's rule.");
    expect(before).toContain("<name>project-rivets</name>");

    policy = { ...NO_POLICY, disableRepositorySkills: true };
    await open(at);
    const own = await served(at);
    expect(own).toContain("The project's rule.");
    expect(own).not.toContain("project-rivets");

    policy = NO_POLICY;
    await open(at, { noRepositorySkills: true });
    const homes = await served(at);
    expect(homes).toContain("The project's rule.");
    expect(homes).not.toContain("project-rivets");
  });
});
