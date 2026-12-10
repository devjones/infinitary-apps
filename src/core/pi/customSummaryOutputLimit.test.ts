import { type Model, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple as streamCompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { expect, it } from "vitest";
import { customApiStream } from "./customApiStream";
import type { CustomApiTransport } from "./customApiTransport";
import { observeRequests } from "./requestObserver";
import type { ModelRuntime } from "./types";

const model: Model<"openai-completions"> = {
  id: "summary-48k",
  name: "48k Chat model",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: true,
  input: ["text"],
  contextWindow: 49_152,
  maxTokens: 8_192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const context = normalizeContext({
  messages: [
    { role: "user", content: "Summarize the meeting notes about the release.", timestamp: 0 },
  ],
});

const partial = "The release is ready, but";
const complete = "The release is ready after the migration check passes.";

type Finish = "stop" | "length" | "refused";

function chatServer(first: Finish, second: Finish, cancel?: AbortController) {
  const limits: number[] = [];
  const reply = (body: string) => {
    const sent = JSON.parse(body);
    const limit = sent.max_completion_tokens ?? sent.max_tokens;
    limits.push(limit);
    const finish = limits.length === 1 ? first : second;
    if (finish === "refused")
      return Response.json(
        { error: { message: "Request exceeds the context window." } },
        { status: 400 },
      );
    const frames = [
      {
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: finish === "length" ? partial : complete },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 12_000,
          completion_tokens: finish === "length" ? limit : Math.min(limit, 3_500),
        },
      },
    ];
    const stream = frames
      .map(
        (frame) =>
          `data: ${JSON.stringify({ id: "chatcmpl-summary", model: model.id, ...frame })}\n\n`,
      )
      .join("");
    return new Response(`${stream}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  };
  const transport: CustomApiTransport = {
    request: async (_operation, body) => reply(body ?? ""),
    assertSafeOutput: () => {
      if (limits.length === 1) cancel?.abort();
    },
    close: () => undefined,
  };
  const custom = customApiStream(async () => ({
    transport,
    release: () => undefined,
    generation: {
      protocol: "openai-completions",
      model: model.id,
      limits: { context: model.contextWindow, output: model.maxTokens },
      storage: { kind: "no-store" },
    },
  }));
  const runtime = {
    streamSimple: (served, sent, options) =>
      served.provider === model.provider
        ? streamCompletions(model, normalizeContext(sent), {
            ...options,
            apiKey: "scratch",
            fetch: async (_url, request) => reply(String(request?.body)),
          })
        : custom(served, normalizeContext(sent), options),
  } satisfies Pick<ModelRuntime, "streamSimple">;
  return { limits, runtime: runtime as ModelRuntime };
}

// The captain's f18 choice and docs/custom-api.md: try the reserved output budget first
// for a custom summary; if the cap cuts the summary short or the attempt fails, try
// once at the normal model limit so the cap cannot prevent that attempt.
it("keeps summary retries within the chosen request policy", async () => {
  const budgets = [
    { available: undefined, customLimit: 8_192 },
    { available: 1, customLimit: 1 },
    { available: 3_072, customLimit: 3_072 },
    { available: 8_192, customLimit: 8_192 },
    { available: 16_384, customLimit: 8_192 },
  ];
  for (const { available, customLimit } of budgets) {
    for (const provider of ["fm-custom-0123456789abcdef", "openai"]) {
      for (const summary of [false, true]) {
        const firstLimit = provider !== "openai" && summary ? customLimit : 8_192;
        for (const first of ["stop", "length", "refused"] as const) {
          for (const second of ["stop", "length", "refused"] as const) {
            const { limits, runtime } = chatServer(first, second);
            const observed = observeRequests(runtime, () => available);
            const options = summary ? { cacheRetention: "none" as const } : undefined;
            const source = observed.runtime.streamSimple({ ...model, provider }, context, options);
            const result = await source.result();
            const retried = first !== "stop" && firstLimit !== 8_192;
            const expected = retried ? second : first;
            const reasons = { stop: "stop", length: "length", refused: "error" };
            const caseName = `${provider} ${summary ? "summary" : "turn"}, ${available}: ${first}, ${second}`;
            expect(limits, caseName).toEqual(retried ? [firstLimit, 8_192] : [firstLimit]);
            expect(result.stopReason, caseName).toBe(reasons[expected]);
            expect(observed.requests, caseName).toHaveLength(retried ? 2 : 1);
            for (const [index, finish] of (retried ? [first, second] : [first]).entries()) {
              const request = observed.requests[index];
              expect(request?.summary, caseName).toBe(options ? true : undefined);
              expect(request?.message, caseName).toMatchObject({ stopReason: reasons[finish] });
            }
            if (retried && expected === "stop") {
              const text = [];
              for await (const event of source) {
                if (event.type === "text_delta") text.push(event.delta);
              }
              expect(result.content).toEqual([{ type: "text", text: complete }]);
              expect(text.join("")).toBe(complete);
              expect(limits).toEqual([firstLimit, 8_192]);
            }
          }
        }
      }
    }
  }
});

it("does not start the fallback after the caller cancels the capped summary", async () => {
  // docs/custom-api.md: saving room never restarts a summary the person cancelled.
  const cancel = new AbortController();
  const { limits, runtime } = chatServer("length", "stop", cancel);
  const observed = observeRequests(runtime, () => 3_072);
  await observed.runtime.completeSimple(
    { ...model, provider: "fm-custom-0123456789abcdef" },
    context,
    {
      cacheRetention: "none",
      signal: cancel.signal,
    },
  );
  expect(limits).toEqual([3_072]);
  expect(observed.requests).toMatchObject([{ message: { stopReason: "length" } }]);
});
