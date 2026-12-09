import { describe, expect, it } from "vitest";
import { parseOption } from "../decisions/decisionModel";
import {
  askComputerChoice,
  COMPUTER_QUESTION_VERSION,
  type ComputerChoiceComputer,
  type ComputerChoiceInput,
  type ComputerChoiceModels,
  computerAskKey,
  computerChoiceQuestions,
  computerChoiceState,
  ONE_QUESTION,
  ONE_QUESTION_VERSION,
  oneComputerQuestion,
  readComputerPick,
  readOneQuestionPick,
} from "./computerChoice";

/**
 * INF-1729's computer question: the answers it offers for the computers that
 * can run a task, and what an answer starts or waits on. The captain's two
 * computers, as the Nov 14 audit read them: this MacBook and a Mac mini
 * that runs work.
 */
const macBook: ComputerChoiceComputer = {
  computerId: null,
  name: "Kun's MacBook Pro",
  here: true,
  status: "room",
  roomFor: 3,
  model: "anthropic-claude/claude-opus-5-5",
  continued: false,
};
const macMini: ComputerChoiceComputer = {
  computerId: "875ece86-3e09-4c54-a108-15fafad9b31b",
  name: "Kun’s Mac mini",
  here: false,
  status: "busy",
  model: "anthropic-claude/claude-opus-5-5",
  continued: true,
};

describe("the computer question", () => {
  it("asks where the task belongs among every computer, and what to do only when one cannot start it now", () => {
    const questions = computerChoiceQuestions([macBook, macMini]);
    expect(Object.keys(questions.computer?.criteria ?? {})).toEqual([
      "onmacbook",
      "onmini",
      "usual",
      "unsure",
    ]);
    expect(Object.keys(questions.ifNotNow?.criteria ?? {})).toEqual([
      "anyway",
      "wait",
      "other",
      "usual",
      "unsure",
    ]);
    // A person's own model answers in one word, read as letters: each option survives that read.
    for (const question of Object.values(questions)) {
      const ids = Object.keys(question.criteria);
      expect(question.abstain).toBe("unsure");
      expect(ids.map((id) => parseOption(`${id}.`, ids))).toEqual(ids);
    }
    expect(Object.keys(computerChoiceQuestions([macBook, { ...macMini, status: "room" }]))).toEqual(
      ["computer"],
    );
  });

  it("starts or waits on the computer the task belongs on, as its room and the second answer say", () => {
    const answer = (value: string, outcome: "answered" | "abstained" | "failed" = "answered") => ({
      value,
      outcome,
      version: "cc13-x",
      source: "jev/jev-1.13.0",
    });
    const away = { ...macMini, status: "away" as const };
    const pick = (computers: ComputerChoiceComputer[], where: string, notNow?: string) =>
      readComputerPick(computers, {
        computer: answer(where),
        ...(notNow ? { ifNotNow: answer(notNow) } : {}),
      });
    // Room: the first answer alone starts it.
    expect(pick([macBook, macMini], "onmacbook")).toEqual({
      computerId: null,
      mode: "start",
      source: "jev/jev-1.13.0",
    });
    // Busy: start anyway, wait, or leave another computer to the usual rules.
    expect(pick([macBook, macMini], "onmini", "anyway")).toMatchObject({
      computerId: macMini.computerId,
      mode: "start",
    });
    expect(pick([macBook, macMini], "onmini", "wait")?.mode).toBe("wait");
    expect(pick([macBook, macMini], "onmini", "other")).toBeUndefined();
    expect(pick([macBook, macMini], "onmini")).toBeUndefined();
    // Out of reach: anyway waits, since nothing can start there.
    expect(pick([macBook, away], "onmini", "anyway")).toMatchObject({
      computerId: macMini.computerId,
      mode: "wait",
    });
    expect(pick([macBook, macMini], "usual", "anyway")).toBeUndefined();
    expect(
      readComputerPick([macBook, macMini], { computer: answer("unsure", "abstained") }),
    ).toBeUndefined();
    expect(
      readComputerPick([macBook, macMini], { computer: answer("onmini", "failed") }),
    ).toBeUndefined();
    expect(pick([macBook, macMini], "onelsewhere")).toBeUndefined();
  });

  it("sends each direction whole, leaving out and counting one that does not fit", () => {
    const long = "Run it on the Mac mini. ".repeat(1_200);
    const { facts } = computerChoiceState({
      task: { title: "Fix the footer", goal: "Fix it.", delivers: "change", project: "ledger" },
      directions: ["Code changes run on the Mac mini.", long],
      computers: [macBook, macMini],
    }, COMPUTER_QUESTION_VERSION);
    expect(facts.standing_directions).toBe("- Code changes run on the Mac mini.");
    expect(facts.directions_left_out).toBe(1);
  });
});

/**
 * INF-10678's one question (cc14): it names the computer and whether to start
 * or wait, and reads the task's priority and each computer's running work.
 * A third computer here is kept for urgent work, as INF-10679 plans.
 */
describe("the one computer question", () => {
  const reserved: ComputerChoiceComputer = {
    computerId: "mini-0",
    name: "kuns-mac-m6-16gb-0",
    here: false,
    status: "away",
    continued: false,
  };
  const answer = (value: string, outcome: "answered" | "abstained" | "failed" = "answered") => ({
    value,
    outcome,
    version: "cc14-x",
    source: "jev/jev-1.13.0",
  });

  it("offers start on each computer with room or busy, wait on each busy or out of reach, and no usual", () => {
    const question = oneComputerQuestion([macBook, macMini, reserved]).computer;
    const ids = Object.keys(question?.criteria ?? {});
    expect(ids).toEqual(["startmacbook", "startmini", "waitmini", "waitkuns", "unsure"]);
    expect(question?.abstain).toBe("unsure");
    // A person's own model answers in one word, read as letters: each option survives that read.
    expect(ids.map((id) => parseOption(`${id}.`, ids))).toEqual(ids);
  });

  it("starts or waits on the computer its answer names; unsure, a failure or an unknown option picks nothing", () => {
    const computers = [macBook, macMini, reserved];
    const read = (value: string, outcome?: "answered" | "abstained" | "failed") =>
      readOneQuestionPick(computers, { computer: answer(value, outcome) });
    expect(read("startmacbook")).toEqual({
      computerId: null,
      mode: "start",
      source: "jev/jev-1.13.0",
    });
    expect(read("startmini")).toMatchObject({ computerId: macMini.computerId, mode: "start" });
    expect(read("waitmini")).toMatchObject({ computerId: macMini.computerId, mode: "wait" });
    expect(read("waitkuns")).toMatchObject({ computerId: "mini-0", mode: "wait" });
    // Out of reach, it cannot start there.
    expect(read("startkuns")).toBeUndefined();
    expect(read("unsure", "abstained")).toBeUndefined();
    expect(read("startmini", "failed")).toBeUndefined();
    expect(read("onmini")).toBeUndefined();
  });

  it("tells the one question the task's priority, the better model and each computer's running work, never those tasks' titles; the two questions keep their scored facts", () => {
    const input: ComputerChoiceInput = {
      task: {
        title: "Repair held merge batch #885",
        goal: "Repair it.",
        delivers: "change",
        project: "ledger",
        priority: 0,
      },
      directions: [],
      computers: [
        { ...macBook, running: [], bestModel: false },
        {
          ...macMini,
          bestModel: true,
          running: [
            { priority: 2, kind: "implement" },
            { priority: 3, kind: "chore" },
          ],
        },
      ],
    };
    const { facts } = computerChoiceState(input, ONE_QUESTION_VERSION);
    expect(facts.task_priority).toBe("urgent (P0)");
    expect(facts.computer_1).toContain("running now: nothing");
    expect(facts.computer_1).toContain("another computer serves a better model for this task");
    expect(facts.computer_2).toContain("running now: normal (P2) implement, low (P3) chore");
    expect(facts.computer_2).toContain("serves the best model for this task among these computers");
    const earlier = computerChoiceState(input, COMPUTER_QUESTION_VERSION).facts;
    expect(earlier.task_priority).toBeUndefined();
    expect(earlier.computer_1).toBe(
      "Kun's MacBook Pro (this computer, the one Infinitary's window runs on); has room for about 3 more tasks like this; best model here anthropic-claude/claude-opus-5-5",
    );
  });

  it("asks chat models and native models the question the scored gate gave each", async () => {
    const asked: string[][] = [];
    const models = (native: boolean): ComputerChoiceModels => ({
      allowsUse: () => true,
      active: () => ({ native }),
      decide: async (_caller, _state, questions) => {
        asked.push(Object.values(questions).map((question) => question.version));
        return {};
      },
    });
    const input = {
      task: {
        title: "Fix the footer",
        goal: "Fix it.",
        delivers: "change" as const,
        project: "ledger",
      },
      directions: [],
      computers: [macBook, macMini],
    };
    await askComputerChoice(models(false), "t1", input, new AbortController().signal);
    await askComputerChoice(models(true), "t2", input, new AbortController().signal);
    const shape = (one: boolean) => (one ? ["cc14"] : ["cc13", "cc13"]);
    expect(asked).toEqual([shape(ONE_QUESTION.chat), shape(ONE_QUESTION.native)]);
  });

  it("keys a kept answer by the task's priority and the directions that apply", () => {
    const key = computerAskKey(2, ["Code changes run on the Mac mini."]);
    expect(computerAskKey(2, ["Code changes run on the Mac mini."])).toBe(key);
    expect(computerAskKey(0, ["Code changes run on the Mac mini."])).not.toBe(key);
    expect(
      computerAskKey(2, ["Code changes run on the Mac mini.", "Keep mini-0 for urgent work."]),
    ).not.toBe(key);
  });
});
