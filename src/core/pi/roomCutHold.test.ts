/**
 * Issue #984's event-order rule, from the approved fix: a reply that stopped
 * for length on a request Pi's clamp trimmed for room never reaches the
 * listener with its cut words; it is dropped, keeping only its usage,
 * exactly when the next thing Pi does is a summary that ends ready to retry,
 * and otherwise reaches the listener as one failed turn marked as the context
 * limit. A length stop on a request Pi did not trim keeps its words.
 *
 * A bounded check: every sequence of up to four Pi events after a prompt
 * starts (4,681 sequences), then the prompt's settling, through the real
 * rewrite (`roomCutTurn`), hold (`holdingRecoverableAttempt`) and translation
 * (`seatEventsFromPiEvent`) a Pi session delivers its events through. The
 * hold reads one event stream in order and keeps one held reply, so its hard
 * cases are the orders of that one stream, every one of which this runs.
 */
import { expect, it } from "vitest";
import { type ObservedRequest, seatEventsFromPiEvent } from "./piEvents";
import { holdingRecoverableAttempt, ROOM_CUT_TEXT, roomCutTurn } from "./session";

const CUT_WORDS = "The crew reports three tasks waiting and one";
const FULL_WORDS = "The full deploy report, cut at the model's whole allowance.";
const STOP_WORDS = "Aye.";
/** Output counts that tell each turn's usage apart once it reaches the listener. */
const CUT_OUTPUT = 16;
const FULL_OUTPUT = 8_192;
const STOP_OUTPUT = 2;

type Kind =
  | "cut"
  | "length-full"
  | "stop"
  | "summary-retries"
  | "summary-ends"
  | "summary-fails"
  | "reply-starts"
  | "agent-end";
const KINDS: readonly Kind[] = [
  "cut",
  "length-full",
  "stop",
  "summary-retries",
  "summary-ends",
  "summary-fails",
  "reply-starts",
  "agent-end",
];
const BOUND = 4;

function turnEnd(words: string, stopReason: "length" | "stop", output: number, at: number) {
  return {
    type: "turn_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: words }],
      api: "openai-codex-responses",
      provider: "openai-codex",
      model: "gpt-6.1-sol",
      stopReason,
      timestamp: at,
      usage: {
        input: 496_424,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 496_424 + output,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    toolResults: [],
  };
}

/** The raw Pi event for each kind, and the request the observer kept for a turn. */
function piEvent(kind: Kind, at: number, requests: ObservedRequest[]): unknown {
  const keep = (trimmed: boolean, stopReason: string) =>
    requests.push({
      seq: requests.length,
      lifetimeMs: undefined,
      ...(trimmed ? { trimmed: true as const } : {}),
      endedAt: at,
      message: { role: "assistant", timestamp: at, stopReason },
    });
  switch (kind) {
    case "cut":
      keep(true, "length");
      return turnEnd(CUT_WORDS, "length", CUT_OUTPUT, at);
    case "length-full":
      keep(false, "length");
      return turnEnd(FULL_WORDS, "length", FULL_OUTPUT, at);
    case "stop":
      keep(true, "stop");
      return turnEnd(STOP_WORDS, "stop", STOP_OUTPUT, at);
    case "summary-retries":
      return { type: "compaction_end", reason: "overflow", aborted: false, willRetry: true };
    case "summary-ends":
      return { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false };
    case "summary-fails":
      return {
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        willRetry: false,
        errorMessage:
          "Summarization failed: generation hit the token cap and the summary is incomplete",
      };
    case "reply-starts":
      return { type: "message_start", message: { role: "assistant", content: [] } };
    case "agent-end":
      return { type: "agent_end", messages: [], willRetry: false };
  }
}

function* sequences(length: number): Generator<Kind[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const head of sequences(length - 1)) for (const kind of KINDS) yield [...head, kind];
}

/** Pi's next decision about a held reply: the first summary end, reply, turn end or settling after it. */
const DECIDES: ReadonlySet<Kind | "settled"> = new Set([
  "cut",
  "length-full",
  "stop",
  "summary-retries",
  "summary-ends",
  "summary-fails",
  "reply-starts",
  "settled",
]);

it("drops a reply cut for room exactly when Pi's next summary retries, and otherwise fails it as the context limit", () => {
  let cases = 0;
  for (let length = 0; length <= BOUND; length++) {
    for (const kinds of sequences(length)) {
      cases++;
      const requests: ObservedRequest[] = [];
      const delivered: ReturnType<typeof seatEventsFromPiEvent> = [];
      const deliver = holdingRecoverableAttempt((event) =>
        delivered.push(...seatEventsFromPiEvent(event, "firstmate", "openai-codex")),
      );
      kinds.forEach((kind, at) => {
        deliver(roomCutTurn(piEvent(kind, at + 1, requests), requests));
      });
      deliver({ type: "agent_settled" });

      // Worked out from the rule alone: each cut reply's fate is Pi's next decision after it.
      const settled: (Kind | "settled")[] = [...kinds, "settled"];
      const expectedFailures = kinds.filter(
        (kind, at) =>
          kind === "cut" &&
          settled.slice(at + 1).find((next) => DECIDES.has(next)) !== "summary-retries",
      ).length;
      const count = (kind: Kind) => kinds.filter((each) => each === kind).length;
      const label = kinds.join(" > ") || "(nothing)";

      const failures = delivered.filter((event) => event.type === "turn_failed");
      expect(failures, label).toHaveLength(expectedFailures);
      for (const failure of failures)
        expect(failure, label).toMatchObject({ contextOverflow: true, error: ROOM_CUT_TEXT });
      const closings = delivered.flatMap((event) =>
        event.type === "turn_closed" && event.text ? [event.text] : [],
      );
      expect(closings.includes(CUT_WORDS), label).toBe(false);
      expect(
        closings.filter((text) => text === FULL_WORDS),
        label,
      ).toHaveLength(count("length-full"));
      expect(
        closings.filter((text) => text === STOP_WORDS),
        label,
      ).toHaveLength(count("stop"));
      // A cut reply's usage reaches the listener once, whether it was dropped or failed.
      const cutUsage = delivered.filter(
        (event) => event.type === "turn_end" && event.usage?.output === CUT_OUTPUT,
      );
      expect(cutUsage, label).toHaveLength(count("cut"));
    }
  }
  expect(cases).toBe((KINDS.length ** (BOUND + 1) - 1) / (KINDS.length - 1));
});
