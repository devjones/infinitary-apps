import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AllowanceReaderCheck } from "@shared/allowanceReader";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import type { ComputerSignIns } from "@shared/signIns";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AccountBackend, statusFromHealth } from "../../src/core/accounts/accountBackend";
import { CUT_OFF_REFUSED } from "../../src/core/accounts/credentialHealth";
import { heldBySignIn, withheldModelsOf } from "../../src/core/computers/accountChoice";
import type { Computer } from "../../src/core/computers/computers";
import { createAccountStore } from "../../src/core/models/accountStore";
import type { AccountVault } from "../../src/core/pi/accountVault";
import { accountLimits } from "../../src/core/placed/accountLimits";
import { accountKey } from "../../src/core/placed/placedAccounts";
import { git } from "../../src/core/workspace/git";
import { NO_POLICY } from "../../src/shared/managedPolicy";
import { scratchDir } from "./scratchDirs";

/**
 * The computer port's one behavioral suite (src/core/computers/computers.ts;
 * INF-8661's approved plan, part 2): the same cases, with the same
 * assertions, run against each adapter, as `sessionContract.ts` runs one
 * suite against every session backend. A world gives the adapter over a
 * real account store holding two Claude accounts, each on a login that
 * reads healthy; the store is this suite's fixture, and nothing reaches a
 * provider.
 */

export type LoginFlowControl = {
  /** Makes the next Claude login wait on `bridge.prompt` and record the answer or cancellation. */
  holdNextPrompt: () => {
    promptId: string;
    prompted: Promise<void>;
    answered: Promise<string>;
    cancelled: Promise<boolean>;
  };
};

/** The computer's own working copies, made over real git for a case. */
export type CopyFixture = {
  /** Makes the task's working copy on that computer, on its task branch, and answers its folder. */
  prepare: (taskId: string) => Promise<string>;
  /** The home's record of the task closes. */
  close: (taskId: string) => void;
  /** That computer starts again, finding what a removal cut short left. */
  started?: () => Promise<void>;
};

export type ComputerWorld = {
  computer: Computer;
  copyFixture: CopyFixture;
  /** The store the computer's own sign-ins live in. */
  vault: AccountVault;
  /** Controls the next Claude login so answer and cancel can be tested against a live flow. */
  loginControl: LoginFlowControl;
  /** Number of times forge cancellation ran on that computer. */
  forgeCancels?: () => number;
  /** The stand-in folder that computer's own policy owner reads (docs/managed-policy.md, "In a journey"). */
  policyFolder: string;
  /** Has that computer read its policy again now, and the home hear what it says. */
  policyRead: () => Promise<void>;
  /** Takes the computer out of reach; absent for one that never leaves it (the home). */
  drop?: () => void;
  close: () => Promise<void> | void;
};

/** The list each world's source names for every account it holds. */
export const LISTED = (): readonly string[] => ["claude-listed"];

/** The two accounts each world's store holds, as `ownStore` makes them. */
export type OwnAccounts = { claude: string; second: string };

type HeldLoginPrompt = {
  promptId: string;
  markPrompted: () => void;
  resolveAnswered: (value: string) => void;
  resolveCancelled: (cancelled: boolean) => void;
};

/**
 * A Claude login that reads healthy, with no keychain and no network, on the
 * Terminal's login: its health says so as its binding does, as the real
 * backend reads both from one folder (`ClaudeAuth.subscriptionHealth`).
 */
function claudeStandIn(takeHeld: () => HeldLoginPrompt | null): AccountBackend {
  return {
    id: "claude",
    authTypes: () => ["oauth"],
    login: async ({ bridge }) => {
      const held = takeHeld();
      if (!held) return;
      held.markPrompted();
      try {
        const value = await bridge.prompt({
          promptId: held.promptId,
          providerId: CLAUDE_PROVIDER_ID,
          kind: "text",
          message: "Paste code",
        });
        held.resolveAnswered(value);
      } catch (error) {
        held.resolveCancelled(true);
        throw error;
      }
    },
    logout: async () => undefined,
    health: async () => ({
      state: "healthy",
      authType: "oauth",
      stamp: { login: "contract-login", written: "file:1", client: "2.1.234" },
      claudeLogin: "terminal",
    }),
    renew: async () => ({ outcome: "renewed" }),
    status: async () =>
      statusFromHealth({ state: "healthy", authType: "oauth", claudeLogin: "terminal" }),
    binding: () => ({ via: "default-login" }),
  };
}

/** A computer's own store, signed in to Claude twice. */
export async function ownStore(
  prefix: string,
): Promise<{ vault: AccountVault; accounts: OwnAccounts; loginControl: LoginFlowControl }> {
  const dataDir = scratchDir(prefix);
  let held: HeldLoginPrompt | null = null;
  let promptSeq = 0;
  const loginControl: LoginFlowControl = {
    holdNextPrompt: () => {
      promptSeq += 1;
      const promptId = `contract-prompt-${promptSeq}`;
      let markPrompted = () => {};
      let resolveAnswered = (_value: string) => {};
      let resolveCancelled = (_cancelled: boolean) => {};
      const prompted = new Promise<void>((resolve) => {
        markPrompted = resolve;
      });
      const answered = new Promise<string>((resolve) => {
        resolveAnswered = resolve;
      });
      const cancelled = new Promise<boolean>((resolve) => {
        resolveCancelled = resolve;
      });
      held = { promptId, markPrompted, resolveAnswered, resolveCancelled };
      return { promptId, prompted, answered, cancelled };
    },
  };
  const { vault } = createAccountStore(
    { accountsDir: join(dataDir, "accounts") },
    {
      backends: [
        claudeStandIn(() => {
          const next = held;
          held = null;
          return next;
        }),
      ],
      packaged: false,
      claudeConfigDir: () => join(dataDir, "claude-config"),
      rail: "home",
    },
  );
  const bridge = {
    prompt: async () => "answer",
    notify: () => {},
    openExternal: async () => {},
  };
  const claude = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge);
  const second = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge);
  return { vault, accounts: { claude: claude.id, second: second.id }, loginControl };
}

/**
 * Each world's stand-in for running an allowance reader there: it answers
 * which command reached it, as the failure a run of that command would
 * give, so a case sees the command crossed whole. The runner itself is
 * allowanceReader.integration.test.ts's.
 */
export async function readerCheck(command: string): Promise<AllowanceReaderCheck> {
  return command === "hub-usage --json"
    ? { ok: false, reason: "reader_timeout" }
    : { ok: false, reason: "reader_failed" };
}

function rowOf(signIns: ComputerSignIns | undefined, accountId: string) {
  return signIns?.accounts.find((row) => row.id === accountId);
}

/** Runs the suite on one adapter; `open` makes a fresh world over a store `ownStore` made. */
export function computerContract(
  name: string,
  open: () => Promise<{ world: ComputerWorld; accounts: OwnAccounts }>,
): void {
  describe(`the computer port: ${name}`, () => {
    const closes: (() => Promise<void> | void)[] = [];
    afterEach(async () => {
      for (const close of closes.splice(0).reverse()) await close();
    });
    const world = async () => {
      const opened = await open();
      closes.push(opened.world.close);
      return opened;
    };

    // The approved enterprise controls plan (docs/managed-policy.md, "On every
    // computer"): each computer's administrator policy, from its own sources,
    // through the same port as its sign-ins.
    it("says the administrator policy its own sources hold, and follows a change either way", async () => {
      const { world: opened } = await world();
      expect(opened.computer.policy()).toEqual({
        sources: [],
        effective: {
          ...NO_POLICY,
        },
      });
      const file = join(opened.policyFolder, "managed-policy.json");
      writeFileSync(file, JSON.stringify({ disableBrowser: true, extra: 1 }));
      await opened.policyRead();
      expect(opened.computer.policy()).toEqual({
        sources: [
          {
            kind: "file",
            location: file,
            state: "read",
            values: { disableBrowser: true },
            unknownKeys: ["extra"],
            unknownValues: [],
          },
        ],
        effective: {
          ...NO_POLICY,
          disableBrowser: true,
        },
      });
      writeFileSync(file, JSON.stringify({ disableBrowser: false }));
      await opened.policyRead();
      expect(opened.computer.policy()?.effective).toEqual({
        ...NO_POLICY,
      });
    });

    it("says its store's rows, whole, after it was asked", async () => {
      const { world: w, accounts } = await world();
      const said = await w.computer.signIns.fresh();
      expect(said?.signIns.accounts.map((row) => row.id).sort()).toEqual(
        [accounts.claude, accounts.second].sort(),
      );
      expect(said?.signIns.accounts).toEqual(await w.vault.views());
      expect(said?.signIns.custom).toEqual([]);
      expect(typeof said?.asOf).toBe("number");
    });

    // INF-8661's plan, part 4: the account cards read every computer's
    // accounts by one rule, so each adapter states the same facts.
    it("names each account's standing now, after it said its rows", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      const now = w.computer.signIns.now();
      const views = await w.vault.views();
      expect([...(now?.accounts ?? [])].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [accounts.claude, accounts.second].sort().map((id) => ({
          id,
          providerId: CLAUDE_PROVIDER_ID,
          label: views.find((row) => row.id === id)?.label,
          enabled: true,
          // The stand-in's login is the Terminal's (`binding` `default-login`).
          onTerminalLogin: true,
          onAccess: false,
          spent: false,
        })),
      );
    });

    it("shows each change made through set in the next said, and keeps it in its own store", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      const signIns = w.computer.signIns;

      await signIns.set({ kind: "rename", accountId: accounts.second, label: "Studio Claude" });
      expect(rowOf((await signIns.said())?.signIns, accounts.second)?.label).toBe("Studio Claude");

      await signIns.set({ kind: "set-enabled", accountId: accounts.second, enabled: false });
      expect(rowOf((await signIns.said())?.signIns, accounts.second)?.enabled).toBe(false);

      await signIns.set({
        kind: "pin",
        providerId: CLAUDE_PROVIDER_ID,
        accountId: accounts.claude,
      });
      expect(rowOf((await signIns.said())?.signIns, accounts.claude)?.pinned).toBe(true);
      expect(rowOf((await signIns.said())?.signIns, accounts.second)?.pinned).toBe(false);

      await signIns.set({ kind: "keep-going", accountId: accounts.claude, on: true });
      expect(rowOf((await signIns.said())?.signIns, accounts.claude)?.keepGoingOnCredits).toBe(
        true,
      );

      // The approved Use on setting (docs/subscriptions-tab.md, "Use on") goes through the port too.
      await signIns.set({ kind: "use-on", accountId: accounts.claude, projects: ["acme-api"] });
      expect(rowOf((await signIns.said())?.signIns, accounts.claude)?.useOn).toEqual(["acme-api"]);

      await signIns.set({ kind: "remove", accountId: accounts.second });
      expect(rowOf((await signIns.said())?.signIns, accounts.second)).toBeUndefined();

      // Saved where the account lives, not only in what was said.
      expect(w.vault.get(accounts.second)).toBeUndefined();
      expect(w.vault.get(accounts.claude)?.keepGoingOnCredits).toBe(true);
      expect(w.vault.get(accounts.claude)?.useOn).toEqual(["acme-api"]);
    });

    it("saves an allowance reader where the account lives, shows it in the next said, and removes it", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      const signIns = w.computer.signIns;
      await signIns.set({
        kind: "allowance-reader",
        accountId: accounts.claude,
        command: "hub-usage --json",
      });
      expect(rowOf((await signIns.said())?.signIns, accounts.claude)?.allowanceReader).toBe(
        "hub-usage --json",
      );
      expect(
        rowOf((await signIns.said())?.signIns, accounts.second)?.allowanceReader,
      ).toBeUndefined();
      expect(w.vault.allowanceReader(accounts.claude)).toBe("hub-usage --json");

      await signIns.set({ kind: "allowance-reader", accountId: accounts.claude, command: null });
      expect(
        rowOf((await signIns.said())?.signIns, accounts.claude)?.allowanceReader,
      ).toBeUndefined();
      expect(w.vault.allowanceReader(accounts.claude)).toBeUndefined();
    });

    it("runs Check now there with the whole command and answers what it read, saving nothing", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      await expect(w.computer.signIns.checkReader("hub-usage --json")).resolves.toEqual({
        ok: false,
        reason: "reader_timeout",
      });
      expect(w.vault.allowanceReader(accounts.claude)).toBeUndefined();
    });

    it("INF-8793: extends a limited account on the computer that owns it without narrowing an unrestricted account", async () => {
      const { world: w, accounts } = await world();
      const signIns = w.computer.signIns;
      await signIns.fresh();
      await signIns.set({ kind: "use-on", accountId: accounts.claude, projects: ["acme-api"] });
      for (const accountId of [accounts.claude, accounts.second]) {
        await signIns.set({ kind: "allow-new-project", accountId, projectId: "acme-web" });
      }
      const said = (await signIns.said())?.signIns;
      expect(rowOf(said, accounts.claude)?.useOn).toEqual(["acme-api", "acme-web"]);
      expect(w.vault.get(accounts.claude)?.useOn).toEqual(["acme-api", "acme-web"]);
      expect(rowOf(said, accounts.second)).not.toHaveProperty("useOn");
      expect(w.vault.get(accounts.second)).not.toHaveProperty("useOn");
    });

    it("leaves a Claude account's own list out of what it says", async () => {
      // Each world's source names a list for every account (`LISTED`); the
      // report keeps one only for a Codex or Grok account, which the home's
      // rail narrows by (signInsReport.ts). This store holds only Claude.
      const { world: w } = await world();
      const served = (await w.computer.signIns.fresh())?.signIns.served ?? [];
      expect(served.length).toBeGreaterThan(0);
      expect(served.filter((row) => row.accountList)).toEqual([]);
    });

    // INF-11370 (INF-11366's plan, part 1): what the account rules read of
    // a computer is one shape on every computer, so each adapter says the
    // same facts the rules decide by.
    it("says a lost sign-in or a refusal alone holding it, and never a spent allowance, so a start waits only for a sign-in", async () => {
      const { world: w, accounts } = await world();
      const now = Date.now();
      w.vault.noteCutOff(accounts.claude, { class: "signed_out" });
      w.vault.noteCutOff(accounts.second, { class: "no_headroom", resetsAt: now + 3_600_000 });
      expect(heldBySignIn((await w.computer.signIns.fresh())?.signIns, now)).toBeUndefined();

      // A refusal outlives the spent allowance (`AccountVault.noteCutOff`).
      w.vault.noteCutOff(accounts.second, { class: "refused" });
      const held = (await w.computer.signIns.fresh())?.signIns;
      expect(heldBySignIn(held, now)?.id).toBe(accounts.claude);
      // The refused account's models give the downgrade words naming its refusal.
      expect(
        withheldModelsOf(held, now, () => [{ provider: CLAUDE_PROVIDER_ID, id: "claude-listed" }]),
      ).toContainEqual({
        provider: CLAUDE_PROVIDER_ID,
        id: "claude-listed",
        reason: CUT_OFF_REFUSED,
      });
    });

    it("says no row for an account it no longer holds, so that account allows no project", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      await w.computer.signIns.set({ kind: "remove", accountId: accounts.second });
      const rows = (await w.computer.signIns.said())?.signIns.accounts ?? [];
      const limits = accountLimits({ home: () => rows, there: () => rows });
      expect(limits.allows(accounts.claude, "acme-api")).toBe(true);
      expect(limits.allows(accounts.second, "acme-api")).toBe(false);
      expect(limits.allows(accountKey("mac-mini", accounts.second), "acme-api")).toBe(false);
    });

    it("refuses a change to an account it does not hold, and says nothing new", async () => {
      const { world: w } = await world();
      const before = await w.computer.signIns.fresh();
      await expect(
        w.computer.signIns.set({ kind: "rename", accountId: "acct-nobody", label: "Nobody" }),
      ).rejects.toThrow();
      expect((await w.computer.signIns.said())?.signIns.accounts).toEqual(before?.signIns.accounts);
    });

    it("refuses a change while out of reach in words that say so, and keeps what it said before", async (context) => {
      const { world: w, accounts } = await world();
      if (!w.drop) {
        context.skip();
        return;
      }
      const before = await w.computer.signIns.fresh();
      w.drop();
      expect(w.computer.reach()).toBe("out-of-reach");
      await expect(
        w.computer.signIns.set({ kind: "rename", accountId: accounts.second, label: "Away" }),
      ).rejects.toThrow("is out of reach, so nothing was sent.");
      await expect(w.computer.signIns.custom.profiles()).rejects.toThrow(
        "is out of reach, so nothing was sent.",
      );
      expect(await w.computer.signIns.fresh()).toEqual(before);
      expect(w.vault.get(accounts.second)?.label).not.toBe("Away");
    });

    it("serves custom connection profiles matching the computer's vault and cancels a draft", async () => {
      const { world: w } = await world();
      const profiles = await w.computer.signIns.custom.profiles();
      expect(profiles).toEqual(w.vault.customProfiles());
      expect(profiles.length).toBeGreaterThan(0);
      const cancelSpy = vi.spyOn(w.vault, "customCancel");
      expect(await w.computer.signIns.custom.cancel("draft-1")).toEqual({ ok: true });
      expect(cancelSpy).toHaveBeenCalledWith("draft-1");
    });

    it("adds an account into the computer's store, signs in again, answers/cancels flows and refuses unknown accounts", async () => {
      const { world: w, accounts } = await world();
      await w.computer.signIns.fresh();
      const pendingPrompts = new Map<
        string,
        { resolve: (value: string) => void; reject: (error: Error) => void }
      >();
      const controllers = new Set<AbortController>();
      const bridge = {
        stoppable: async <T>(
          run: (b: {
            prompt: (prompt: { promptId: string }) => Promise<string>;
            notify: () => void;
            openExternal: () => Promise<void>;
            signal: AbortSignal;
          }) => Promise<T>,
        ) => {
          const controller = new AbortController();
          controllers.add(controller);
          try {
            return await run({
              prompt: (prompt) =>
                new Promise<string>((resolve, reject) => {
                  pendingPrompts.set(prompt.promptId, { resolve, reject });
                }),
              notify: () => {},
              openExternal: async () => {},
              signal: controller.signal,
            });
          } finally {
            controllers.delete(controller);
          }
        },
      };

      const beforeCount = (await w.vault.views()).length;
      const added = await w.computer.signIns.add(CLAUDE_PROVIDER_ID, "oauth", {}, bridge);
      expect("id" in added || "signInId" in added).toBe(true);
      await vi.waitFor(async () => {
        expect((await w.vault.views()).length).toBe(beforeCount + 1);
      });
      const afterAdd = await w.computer.signIns.fresh();
      expect(afterAdd?.signIns.accounts.length).toBe(beforeCount + 1);

      const reauthed = await w.computer.signIns.signIn(accounts.claude, {}, bridge);
      expect("id" in reauthed || "signInId" in reauthed).toBe(true);

      await expect(w.computer.signIns.signIn("acct-nobody", {}, bridge)).rejects.toThrow(
        /no account|not found|unknown account/i,
      );

      const flowBridge = {
        answer: (promptId: string, value: string | null) => {
          const pending = pendingPrompts.get(promptId);
          if (pending) {
            pendingPrompts.delete(promptId);
            if (value === null) pending.reject(new Error("Sign in cancelled"));
            else pending.resolve(value);
          }
          return { ok: true as const };
        },
        cancel: () => {
          for (const controller of controllers) controller.abort();
          for (const [id, pending] of pendingPrompts) {
            pendingPrompts.delete(id);
            pending.reject(new Error("Sign in cancelled"));
          }
          return { ok: true as const };
        },
      };

      const heldAnswer = w.loginControl.holdNextPrompt();
      const adding = w.computer.signIns.add(CLAUDE_PROVIDER_ID, "oauth", {}, bridge);
      await heldAnswer.prompted;
      const answerSignInId = pendingPrompts.has(heldAnswer.promptId)
        ? undefined
        : await adding.then((result) => ("signInId" in result ? result.signInId : undefined));
      await vi.waitFor(async () => {
        expect(
          await w.computer.signIns.answer(
            heldAnswer.promptId,
            "secret-code",
            flowBridge,
            answerSignInId,
          ),
        ).toEqual({ ok: true });
      });
      expect(await heldAnswer.answered).toBe("secret-code");
      await adding;

      const heldCancel = w.loginControl.holdNextPrompt();
      const cancelling = w.computer.signIns.add(CLAUDE_PROVIDER_ID, "oauth", {}, bridge);
      await heldCancel.prompted;
      const cancelSignInId = pendingPrompts.has(heldCancel.promptId)
        ? undefined
        : await cancelling.then((result) => ("signInId" in result ? result.signInId : undefined));
      expect(await w.computer.signIns.cancel(flowBridge, cancelSignInId)).toEqual({ ok: true });
      expect(await heldCancel.cancelled).toBe(true);
      await cancelling.catch(() => {});
    });

    // INF-11366's plan, part copy-shape: one typed shape of a task's working
    // copy, built by one function on every computer and read through the
    // port's copies side.
    it("reads a working copy's shape: its folder, what it holds unmerged, and kept once its task closed", async () => {
      const { world: w } = await world();
      const folder = await w.copyFixture.prepare("t-shape");
      writeFileSync(join(folder, "footer.html"), "<footer>blue</footer>\n");
      await commitAll(folder, "feat: a blue footer");
      writeFileSync(join(folder, "draft.txt"), "a draft\n");

      expect(await w.computer.copies.shape("t-shape")).toEqual({
        folder,
        unmerged: { dirty: true, unlandedCommits: 1 },
        kept: false,
        leftoverBranches: [],
      });
      w.copyFixture.close("t-shape");
      expect((await w.computer.copies.shape("t-shape")).kept).toBe(true);
      expect(await w.computer.copies.shape("t-none")).toEqual({
        folder: null,
        unmerged: null,
        kept: false,
        leftoverBranches: [],
      });
    });

    it("reads a task branch whose folder is gone as a copy with no folder and that branch left", async () => {
      const { world: w } = await world();
      const folder = await w.copyFixture.prepare("t-branch");
      writeFileSync(join(folder, "footer.html"), "<footer>blue</footer>\n");
      await commitAll(folder, "feat: a blue footer");
      const branch = await git(folder, ["symbolic-ref", "--short", "HEAD"]);
      const repo = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      await git(repo, ["worktree", "remove", "--force", folder]);
      await w.copyFixture.started?.();

      expect(await w.computer.copies.shape("t-branch")).toEqual({
        folder: null,
        unmerged: { dirty: false, unlandedCommits: 1 },
        kept: false,
        leftoverBranches: [branch],
      });
    });

    it("discards a closed task's copy with what it holds, its branch included", async () => {
      const { world: w } = await world();
      const folder = await w.copyFixture.prepare("t-discard");
      writeFileSync(join(folder, "draft.txt"), "a draft\n");
      const branch = await git(folder, ["symbolic-ref", "--short", "HEAD"]);
      const repo = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      w.copyFixture.close("t-discard");

      await w.computer.copies.discard("t-discard");

      expect(existsSync(folder)).toBe(false);
      await expect(
        git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]),
      ).rejects.toThrow();
      expect((await w.computer.copies.shape("t-discard")).folder).toBeNull();
    });

    it("cancels a forge sign-in on that computer through the port", async () => {
      const { world: w } = await world();
      await w.computer.signIns.fresh();
      await w.computer.signIns.forges.signIn("github.com");
      await w.computer.signIns.forges.cancel();
      if (w.forgeCancels) {
        await vi.waitFor(() => {
          expect(w.forgeCancels?.()).toBe(1);
        });
      }
    });
  });
}

async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, ["add", "-A"]);
  await git(dir, [
    ...["-c", "user.name=Crewmate", "-c", "user.email=crew@localhost"],
    ...["commit", "-q", "-m", message],
  ]);
}
