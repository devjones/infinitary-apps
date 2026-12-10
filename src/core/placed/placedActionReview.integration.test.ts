import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GateRecord } from "@shared/actionGate";
import { DECISION_APPROVAL_VERSION } from "@shared/decisionUses";
import type { DecisionsSettings } from "@shared/decisions";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { StubApi } from "../../../tests/helpers/anthropicDialect";
import { PI_CONTRACT_MODEL, piContractWorld } from "../../../tests/helpers/piContractWorld";
import { piStubRuntime } from "../../../tests/helpers/piStubRuntime";
import {
  placedContractCleanup,
  placedContractWorld,
} from "../../../tests/helpers/placedContractWorld";
import {
  CREWMATE_TASK,
  crewmateOn,
  startContractApi,
} from "../../../tests/helpers/sessionContract";
import { type DecisionModel, DecisionModels } from "../decisions/decisionModel";
import { ActionGate } from "../policy/actionGateService";
import { blockedText } from "../policy/actionOrder";
import type { ModelSession } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";

/**
 * The captain's words: "these model calls all go to the decision model,
 * whatever that is in the user's settings". A Pi crewmate held on a computer
 * that runs work, under Automatic review: its shell command crosses to the
 * home over the real connection, the home's action gate asks the review on
 * the decision model picked in Settings, and that model's verdict decides
 * the command on the computer that runs it.
 */

let api: StubApi;
const opened: ModelSession[] = [];

beforeAll(async () => {
  api = await startContractApi();
});

afterAll(async () => {
  await api.close();
});

afterEach(async () => {
  for (const session of opened.splice(0)) {
    session.dispose();
    await session.closed();
  }
  await placedContractCleanup();
});

const TASK = {
  id: CREWMATE_TASK,
  title: "Count the rivets",
  goal: "Count the rivets on the hull and report the number",
} as unknown as TaskRecord;

/** Jev picked as the decision model and approved on the screen that lists this use. */
const PICKED: DecisionsSettings = {
  version: 1,
  answerer: { kind: "native", id: "jev" },
  egress: { jev: { enabled: true, consentedVersion: DECISION_APPROVAL_VERSION } },
};

async function reviewedOnWorkComputer(verdict: string) {
  const world = await placedContractWorld(
    await piContractWorld(api, await piStubRuntime(api.url, PI_CONTRACT_MODEL)),
  );
  const marker = join(world.homeDir, "reviewed-ran.txt");
  const picked: string[] = [];
  const own: string[] = [];
  const jev: DecisionModel = {
    id: "jev",
    native: true,
    decide: async (_caller, state, questions) => {
      picked.push(String(state.facts?.action_input ?? ""));
      return {
        answers: Object.fromEntries(
          Object.keys(questions).map((key) => [
            key,
            { value: verdict, outcome: "answered" as const, source: "jev/v1", version: "ar1-x" },
          ]),
        ),
        usage: [],
      };
    },
  };
  const ownModels: DecisionModel = {
    id: "adapted",
    native: false,
    decide: async (_caller, state) => {
      own.push(String(state.facts?.action_input ?? ""));
      return { answers: {}, usage: [] };
    },
  };
  let uses = {};
  const decisions = new DecisionModels({
    settings: {
      getDecisions: () => PICKED,
      setDecisions: () => {},
      getDecisionUses: () => uses,
      setDecisionUses: (next) => {
        uses = next;
      },
    },
    adapted: ownModels,
    createNative: () => jev,
    keys: { has: () => true, read: () => "ts-stand-in-key", set: () => {}, remove: () => {} },
  });
  const records: GateRecord[] = [];
  const gate = new ActionGate({
    task: (id) => (id === TASK.id ? TASK : undefined),
    approval: () => ({ mode: "auto" }),
    grant: () => undefined,
    spendGrant: () => false,
    transcript: () => [],
    trusted: async () => [],
    models: decisions,
    record: (_task, record) => records.push(record),
  });
  const machine = world.machine ?? "";
  world.answer({ tool: "bash", args: { command: `touch '${marker}'` }, answer: "left" });
  const session = await world.factory.open({
    ...crewmateOn(world),
    approval: () => ({ mode: "auto" }),
    actionGate: (action, signal) => gate.decide(TASK.id, machine, action, signal),
  });
  opened.push(session);
  await session.prompt("Count the rivets.");
  return { world, marker, picked, own, records, machine };
}

describe("a crewmate on a computer that runs work, under Automatic review", () => {
  it("is reviewed by the picked decision model, whose block stops the command there", async () => {
    const run = await reviewedOnWorkComputer("block-data");
    expect(run.machine).not.toBe("");
    expect(existsSync(run.marker)).toBe(false);
    expect(run.picked).toHaveLength(1);
    expect(run.picked[0]).toContain("reviewed-ran.txt");
    expect(run.own).toEqual([]);
    expect(run.records).toEqual([
      expect.objectContaining({
        runtime: "pi",
        tool: "bash",
        run: false,
        step: "reviewer",
        review: "block-data",
        source: "jev/v1",
      }),
    ]);
    const [record] = run.records;
    if (!record) throw new Error("No verdict recorded.");
    expect(run.world.served()[1]?.said).toContain(blockedText(record, record.key));
  });

  it("is reviewed by the picked decision model, whose allow runs the command there", async () => {
    const run = await reviewedOnWorkComputer("allow");
    expect(existsSync(run.marker)).toBe(true);
    expect(run.picked).toHaveLength(1);
    expect(run.own).toEqual([]);
    expect(run.records).toEqual([
      expect.objectContaining({ run: true, step: "reviewer", review: "allow", source: "jev/v1" }),
    ]);
  });
});
