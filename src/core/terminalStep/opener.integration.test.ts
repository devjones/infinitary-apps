import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { runInTerminal } from "./opener";

// The #399 plan's opener (docs/required-actions.md, "Opening it"): the
// wrapper goes into a fresh private folder, the system's opener gets its
// path, the result comes back from the folder, and the folder is removed
// once the result is read. A stand-in opener plays the person's terminal: it
// runs the wrapper under /bin/sh with what the person typed.

function opener(answer: string | undefined): { program: string; record: string } {
  const root = scratchDir("infinitary-terminal-opener-");
  const record = join(root, "opened");
  const program = join(root, "open");
  const typed = answer === undefined ? "/dev/null" : join(root, "typed");
  if (answer !== undefined) writeFileSync(typed, answer);
  writeFileSync(
    program,
    `#!/bin/sh\nprintf '%s' "$1" > '${record}'\n( SHELL=/bin/sh /bin/sh "$1" < '${typed}' > /dev/null 2>&1 & )\n`,
    { mode: 0o700 },
  );
  return { program, record };
}

const RUN = {
  runId: "run-1",
  task: "task-1",
  generation: 2,
  title: "Rebuild this Mac's system",
  command: "printf 'switched\\n'; exit 3",
};

describe.skipIf(process.platform === "win32")("opening a step in a terminal", () => {
  it("hears the exit status and output, then removes the private folder", async () => {
    const { program, record } = opener("\n");
    const result = await runInTerminal(RUN, {
      platform: process.platform,
      standIn: program,
      pollMs: 50,
    });
    expect(result).toEqual({ status: "ran", exit: 3, output: "switched" });
    const wrapper = readFileSync(record, "utf8");
    expect(wrapper).toMatch(/infinitary-step-[^/]+\/step\.command$/);
    expect(existsSync(dirname(wrapper))).toBe(false);
  });

  it("hears that nothing ran when the terminal closed before Return", async () => {
    const { program } = opener(undefined);
    expect(
      await runInTerminal(RUN, { platform: process.platform, standIn: program, pollMs: 50 }),
    ).toEqual({
      status: "not-run",
      reason: "closed",
    });
  });

  it("says no terminal opened when the opener fails", async () => {
    expect(
      await runInTerminal(RUN, {
        platform: process.platform,
        standIn: "/usr/bin/false",
        pollMs: 50,
      }),
    ).toEqual({
      status: "no-terminal",
    });
  });
});
