import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Card } from "@shared/cards";
import { SECRET_ROW_VALUE, SECRETS_WORDS, secretRowField } from "@shared/secrets";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ProtectedSecrets } from "./protected";
import { SECRET_REQUEST_LIFETIME_MS } from "./requests";
import { SecretsSettings } from "./settings";
import { SECRET_CARD_ROWS } from "./useCards";

// Intent: INF-10968's approved plan, part 1, for the outside request #901
// (approving a series of secret uses asked for the Windows password seven
// times in a row): crew secret uses that wait at the same time join one
// Secrets card with ticked rows, each naming its task; one press asks the
// system once and allows exactly the ticked rows the card listed; an
// unticked row ends refused; Always allow and Allow for each task show only
// when every row offers them; a new ask revises a waiting row in place only
// for the same program and secrets. Its lab: seven tasks asking at once take
// one confirmation (S1), and one task's five different runs all run (S5).
// Custody and the system confirmation are disposable stand-ins that count;
// every program is a real one this computer runs.

type Raised = Omit<Card, "author" | "priority" | "status" | "createdAt">;
type Answers = { name: string; values: string[] }[];

function fixture(options: { canConfirm?: boolean } = {}) {
  const custody = disposableCustody();
  const dir = scratchDir("secrets-shared-card-");
  const cards: Raised[] = [];
  const withdrawn: string[] = [];
  const heard: { task: string; state: string }[] = [];
  const reasons: string[] = [];
  let confirms = 0;
  const settings = new SecretsSettings({
    open: (initialize) =>
      ProtectedSecrets.open({
        dir,
        custody,
        initialize,
        environment: () => ({}),
        authentication: {
          available: async () => options.canConfirm !== false,
          confirm: async (reason) => {
            confirms += 1;
            reasons.push(reason);
            return true;
          },
        },
      }),
    raise: (card) => {
      cards.push(card);
    },
    withdraw: (id) => {
      withdrawn.push(id);
    },
    changed: () => {},
    settled: (task, receipt) => {
      heard.push({ task, state: receipt.state });
    },
    taskOpen: () => true,
    taskTitle: (task) => `Title of ${task}`,
  });
  const put = (ref: string) =>
    settings.put({
      ref,
      label: ref,
      value: `invented-${ref}`,
      expectedVersion: 0,
      expectedRevision: null,
      environment: "",
    });
  /** The newest drawing of each card still up. */
  const up = () => {
    const newest = new Map<string, Raised>();
    for (const card of cards) newest.set(card.id, card);
    return [...newest.values()].filter((card) => !withdrawn.includes(card.id));
  };
  const click = async (label: string, card: Raised | undefined, answers?: Answers) => {
    const effect = card?.actions.find((action) => action.label === label)?.effect;
    if (effect?.kind !== "host" || effect.op !== "secrets-decision" || !effect.arg)
      throw new Error(`No trusted action labelled ${label} on ${card?.id}.`);
    await settings.decide(effect.arg, "card", undefined, answers);
  };
  const state = async (request: string) =>
    (await settings.view()).uses.find((use) => use.request === request)?.state ??
    (await settings.view()).history.find((item) => item.request === request)?.state;
  const ended = (request: string) =>
    vi.waitFor(async () =>
      expect(["completed", "failed", "denied", "cancelled"]).toContain(await state(request)),
    );
  return {
    settings,
    cards,
    up,
    put,
    click,
    state,
    ended,
    heard,
    reasons,
    confirms: () => confirms,
  };
}

async function work() {
  const cwd = await realpath(scratchDir("secrets-shared-card-work-"));
  const ran = join(cwd, "ran");
  await writeFile(join(cwd, "upload.sh"), `test -n "$KEY" && echo "$*" >> "${ran}"\n`);
  return {
    cwd,
    script: join(cwd, "upload.sh"),
    ran: async () =>
      (await readFile(ran, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).sort(),
  };
}

type Fixture = ReturnType<typeof fixture>;
type Work = Awaited<ReturnType<typeof work>>;

const ask = (f: Fixture, w: Work, task: string, id: string, argv: string[], ref = "release-key") =>
  f.settings
    .commandFor({ task })
    .inject({ id, reason: `Upload ${id}`, cwd: w.cwd, argv, env: { KEY: ref } });

/** A click's reading of the boxes: each listed row ticked unless named in `unticked`. */
const boxes = (requests: readonly string[], unticked: readonly string[] = []): Answers =>
  requests.map((request) => ({
    name: secretRowField(request),
    values: unticked.includes(request) ? [] : [SECRET_ROW_VALUE],
  }));

describe("crew secret uses that wait together share one card", () => {
  it("seven tasks asking at once take one confirmation, and all seven run (lab S1)", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const asked = [];
    for (let i = 1; i <= 7; i++)
      asked.push(await ask(f, w, `task-${i}`, `u${i}`, ["/bin/sh", w.script, `--n${i}`]));
    expect(asked.map((one) => one.state)).toEqual(Array(7).fill("waiting"));
    const [card] = f.up();
    expect(f.up()).toHaveLength(1);
    expect(card?.title).toBe("Give secrets to 7 programs?");
    // Each row names its task, and the card belongs to no one task.
    for (let i = 1; i <= 7; i++) expect(card?.body).toContain(`Task: Title of task-${i}`);
    expect(card?.taskId).toBeUndefined();
    // Each of those tasks waits on the captain while the card is up (`ListedTasks`).
    expect(f.settings.tasksOnCard(card?.id ?? "")).toEqual(
      Array.from({ length: 7 }, (_, i) => `task-${i + 1}`),
    );
    await f.click(SECRETS_WORDS.once, card, boxes(asked.map((one) => one.request)));
    for (const one of asked) await f.ended(one.request);
    expect(f.confirms()).toBe(1);
    expect(f.reasons).toEqual(["Allow the 7 exact Secrets uses shown in Infinitary once."]);
    expect(await w.ran()).toEqual(["--n1", "--n2", "--n3", "--n4", "--n5", "--n6", "--n7"]);
  });

  it("one task's five different runs asked at once all run after one confirmation (lab S5)", async () => {
    const f = fixture();
    await f.put("release-key");
    await f.put("other-key");
    const w = await work();
    // The script run as a program of its own, through its #! line: present on Linux and macOS alike.
    const direct = join(w.cwd, "direct.sh");
    await writeFile(direct, `#!/bin/sh\n. "${w.script}"\n`, { mode: 0o755 });
    const plan: [string[], string][] = [
      [["/bin/sh", w.script], "release-key"],
      [["/bin/bash", w.script], "release-key"],
      [["/bin/sh", w.script], "other-key"],
      [[direct], "release-key"],
      [[direct], "other-key"],
    ];
    const asked = [];
    for (const [i, [program, ref]] of plan.entries())
      asked.push(await ask(f, w, "one-task", `u${i + 1}`, [...program, `--n${i + 1}`], ref));
    expect(await Promise.all(asked.map((one) => f.state(one.request)))).toEqual(
      Array(5).fill("waiting"),
    );
    expect(f.up()).toHaveLength(1);
    // One task asked every row, so the card is that task's.
    expect(f.up()[0]?.taskId).toBe("one-task");
    await f.click(SECRETS_WORDS.once, f.up()[0], boxes(asked.map((one) => one.request)));
    for (const one of asked) await f.ended(one.request);
    expect(f.confirms()).toBe(1);
    expect(await w.ran()).toEqual(["--n1", "--n2", "--n3", "--n4", "--n5"]);
  });

  it("an ask for the same program and secrets revises its row in place; another program joins", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const first = await ask(f, w, "one-task", "a", ["/bin/sh", w.script, "--a"]);
    const again = await ask(f, w, "one-task", "b", ["/bin/sh", w.script, "--b"]);
    expect(await f.state(first.request)).toBe("cancelled");
    expect(f.up()).toHaveLength(1);
    expect(f.up()[0]?.id).toBe(`card-secrets-use-${first.request}`);
    expect(f.up()[0]?.title).not.toContain("programs");
    const other = await ask(f, w, "one-task", "c", ["/bin/bash", w.script, "--c"]);
    expect(await f.state(again.request)).toBe("waiting");
    expect(await f.state(other.request)).toBe("waiting");
    expect(f.up()).toHaveLength(1);
    expect(f.up()[0]?.title).toBe("Give secrets to 2 programs?");
  });

  // A later row's proof is spent at once, never after an earlier row's
  // whole run: each run starts while one confirmation's window is open.
  for (const label of [SECRETS_WORDS.once, SECRETS_WORDS.eachTask])
    it(`${label} starts every ticked row while the oldest row's program still runs`, async () => {
      const f = fixture();
      await f.put("release-key");
      const w = await work();
      const release = join(w.cwd, "release");
      const hold = join(w.cwd, "hold.sh");
      await writeFile(hold, `while [ ! -f "${release}" ]; do sleep 0.05; done\n. "${w.script}"\n`);
      // A failed expectation still lets the held program end.
      onTestFinished(() => writeFile(release, ""));
      const a = await ask(f, w, "task-a", "a", ["/bin/sh", hold, "--a"]);
      const b = await ask(f, w, "task-b", "b", ["/bin/bash", w.script, "--b"]);
      const clicked = f.click(label, f.up()[0], boxes([a.request, b.request]));
      await vi.waitFor(async () => expect(await w.ran()).toEqual(["--b"]));
      expect(await f.state(a.request)).toBe("executing");
      await writeFile(release, "");
      await clicked;
      await f.ended(a.request);
      expect(await w.ran()).toEqual(["--a", "--b"]);
      expect(f.confirms()).toBe(1);
    });

  // The goal's "each use keeps every fact it binds": a row whose secret was
  // replaced after the card was drawn fails its recheck before the one
  // confirmation, which then asks for the unchanged rows only.
  it("a ticked row whose secret changed after the card was drawn ends invalidated, and the rest run under one confirmation", async () => {
    const f = fixture();
    await f.put("release-key");
    await f.put("other-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/sh", w.script, "--b"], "other-key");
    const c = await ask(f, w, "task-c", "c", ["/bin/bash", w.script, "--c"]);
    const card = f.up()[0];
    const other = (await f.settings.view()).entries.find((one) => one.ref === "other-key");
    await f.settings.put({
      ref: "other-key",
      label: "other-key",
      value: "invented-other-key-replaced",
      expectedVersion: other?.version ?? 1,
      expectedRevision: other?.revision ?? null,
      environment: "",
    });
    expect(await f.state(b.request)).toBe("waiting");
    await f.click(SECRETS_WORDS.once, card, boxes([a.request, b.request, c.request]));
    await f.ended(a.request);
    await f.ended(c.request);
    expect(await f.state(b.request)).toBe("invalidated");
    expect(f.reasons).toEqual(["Allow the 2 exact Secrets uses shown in Infinitary once."]);
    expect(await w.ran()).toEqual(["--a", "--c"]);
  });

  it("an unticked row ends refused, and its crewmate hears it", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/sh", w.script, "--b"]);
    const c = await ask(f, w, "task-c", "c", ["/bin/sh", w.script, "--c"]);
    const requests = [a, b, c].map((one) => one.request);
    await f.click(SECRETS_WORDS.once, f.up()[0], boxes(requests, [b.request]));
    for (const one of requests) await f.ended(one);
    expect(f.confirms()).toBe(1);
    expect(await f.state(b.request)).toBe("denied");
    expect(f.heard).toContainEqual({ task: "task-b", state: "denied" });
    expect(await w.ran()).toEqual(["--a", "--c"]);
    expect(f.up()).toEqual([]);
  });

  it("a use that joins after the card was drawn gets nothing from its older offer", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/sh", w.script, "--b"]);
    const shown = f.up()[0];
    const late = await ask(f, w, "task-c", "c", ["/bin/sh", w.script, "--c"]);
    // The older drawing's passes were replaced: its click spends nothing.
    await f.click(SECRETS_WORDS.once, shown, boxes([a.request, b.request]));
    expect(f.confirms()).toBe(0);
    expect(await f.state(late.request)).toBe("waiting");
    const current = f.up()[0];
    expect(current?.body).toContain("Joined while this card waited");
    await f.click(SECRETS_WORDS.once, current, boxes([a.request, b.request, late.request]));
    for (const one of [a, b, late]) await f.ended(one.request);
    expect(f.confirms()).toBe(1);
    expect(await w.ran()).toEqual(["--a", "--b", "--c"]);
  });

  it("Allow for each task gives each row its own task's allowance under one confirmation", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/bash", w.script, "--b"]);
    const card = f.up()[0];
    expect(card?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
      SECRETS_WORDS.always,
      SECRETS_WORDS.eachTask,
    ]);
    await f.click(SECRETS_WORDS.eachTask, card, boxes([a.request, b.request]));
    for (const one of [a, b]) await f.ended(one.request);
    expect(f.confirms()).toBe(1);
    // Each task's later run of its own program needs no card; another task's still asks.
    const againA = await ask(f, w, "task-a", "a2", ["/bin/sh", w.script, "--a2"]);
    const againB = await ask(f, w, "task-b", "b2", ["/bin/bash", w.script, "--b2"]);
    expect([againA.state, againB.state]).toEqual(["executing", "executing"]);
    const crossed = await ask(f, w, "task-a", "a3", ["/bin/bash", w.script, "--a3"]);
    expect(crossed.state).toBe("waiting");
    expect(f.confirms()).toBe(1);
  });

  it("a card leaves out Allow for each task when one row lacks it, here a secret set to ask every time", async () => {
    const f = fixture();
    await f.put("release-key");
    await f.put("other-key");
    const owner = await f.settings.ready();
    if (!owner) throw new Error("Secrets did not open.");
    const proposal = owner.protected.proposeAuthority({
      rules: [{ id: "ask-other", effect: "ask", secret: "other-key" }],
      devices: owner.protected.authority()?.devices ?? [],
    });
    if (!proposal) throw new Error("No proposal.");
    const proof = await owner.protected.confirmAuthority(
      proposal.digest,
      Date.now() + SECRET_REQUEST_LIFETIME_MS,
      "Save the Ask rule",
    );
    expect(await owner.protected.saveAuthority(proposal.authority, proof)).toBe("stored");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/bash", w.script, "--b"], "other-key");
    const card = f.up()[0];
    expect(f.up()).toHaveLength(1);
    expect(card?.actions.map((action) => action.label)).toEqual([
      SECRETS_WORDS.once,
      SECRETS_WORDS.deny,
      SECRETS_WORDS.always,
    ]);
    await f.click(SECRETS_WORDS.once, card, boxes([a.request, b.request]));
    for (const one of [a, b]) await f.ended(one.request);
    expect(await w.ran()).toEqual(["--a", "--b"]);
  });

  it("Always allow saves each ticked row's own decision under one confirmation", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/bash", w.script, "--b"]);
    await f.click(SECRETS_WORDS.always, f.up()[0], boxes([a.request, b.request]));
    for (const one of [a, b]) await f.ended(one.request);
    expect(f.confirms()).toBe(1);
    const view = await f.settings.view();
    expect(view.rules.filter((rule) => rule.effect === "allow")).toHaveLength(2);
    // The same runs from another task need no card now.
    const sameA = await ask(f, w, "task-z", "z1", ["/bin/sh", w.script, "--a"]);
    expect(sameA.state).toBe("executing");
  });

  it("Not now refuses every listed row without asking the system", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/sh", w.script, "--b"]);
    await f.click(SECRETS_WORDS.deny, f.up()[0]);
    expect([await f.state(a.request), await f.state(b.request)]).toEqual(["denied", "denied"]);
    expect(f.confirms()).toBe(0);
    expect(f.up()).toEqual([]);
  });

  it("a cancelled row leaves the card, which is drawn again with the others", async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    const a = await ask(f, w, "task-a", "a", ["/bin/sh", w.script, "--a"]);
    const b = await ask(f, w, "task-b", "b", ["/bin/sh", w.script, "--b"]);
    const c = await ask(f, w, "task-c", "c", ["/bin/sh", w.script, "--c"]);
    await f.settings.action({ kind: "cancel-use", request: b.request });
    await vi.waitFor(() => expect(f.up()[0]?.title).toBe("Give secrets to 2 programs?"));
    expect(f.up()[0]?.body).not.toContain("--b");
    // Review request on any row brings that shared card forward.
    const view = await f.settings.action({ kind: "review-use", request: c.request });
    expect(view.offeredCard).toBe(`card-secrets-use-${a.request}`);
  });

  it(`a card lists at most ${SECRET_CARD_ROWS} rows; the next use starts a card that later uses join`, async () => {
    const f = fixture();
    await f.put("release-key");
    const w = await work();
    for (let i = 1; i <= SECRET_CARD_ROWS + 2; i++)
      await ask(f, w, `task-${i}`, `u${i}`, ["/bin/sh", w.script, `--n${i}`]);
    expect(f.up().map((card) => card.title)).toEqual([
      `Give secrets to ${SECRET_CARD_ROWS} programs?`,
      "Give secrets to 2 programs?",
    ]);
  });
});

// Formal verification, bounded check (INF-10968's plan, part 1): one press on
// a shared card allows exactly the ticked uses its offer listed. Every case
// up to the bound runs on the real controller: each card size from 2 to
// SHARED_BOUND rows, each subset of ticked rows, and with or without a use
// that joined after the press's drawing.
const SHARED_BOUND = 5;

describe("one confirmation allows exactly the ticked uses its offer listed", () => {
  const cases: { rows: number; ticked: number[]; late: boolean }[] = [];
  for (let rows = 2; rows <= SHARED_BOUND; rows++)
    for (let mask = 0; mask < 2 ** rows; mask++)
      for (const late of [false, true])
        cases.push({
          rows,
          ticked: [...Array(rows).keys()].filter((i) => mask & (2 ** i)),
          late,
        });

  it(`holds for every card of 2 to ${SHARED_BOUND} rows, every ticked subset, with and without a later use (${cases.length} cases)`, async () => {
    for (const { rows, ticked, late } of cases) {
      const f = fixture();
      await f.put("release-key");
      const w = await work();
      const listed = [];
      for (let i = 0; i < rows; i++)
        listed.push(
          (await ask(f, w, `task-${i}`, `u${i}`, ["/bin/sh", w.script, `--n${i}`])).request,
        );
      const drawn = f.up()[0];
      const answers = boxes(
        listed,
        listed.filter((_, i) => !ticked.includes(i)),
      );
      const joined = late
        ? (await ask(f, w, "task-late", "late", ["/bin/sh", w.script, "--late"])).request
        : undefined;
      await f.click(SECRETS_WORDS.once, drawn, answers);
      const label = `${rows} rows, ticked [${ticked}], ${late ? "a use joined later" : "no later use"}`;
      if (late || ticked.length === 0) {
        // The older drawing's offer, or a press with no row ticked, allows nothing.
        expect(f.confirms(), label).toBe(0);
        for (const request of [...listed, ...(joined ? [joined] : [])])
          expect(await f.state(request), label).toBe("waiting");
        expect(await w.ran(), label).toEqual([]);
        continue;
      }
      for (const request of listed) await f.ended(request);
      expect(f.confirms(), label).toBe(1);
      expect(await w.ran(), label).toEqual(ticked.map((i) => `--n${i}`).sort());
      for (const [i, request] of listed.entries())
        expect(await f.state(request), label).toBe(ticked.includes(i) ? "completed" : "denied");
    }
  }, 600_000);
});
