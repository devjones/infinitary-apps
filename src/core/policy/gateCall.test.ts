import type { GateAction, GateVerdict } from "@shared/actionGate";
import { describe, expect, it } from "vitest";
import { gateAction } from "./actionKinds";
import { actionKey } from "./actionOrder";
import { gateCall } from "./gateCall";

/**
 * A runtime's entry point (INF-10838's brief: "A failure or timeout
 * blocks"): a call it cannot pass on its own runs only on the home's
 * verdict for that same call.
 */

const CURL = gateAction("pi", "bash", { command: "curl https://example.com" }, undefined);
const ran = (action: GateAction): GateVerdict => ({
  run: true,
  step: "reviewer",
  key: actionKey(action),
});

describe("gateCall", () => {
  it("runs a pass and Full access here without asking the home", async () => {
    const ask = async (): Promise<GateVerdict> => {
      throw new Error("asked");
    };
    const read = gateAction("pi", "read", { path: "a" }, "read");
    expect(await gateCall({ mode: "ask" }, ask, read)).toMatchObject({ run: true, step: "pass" });
    expect(await gateCall(undefined, ask, CURL)).toMatchObject({ run: true, step: "full" });
  });

  it("asks the home under Full access for a call its program held", async () => {
    const held = { ...CURL, held: true as const };
    expect(await gateCall({ mode: "full" }, undefined, held)).toMatchObject({
      run: false,
      step: "held",
    });
  });

  it("runs on the home's verdict for the same call", async () => {
    expect(await gateCall({ mode: "auto" }, async (a) => ran(a), CURL)).toMatchObject({
      run: true,
    });
  });

  it("blocks with no home, a failed ask, or a verdict for another call", async () => {
    expect(await gateCall({ mode: "auto" }, undefined, CURL)).toMatchObject({
      run: false,
      review: "failed",
    });
    const failing = async (): Promise<GateVerdict> => {
      throw new Error("timeout");
    };
    expect(await gateCall({ mode: "ask" }, failing, CURL)).toMatchObject({
      run: false,
      step: "ask",
    });
    const other = gateAction("pi", "bash", { command: "ls" }, undefined);
    expect(await gateCall({ mode: "auto" }, async () => ran(other), CURL)).toMatchObject({
      run: false,
    });
  });
});
