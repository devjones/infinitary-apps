import type { Card } from "@shared/cards";
import { SECRET_ASK_CARD_WORDS, secretKeepFields } from "@shared/secrets";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProtectedSecrets } from "../../core/secrets/protected";
import { SecretsSettings } from "../../core/secrets/settings";
import { createDarwinSecretCustody, type DarwinCustodyApi } from "./darwinSecretCustody";
import type { KeychainFile } from "./keychainProcess";
import { darwinUnlock, interactiveUnlock } from "./nativeSecrets";

// Intent: INF-7345 - after an update to a release signed by another Apple team,
// Save said Secrets storage was locked, Unlock and the Keychain password
// changed nothing, and the card dropped Unlock as if it had worked. An Unlock
// that leaves storage locked keeps Unlock on the card and in Settings and says
// to choose Always Allow; one that re-trusts the app lets Save keep the secret.
// The captain's review: while storage is locked, Unlock is the card's one step,
// under a warning in its body, with no Save beside it.
// The Mac's real composition (createDarwinSecretCustody, darwinUnlock,
// interactiveUnlock) runs under SecretsSettings and ProtectedSecrets; only the
// Security.framework calls and the keychain file's child are stand-ins.

type Caller = "old-team" | "new-team";
type Dialog = "allow" | "always-allow" | "deny";
// The OSStatus codes macOS answers: a silent read of an item another team's
// app made gave errSecAuthFailed on a scratch keychain (INF-7345's live probe).
const OK = 0;
const NOT_FOUND = -25300;
const AUTH_FAILED = -25293;
const USER_CANCELED = -128;

/**
 * The login keychain, unlocked, holding generic passwords that trust the team
 * that made them. Another team's silent read is refused; an interactive one
 * shows the access dialog, answered from `dialogs`: Allow hands the value once
 * and changes nothing, Always Allow also trusts the caller from then on.
 */
function standInKeychain() {
  const items = new Map<string, { bytes: Buffer; trusts: Set<Caller> }>();
  const state = { caller: "old-team" as Caller, interaction: false, dialogs: [] as Dialog[] };
  const shown: string[] = [];
  const lookup = (service: string, account: string) => {
    const item = items.get(`${service}/${account}`);
    if (!item) return { status: NOT_FOUND };
    if (item.trusts.has(state.caller)) return { status: OK, bytes: Buffer.from(item.bytes) };
    if (!state.interaction) return { status: AUTH_FAILED };
    shown.push(account);
    const answer = state.dialogs.shift() ?? "deny";
    if (answer === "deny") return { status: USER_CANCELED };
    if (answer === "always-allow") item.trusts.add(state.caller);
    return { status: OK, bytes: Buffer.from(item.bytes) };
  };
  const api: DarwinCustodyApi = {
    setUserInteractionAllowed: (allowed) => {
      state.interaction = allowed;
    },
    read: (service, account) => lookup(service, account),
    readOffThread: async (service, account) => lookup(service, account),
    write: (service, account, bytes) => {
      const key = `${service}/${account}`;
      const found = lookup(service, account);
      if (found.status === OK) {
        const item = items.get(key);
        if (item) item.bytes = Buffer.from(bytes);
        return OK;
      }
      if (found.status !== NOT_FOUND) return found.status;
      items.set(key, { bytes: Buffer.from(bytes), trusts: new Set([state.caller]) });
      return OK;
    },
    remove: () => OK,
    state: () => ({ status: OK, flags: 7 }),
  };
  return { api, state, shown };
}

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;
const SERVICE = "Infinitary Secrets";
const KEYCHAIN = "/Users/someone/Library/Keychains/login.keychain-db";
const MAC = process.platform === "darwin";
const LOCKED = SECRET_ASK_CARD_WORDS.lock(false, MAC);
const STILL_LOCKED = SECRET_ASK_CARD_WORDS.lock(true, MAC);
const UNLOCK_ONLY = [SECRET_ASK_CARD_WORDS.dontSave, SECRET_ASK_CARD_WORDS.unlock];

function app(keychain: ReturnType<typeof standInKeychain>, dir: string) {
  const cards: Raised[] = [];
  // The log in unlocked the login keychain itself, so Unlock shows no unlock dialog.
  const file: KeychainFile = {
    status: async () => "unlocked",
    unlock: async () => ({ kind: "unlocked" }),
  };
  const custody = createDarwinSecretCustody(keychain.api, { service: SERVICE });
  const unlock = darwinUnlock(
    KEYCHAIN,
    file,
    interactiveUnlock(
      createDarwinSecretCustody(keychain.api, { service: SERVICE, interactive: true }),
      custody,
    ),
  );
  const settings = new SecretsSettings({
    open: (initialize) =>
      ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        now: () => 1000,
        authentication: { available: async () => true, confirm: async () => true },
      }),
    unlock,
    raise: (card) => {
      cards.push(card);
    },
    withdraw: () => {},
    changed: () => {},
    taskTitle: () => "Send the weekly digest",
    now: () => 1000,
  });
  const save = () => {
    const card = cards.at(-1);
    const keep = card && secretKeepFields({ ...card, author: "host" });
    if (!keep) throw new Error("The card asks for no secret.");
    return settings.keep({
      pass: keep.pass,
      values: [{ field: keep.fields[0]?.id ?? "", value: "invented-email-service-key" }],
    });
  };
  const press = async (label: string) => {
    const effect = cards.at(-1)?.actions.find((action) => action.label === label)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error(`No ${label} on the card.`);
    await settings.decide(effect.arg);
  };
  const labels = () => cards.at(-1)?.actions.map((action) => action.label);
  const body = () => cards.at(-1)?.body ?? "";
  return { settings, save, press, labels, body };
}

/** A secret an earlier release kept, signed by the old team; then the update to the new team's release. */
async function keptBeforeTheTeamSwitch() {
  const keychain = standInKeychain();
  const dir = scratchDir("unlock-team-switch-");
  await app(keychain, dir).settings.put({
    ref: "openai",
    label: "An earlier key",
    value: "invented-earlier",
    expectedVersion: 0,
    expectedRevision: null,
    environment: "",
  });
  keychain.state.caller = "new-team";
  return { keychain, after: app(keychain, dir) };
}

const ASK = {
  id: "email-key",
  reason: "Send mail through the email service",
  secrets: [{ name: "Email service API key" }],
};

describe("Unlock after the Keychain stopped trusting the app", () => {
  it("the ask comes up locked, and Allow on each dialog leaves it locked with the Always Allow line", async () => {
    const { keychain, after } = await keptBeforeTheTeamSwitch();
    await after.settings.askToKeep("task-a", ASK);
    expect(after.labels()).toEqual(UNLOCK_ONLY);
    expect(after.body()).toContain(LOCKED.title);
    keychain.state.dialogs = ["allow", "allow"];
    await after.press(SECRET_ASK_CARD_WORDS.unlock);
    expect(keychain.shown).toEqual(["root", "authority-head"]);
    expect(after.labels()).toEqual(UNLOCK_ONLY);
    expect(after.body()).toContain(STILL_LOCKED.title);
    expect(after.body()).toContain(STILL_LOCKED.how);
  });

  it("Always Allow on one dialog and Deny on the other keep Unlock too", async () => {
    for (const dialogs of [["always-allow", "allow"], ["deny"]] as Dialog[][]) {
      const { keychain, after } = await keptBeforeTheTeamSwitch();
      await after.settings.askToKeep("task-a", ASK);
      keychain.state.dialogs = dialogs;
      await after.press(SECRET_ASK_CARD_WORDS.unlock);
      expect(after.labels()).toEqual(UNLOCK_ONLY);
      expect(after.body()).toContain(STILL_LOCKED.how);
    }
  });

  it("Always Allow on both dialogs re-trusts the app: Save comes back and keeps the secret", async () => {
    const { keychain, after } = await keptBeforeTheTeamSwitch();
    await after.settings.askToKeep("task-a", ASK);
    keychain.state.dialogs = ["always-allow", "always-allow"];
    await after.press(SECRET_ASK_CARD_WORDS.unlock);
    expect(after.labels()).toEqual([
      SECRET_ASK_CARD_WORDS.dontSave,
      SECRET_ASK_CARD_WORDS.save(false),
    ]);
    expect(after.body()).not.toContain(LOCKED.title);
    expect(await after.save()).toEqual({ kept: true });
  });

  it("Settings' Unlock says the same while storage stays locked, and nothing once it opens", async () => {
    const { keychain, after } = await keptBeforeTheTeamSwitch();
    expect((await after.settings.view()).availability).toBe("locked");
    keychain.state.dialogs = ["allow", "allow"];
    const still = await after.settings.action({ kind: "unlock" });
    expect({ availability: still.availability, message: still.message }).toEqual({
      availability: "locked",
      message: STILL_LOCKED.how,
    });
    keychain.state.dialogs = ["always-allow", "always-allow"];
    const open = await after.settings.action({ kind: "unlock" });
    expect({ availability: open.availability, message: open.message }).toEqual({
      availability: "available",
      message: null,
    });
  });
});
