import { expect, it } from "vitest";
import { customSummaryOutputLimit } from "./customCompaction";

it("keeps custom compaction summaries inside their documented output budget", () => {
  // docs/custom-api.md sizes custom summaries from the compaction reserve.
  const limits = [...Array.from({ length: 16 }, (_, i) => i + 1), 2_048, 4_096, 8_192, 16_384];
  const failures: Array<[number, number, number | undefined, number]> = [];
  for (const budget of limits) {
    for (const model of limits) {
      for (const requested of [undefined, ...limits]) {
        const output = customSummaryOutputLimit(budget, model, requested);
        const bounds = requested === undefined ? [budget, model] : [budget, model, requested];
        if (bounds.some((bound) => output > bound) || !bounds.includes(output)) {
          failures.push([budget, model, requested, output]);
        }
      }
    }
  }
  expect(failures.slice(0, 1)).toEqual([]);
});
