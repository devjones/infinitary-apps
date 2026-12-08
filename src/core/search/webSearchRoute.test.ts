import type { BackendId } from "@shared/providers";
import {
  WEB_SEARCH_ROWS,
  type WebSearchChoice,
  type WebSearchPlanRow,
  type WebSearchRow,
} from "@shared/webSearch";
import { describe, expect, it } from "vitest";
import { crewWebSearch } from "../orchestrator/crewWebSearch";
import { LOCAL_MACHINE_ID, type SessionBinding } from "../session/session";
import { type RowSearchOutcome, type WebSearchCaller, WebSearchService } from "./webSearchService";

/**
 * The rule INF-10079's approved plan, part 3, sets for the Web search list:
 * a web search never sends its query to a row whose switch is off when that
 * row is asked. A bounded check: every case below runs on the real routing
 * code, and the expected answer is the rule itself, read off the switches at
 * the moment each row is asked.
 */

/** A row's switch as saved: on, off, or never switched (which starts on). */
const SWITCHES = [true, false, undefined] as const;

function everyChoice(): WebSearchChoice[] {
  const choices: WebSearchChoice[] = [];
  for (const codex of SWITCHES)
    for (const claude of SWITCHES)
      for (const exa of SWITCHES) {
        const choice: WebSearchChoice = {};
        if (codex !== undefined) choice.codex = codex;
        if (claude !== undefined) choice.claude = claude;
        if (exa !== undefined) choice.exa = exa;
        choices.push(choice);
      }
  return choices;
}

/** The crewmates that may search: a Codex one, a Claude one, one on another Pi provider, and Antigravity. */
const CREWMATES: { provider: string; backend: BackendId; own?: WebSearchPlanRow }[] = [
  { provider: "openai-codex", backend: "pi", own: "codex" },
  { provider: "anthropic-claude", backend: "claude", own: "claude" },
  { provider: "xai", backend: "pi" },
  { provider: "google-antigravity", backend: "antigravity" },
];

/** Which plan rows have an account connected on the home. */
const CONNECTED: Record<WebSearchPlanRow, boolean>[] = [
  { codex: false, claude: false },
  { codex: true, claude: false },
  { codex: false, claude: true },
  { codex: true, claude: true },
];

type Answer = "pages" | "none" | "failure" | "limited";
const ANSWERS: Answer[] = ["pages", "none", "failure", "limited"];

function outcomeOf(answer: Answer): RowSearchOutcome {
  if (answer === "pages")
    return {
      searched: true,
      sources: [{ title: "BrowserWindow", url: "https://www.electronjs.org/docs", excerpt: "" }],
    };
  if (answer === "none") return { searched: true, sources: [] };
  if (answer === "failure") return { searched: false, sources: [], failure: "the service is down" };
  return { searched: false, sources: [], limited: true };
}

/** A switch the person turns off while the search runs: after the n-th row is asked, `row` goes off. */
type Turn = { after: number; row: WebSearchRow } | undefined;
const TURNS: Turn[] = [
  undefined,
  ...[1, 2].flatMap((after) => WEB_SEARCH_ROWS.map((row) => ({ after, row }))),
];

describe("no web search reaches a row that is off", () => {
  it("in every choice, crewmate, connection, row answer and mid-search switch", async () => {
    let cases = 0;
    for (const saved of everyChoice())
      for (const crewmate of CREWMATES)
        for (const connected of CONNECTED)
          for (const codex of ANSWERS)
            for (const claude of ANSWERS)
              for (const exa of ANSWERS)
                for (const turn of TURNS) {
                  const choice: WebSearchChoice = { ...saved };
                  const asked: { row: WebSearchRow; on: boolean }[] = [];
                  const answers: Record<WebSearchRow, Answer> = { codex, claude, exa };
                  const row =
                    (id: WebSearchRow) =>
                    async (_caller: WebSearchCaller): Promise<RowSearchOutcome> => {
                      asked.push({ row: id, on: choice[id] !== false });
                      if (turn && asked.length === turn.after) choice[turn.row] = false;
                      return outcomeOf(answers[id]);
                    };
                  const service = new WebSearchService({
                    choice: () => choice,
                    connected: (plan) => connected[plan],
                    rows: { codex: row("codex"), claude: row("claude"), exa: row("exa") },
                    recordUsage: () => {},
                  });
                  await service.search(
                    { taskId: "task-1", ...(crewmate.own ? { own: crewmate.own } : {}) },
                    "electron showInactive",
                  );
                  for (const call of asked)
                    expect(call, JSON.stringify(saved)).toEqual({ ...call, on: true });
                  // Each row is asked at most once per search.
                  expect(new Set(asked.map((call) => call.row)).size).toBe(asked.length);
                  cases += 1;
                }
    // 27 choices, 4 crewmates, 4 connections, 64 answer sets, 7 switch moments.
    expect(cases).toBe(27 * 4 * 4 * 64 * 7);
  });

  it("serves a crewmate its own provider's search only while that row is on", () => {
    for (const choice of everyChoice())
      for (const crewmate of CREWMATES)
        for (const connected of CONNECTED)
          for (const here of [true, false]) {
            const service = new WebSearchService({
              choice: () => choice,
              connected: (plan) => connected[plan],
              rows: {
                codex: async () => outcomeOf("pages"),
                claude: async () => outcomeOf("pages"),
                exa: async () => outcomeOf("pages"),
              },
              recordUsage: () => {},
            });
            const binding = (
              crewmate.backend === "pi"
                ? { backend: "pi", accountId: "acct-1", runtime: {} }
                : { backend: crewmate.backend, accountId: "acct-1" }
            ) as SessionBinding;
            const served = crewWebSearch(
              {
                webSearch: service,
                machines: { listsChange: () => true } as never,
              },
              "task-1",
              {
                taskId: "task-1",
                machineId: here ? LOCAL_MACHINE_ID : "device-2",
                cwd: "/work",
                model: { provider: crewmate.provider, id: "a-model" },
              } as never,
              binding,
            );
            const keepsOwn = served.providerSearch !== false;
            if (crewmate.own && keepsOwn)
              expect(choice[crewmate.own], JSON.stringify({ choice, crewmate })).not.toBe(false);
            // A Codex crewmate's own search always goes through the routed tool, which reads the list at each call.
            if (crewmate.own === "codex") expect(served.providerSearch).toBe(false);
            // The gate a Claude session here asks before each WebSearch says off once the row is off.
            if (typeof served.providerSearch === "function" && crewmate.own)
              expect(served.providerSearch()).toBe(choice[crewmate.own] !== false);
          }
  });
});
