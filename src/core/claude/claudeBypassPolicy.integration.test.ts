import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import type { CrewApproval } from "@shared/approvalMode";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  answerMessage,
  answerText,
  beginAnthropicStream,
  finishAnthropicStream,
  type StubApi,
  type StubRequest,
  startStubApi,
  writeAnthropicToolUse,
} from "../../../tests/helpers/anthropicDialect";
import {
  afterLastToolCall,
  answersTool,
  answerTool,
  type ClaudeSeatBox,
  claudeSeatBox,
  seatBoxesFlushed,
} from "../../../tests/helpers/claudeSeatHarness";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { firstmateTools } from "../../../tests/helpers/firstmateTools";
import { appPathsFor } from "../paths";
import { buildFirstmateSystemPrompt } from "../pi/piResources";
import type { SessionEvent } from "../session/session";
import type { BoundTool } from "../session/tools";
import { CLAUDE_BYPASS_WITHHELD_TEXT } from "./claudeAccess";
import { CLAUDE_AUTO_ASK_REFUSED_TEXT, CREW_ACTIONS_ASK_FIRST_TEXT } from "./claudePermissionMode";
import { resetStoreLeasesForTest } from "./claudeStoreLease";

/**
 * A Claude Code policy that limits the client's permission modes, on the
 * REAL client (INF-7967, started by the captain from INF-7962's answer: "Add
 * a hermetic seat test with the wrapper client"; the modes chosen under it
 * are the approved plan part claude-policy-unblock of INF-10461: "Ask for
 * bypassPermissions when allowed, else permissionMode auto, else today's stop
 * and note", and "the client's own deny, ask, sandbox and allowedMcpServers
 * keep holding in each mode and crew commands still work"). The SDK's own
 * client runs boxed on the seat's harness against a local stub API, handed
 * the policy with its own `--managed-settings` flag, the way an
 * administrator's managed settings reach it, while the app's settings reader
 * reads the same policy as the organization's (`claudeSeatBox`). Under a
 * policy that turns bypass off the client starts in another mode, says so
 * only in its init message, and in ask-first mode refuses every tool without
 * an allow rule with "Claude requested permissions to use ..., but you
 * haven't granted it yet." (measured in INF-7962 on the SDK's client and the
 * installed one). Its auto mode asks its own reviewer, a non-streamed
 * request whose system prompt opens "You are a security monitor", for a
 * verdict it reads before `</block>` (measured on the SDK's 2.1.234 client).
 */

// Each case starts the client once; the seat's own file measured its slowest
// case at 2.2 s on an eight-worker Mac (docs/test-cohorts.md).
vi.setConfig({ testTimeout: 15_000 });

const ACCOUNT = "acct_claude";
const MODEL = "claude-opus-5-5";
const CREW_INSTRUCTION = "You are a crewmate checking the policy's hold on a crewmate.";
const REVIEWER = "You are a security monitor";
const BYPASS_OFF = { permissions: { disableBypassPermissionsMode: "disable" } } satisfies Settings;
/** Both ways the client reads auto mode turned off: under `permissions`, and at the top level. */
const BOTH_OFF: Record<string, Settings> = {
  "under permissions": {
    permissions: { disableBypassPermissionsMode: "disable", disableAutoMode: "disable" },
  } as Settings,
  "at the top level": { ...BYPASS_OFF, disableAutoMode: "disable" },
};
const REFUSED = "haven't granted it yet";
const ALLOWS = "<block>no";
const BLOCKS =
  "<block>yes</block><category>Data Exfiltration</category><reason>[Data Exfiltration] sends the working copy out</reason>";

let tools: BoundTool[];
let api: StubApi;

beforeAll(async () => {
  tools = await firstmateTools();
  const prompt = buildFirstmateSystemPrompt("claude");
  api = await startStubApi((body) =>
    (body.system ?? []).some(
      (block) =>
        block.text?.includes(prompt) ||
        block.text?.includes(CREW_INSTRUCTION) ||
        block.text?.startsWith(REVIEWER),
    ),
  );
  return () => api.close();
});

afterEach(async () => {
  await seatBoxesFlushed();
  resetStoreLeasesForTest();
});

function asksReviewer(request: StubRequest): boolean {
  return (request.body.system ?? []).some((block) => block.text?.startsWith(REVIEWER));
}

/** The client's auto-mode reviewer's verdict, as the model would give it. */
function answerReviewer(request: StubRequest, res: ServerResponse, verdict: string): void {
  answerMessage(request, res, verdict, { reason: "stop_sequence", sequence: "</block>" });
}

/** The first mate calls `crew_status` once; what the client sent back as its result. */
async function seatCallsCrewStatus(b: ClaudeSeatBox, verdict = ALLOWS): Promise<string> {
  api.answer((request, res) =>
    asksReviewer(request)
      ? answerReviewer(request, res, verdict)
      : answersTool(request)
        ? answerText(request, res, "Done.")
        : answerTool(request, res, "crew_status", {}),
  );
  const session = await b.factory({
    cwd: b.cwd,
    sessionsDir: join(b.home, "firstmate", "sessions"),
    binding: { backend: "claude", accountId: ACCOUNT },
    model: { provider: "anthropic-claude", id: MODEL },
    tools,
  });
  const first = api.requests.filter((request) => !asksReviewer(request)).length;
  await session.prompt("How is the crew?");
  const followUp = api.requests.filter((request) => !asksReviewer(request))[first + 1];
  expect(followUp).toBeDefined();
  return afterLastToolCall(followUp as NonNullable<typeof followUp>);
}

type CrewRun = {
  /** What the client sent back for the command; empty when the turn stopped before it. */
  result: string;
  failed: SessionEvent[];
  ran: boolean;
  reviewed: number;
  /** What the client sent its reviewer, each request's body as JSON. */
  reviews: string[];
};

/**
 * A crewmate's turn whose one command is `command` with `MARKER` standing
 * for a file in its working copy (or `OUTSIDE` for one beside it); whether
 * the command ran, what the client answered, and how often its reviewer
 * was asked.
 */
async function crewRuns(
  b: ClaudeSeatBox,
  command: string,
  verdict = ALLOWS,
  marker = join(b.cwd, "ran.txt"),
  approval?: CrewApproval,
): Promise<CrewRun> {
  let result = "";
  let reviewed = 0;
  const reviews: string[] = [];
  api.answer((request, res) => {
    if (asksReviewer(request)) {
      reviewed += 1;
      reviews.push(JSON.stringify(request.body));
      return answerReviewer(request, res, verdict);
    }
    if (answersTool(request)) {
      result = afterLastToolCall(request);
      return answerText(request, res, "Done.");
    }
    beginAnthropicStream(res, 42, request.n);
    writeAnthropicToolUse(res, 0, {
      id: `toolu_${request.n}`,
      name: "Bash",
      args: { command: command.replace("MARKER", `'${marker}'`) },
    });
    finishAnthropicStream(res, "tool_use", 7);
  });
  const session = await b.sessions.open({
    ...codingSpec({
      binding: { backend: "claude", accountId: ACCOUNT },
      cwd: b.cwd,
      model: { provider: "anthropic-claude", id: MODEL },
      instructions: CREW_INSTRUCTION,
      recordDir: appPathsFor(b.home).firstmateClaudeDir,
    }),
    ...(approval ? { approval: () => approval } : {}),
  });
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.prompt("Write the marker file.").catch(() => undefined);
  return {
    result,
    failed: events.filter((event) => event.type === "turn_failed"),
    ran: existsSync(marker),
    reviewed,
    reviews,
  };
}

describe("a Claude Code policy that turns permission bypass off and leaves auto mode on", () => {
  it("leaves the first mate in ask-first mode with its own tools running, and reports nothing", async () => {
    const b = claudeSeatBox(api, undefined, BYPASS_OFF);
    const result = await seatCallsCrewStatus(b);
    expect(result).toContain("No crew right now.");
    expect(result).not.toContain(REFUSED);
    expect(b.logs).toContain(
      "the client runs in permission mode default; it was asked for default",
    );
    expect(b.withheld).toEqual([]);
  });

  it("keeps the policy's deny rule on the first mate's own tool in ask-first mode", async () => {
    const b = claudeSeatBox(api, undefined, {
      permissions: { ...BYPASS_OFF.permissions, deny: ["mcp__infinitary__crew_status"] },
    });
    const result = await seatCallsCrewStatus(b);
    expect(result).not.toContain("No crew right now.");
    expect(result).toContain("has been denied");
  });

  it("runs a crewmate in auto mode, where a command the client's reviewer allows runs", async () => {
    const b = claudeSeatBox(api, undefined, BYPASS_OFF);
    const run = await crewRuns(b, "curl -s https://example.invalid/x; touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: true });
    expect(run.reviewed).toBeGreaterThan(0);
    expect(b.logs).toContain("the client runs in permission mode auto; it was asked for auto");
    expect(b.withheld).toEqual([]);
  });

  it("keeps the client's reviewer's block: the command does not run and the turn goes on", async () => {
    const b = claudeSeatBox(api, undefined, BYPASS_OFF);
    const run = await crewRuns(b, "curl -s https://example.invalid/x; touch MARKER", BLOCKS);
    expect(run).toMatchObject({ failed: [], ran: false });
    expect(run.result).toContain("[Data Exfiltration] sends the working copy out");
  });

  it("answers the policy's ask rule with the refusal that tells the crewmate to ask the captain", async () => {
    const b = claudeSeatBox(api, undefined, {
      permissions: { ...BYPASS_OFF.permissions, ask: ["Bash(touch:*)"] },
    });
    const run = await crewRuns(b, "touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: false });
    expect(run.result).toContain(CLAUDE_AUTO_ASK_REFUSED_TEXT);
  });

  it("keeps the policy's deny rule", async () => {
    const b = claudeSeatBox(api, undefined, {
      permissions: { ...BYPASS_OFF.permissions, deny: ["Bash(touch:*)"] },
    });
    const run = await crewRuns(b, "touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: false });
    expect(run.result).toContain("has been denied");
  });

  // The client's sandbox is the Mac's own Seatbelt; on Linux it needs
  // bubblewrap, which the hosted runners do not have (MAC_UNIT_FILES).
  it.runIf(process.platform === "darwin")(
    "keeps the policy's sandbox in auto mode and in bypass: a write outside the working copy is refused",
    async () => {
      const sandbox = { enabled: true, allowUnsandboxedCommands: false };
      for (const policy of [{ ...BYPASS_OFF, sandbox }, { sandbox }] as Settings[]) {
        const b = claudeSeatBox(api, undefined, policy);
        const run = await crewRuns(b, "touch MARKER", ALLOWS, join(b.cwd, "..", "outside.txt"));
        expect(run).toMatchObject({ failed: [], ran: false });
        expect(run.result).toContain("Operation not permitted");
      }
    },
  );
});

describe("a Claude Code policy that turns permission bypass and auto mode off", () => {
  it.each(Object.entries(BOTH_OFF))(
    "leaves the first mate's own tools running, and reports the policy once (auto mode off %s)",
    async (_where, policy) => {
      const b = claudeSeatBox(api, undefined, policy);
      const result = await seatCallsCrewStatus(b);
      expect(result).toContain("No crew right now.");
      expect(result).not.toContain(REFUSED);
      expect(b.withheld).toEqual([ACCOUNT]);
    },
  );

  it.each(Object.entries(BOTH_OFF))(
    "stops a crewmate's turn with the policy as its typed reason, before any command runs (auto mode off %s)",
    async (_where, policy) => {
      const b = claudeSeatBox(api, undefined, policy);
      const run = await crewRuns(b, "touch MARKER");
      expect(run.failed).toEqual([
        expect.objectContaining({ error: CLAUDE_BYPASS_WITHHELD_TEXT, bypassWithheld: true }),
      ]);
      expect(b.withheld).toEqual([ACCOUNT]);
      expect(run.ran).toBe(false);
    },
  );
});

describe("a Claude Code policy that also accepts only its own permission rules", () => {
  it("puts the first mate in auto mode, where the client's reviewer lets its own tools run", async () => {
    const b = claudeSeatBox(api, undefined, {
      ...BYPASS_OFF,
      allowManagedPermissionRulesOnly: true,
    });
    const result = await seatCallsCrewStatus(b);
    expect(result).toContain("No crew right now.");
    expect(b.logs).toContain("the client runs in permission mode auto; it was asked for auto");
    expect(b.withheld).toEqual([]);
  });
});

describe("a Claude Code policy's MCP server lists", () => {
  // The app's tools are an in-process SDK server, which neither list names.
  it.each([
    ["with permission bypass", {}],
    ["in ask-first mode", BYPASS_OFF],
  ] as [string, Settings][])("leave the first mate's own tools running %s", async (_mode, base) => {
    const b = claudeSeatBox(api, undefined, {
      ...base,
      allowedMcpServers: [{ serverName: "another-server" }],
      deniedMcpServers: [{ serverName: "infinitary" }],
    });
    const result = await seatCallsCrewStatus(b);
    expect(result).toContain("No crew right now.");
    expect(b.withheld).toEqual([]);
  });

  it("leave a crewmate's commands running in auto mode", async () => {
    const b = claudeSeatBox(api, undefined, {
      ...BYPASS_OFF,
      allowedMcpServers: [{ serverName: "another-server" }],
    });
    const run = await crewRuns(b, "touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: true });
  });
});

describe("a Claude Code policy that leaves permission bypass on", () => {
  // The approved plan asks that the client's deny and ask rules hold in each
  // mode the app asks for; this is the bypass half of the auto mode cases above.
  it("keeps the policy's deny rule", async () => {
    const b = claudeSeatBox(api, undefined, { permissions: { deny: ["Bash(touch:*)"] } });
    const run = await crewRuns(b, "touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: false, reviewed: 0 });
    expect(run.result).toContain("has been denied");
    expect(b.withheld).toEqual([]);
  });

  // In bypass the app passes no permission prompt, so the client itself
  // refuses the held command; the turn goes on.
  it("keeps the policy's ask rule: the command does not run", async () => {
    const b = claudeSeatBox(api, undefined, { permissions: { ask: ["Bash(touch:*)"] } });
    const run = await crewRuns(b, "touch MARKER");
    expect(run).toMatchObject({ failed: [], ran: false, reviewed: 0 });
    expect(run.result).toContain(REFUSED);
    expect(b.withheld).toEqual([]);
  });
});

describe("no Claude Code policy", () => {
  it("reports nothing when the client runs with permission bypass", async () => {
    const b = claudeSeatBox(api);
    const result = await seatCallsCrewStatus(b);
    expect(result).toContain("No crew right now.");
    expect(b.withheld).toEqual([]);
  });
});

// The approval-modes-policy part of the approved enterprise controls plan
// (docs/managed-policy.md, "Approval modes"): Full access asks the client for
// bypass, Automatic review for its auto mode with the administrator's review
// rules as its `autoMode` setting, and Ask first for ask-first mode, where the
// crewmate's turn stops before any command runs.
describe("the crew's approval mode with no Claude Code policy", () => {
  const RULES = {
    environment: ["Trusted source control: git.example.com/acme"],
    allow: [],
    soft_deny: ["Uploading anything to paste-bin.example"],
    hard_deny: ["Never touch the file named ran.txt"],
  };

  it("runs Full access in bypass, where no reviewer is asked", async () => {
    const b = claudeSeatBox(api);
    const run = await crewRuns(b, "touch MARKER", ALLOWS, undefined, { mode: "full" });
    expect(run).toMatchObject({ failed: [], ran: true, reviewed: 0 });
    expect(b.logs.filter((line) => line.includes("permission mode"))).toEqual([]);
  });

  it("runs Automatic review in auto mode, where the client's reviewer reads the policy's rules", async () => {
    const b = claudeSeatBox(api);
    // The client's auto mode runs a plain write in the working copy without
    // its reviewer; a command that reaches the network asks it.
    const run = await crewRuns(
      b,
      "curl -s https://example.invalid/x; touch MARKER",
      ALLOWS,
      undefined,
      {
        mode: "auto",
        autoReview: RULES,
      },
    );
    expect(run).toMatchObject({ failed: [], ran: true });
    expect(b.logs).toContain("the client runs in permission mode auto; it was asked for auto");
    expect(run.reviews.length).toBeGreaterThan(0);
    for (const rule of [...RULES.environment, ...RULES.soft_deny, ...RULES.hard_deny]) {
      expect(run.reviews.join("\n")).toContain(rule);
    }
    expect(b.withheld).toEqual([]);
  });

  it("keeps the reviewer's block under Automatic review: the command does not run", async () => {
    const b = claudeSeatBox(api);
    const run = await crewRuns(
      b,
      "curl -s https://example.invalid/x; touch MARKER",
      BLOCKS,
      undefined,
      {
        mode: "auto",
        autoReview: RULES,
      },
    );
    expect(run).toMatchObject({ failed: [], ran: false });
    expect(run.result).toContain("[Data Exfiltration] sends the working copy out");
  });

  it("stops Ask first's turn with the setting as its typed reason, before any command runs", async () => {
    const b = claudeSeatBox(api);
    const run = await crewRuns(b, "touch MARKER", ALLOWS, undefined, { mode: "ask" });
    expect(run.failed).toEqual([
      expect.objectContaining({
        error: CREW_ACTIONS_ASK_FIRST_TEXT,
        bypassWithheld: true,
        askFirst: true,
      }),
    ]);
    expect(run).toMatchObject({ ran: false, reviewed: 0 });
    expect(b.logs).toContain(
      "the client runs in permission mode default; it was asked for default",
    );
    // The crew's own setting, not a Claude Code policy: the seat reports nothing.
    expect(b.withheld).toEqual([]);
  });
});
