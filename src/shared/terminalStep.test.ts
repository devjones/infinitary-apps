import { describe, expect, it } from "vitest";
import { requiredActionSchema } from "./requiredActions";
import { outputTail, requiredActionTerminalSchema, unknownComputersRefusal } from "./terminalStep";

// The #399 plan's declaration rules (docs/required-actions.md, "A step that
// runs in your terminal"): a step's command, folder and version are refused
// by position when they hold a character a terminal could hide, and a
// relative folder or a version without a folder is refused.

const REBUILD = "cd ~/nix-config\nsudo darwin-rebuild switch --flake .#my-mac";

function refusal(terminal: unknown): string[] {
  const parsed = requiredActionTerminalSchema.safeParse(terminal);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe("a terminal step's declaration", () => {
  it("takes a command with newlines and tabs, its computers, a folder and a full commit", () => {
    expect(
      refusal({
        command: `${REBUILD}\n\techo done`,
        on: ["this-mac"],
        folder: "/Users/sam/nix-config",
        version: "0123456789abcdef0123456789abcdef01234567",
      }),
    ).toEqual([]);
    expect(
      refusal({
        command: "Start-Process -Verb RunAs pwsh",
        on: ["pc-1"],
        folder: "C:\\Users\\sam",
      }),
    ).toEqual([]);
  });

  it.each([
    ["a zero-width space", "sudo\u200b rm", 5, "U+200B", "zero-width"],
    ["a right-to-left override", "echo \u202esafe", 6, "U+202E", "direction-changing"],
    ["an escape", "echo \u001b[2Jhi", 6, "U+001B", "control"],
    ["a carriage return", "echo hi\rrm -rf ~", 8, "U+000D", "control"],
    ["a byte-order mark after an emoji", "🙂\ufeffecho", 2, "U+FEFF", "zero-width"],
  ])("refuses %s in the command by its position", (_name, command, position, code, kind) => {
    const [message] = refusal({ command, on: ["this-mac"] });
    expect(message).toContain(`character ${position} (${code}) is a ${kind}`);
  });

  it("refuses a newline in the folder, a relative folder, and a version without a folder or not a full commit", () => {
    expect(refusal({ command: "ls", on: ["this-mac"], folder: "/tmp/a\nb" })[0]).toContain(
      "character 7 (U+000A) is a control character",
    );
    expect(refusal({ command: "ls", on: ["this-mac"], folder: "nix-config" })[0]).toContain(
      "must be absolute",
    );
    expect(
      refusal({
        command: "ls",
        on: ["this-mac"],
        version: "0123456789abcdef0123456789abcdef01234567",
      }),
    ).toEqual(["a version pins a folder: name the folder it must be at, or leave version out"]);
    expect(refusal({ command: "ls", on: ["this-mac"], folder: "/tmp", version: "main" })).toEqual([
      "the version is a full 40-character commit id from git rev-parse",
    ]);
  });

  it("refuses a blank command, no computer and a computer named twice", () => {
    expect(refusal({ command: " \n", on: ["this-mac"] })).toEqual(["the command is blank"]);
    expect(refusal({ command: "ls", on: [] })).not.toEqual([]);
    expect(refusal({ command: "ls", on: ["this-mac", "this-mac"] })).toEqual([
      "a computer is named twice",
    ]);
  });

  it("names every computer the home knows when a step names one it does not", () => {
    expect(
      unknownComputersRefusal(
        "rebuild",
        ["this-mac", "old-mini"],
        [
          { id: "this-mac", name: "Studio" },
          { id: "dev-1", name: "Build box" },
        ],
      ),
    ).toBe(
      'Required action rebuild: terminal.on names "old-mini", which is no computer of this first mate\'s. Name one or more of: this-mac (Studio), dev-1 (Build box).',
    );
    expect(
      unknownComputersRefusal("rebuild", ["dev-1"], [{ id: "dev-1", name: "Build box" }]),
    ).toBeUndefined();
  });

  it("is part of a required action, whose completion can be terminal", () => {
    const parsed = requiredActionSchema.safeParse({
      id: "rebuild",
      target: "this Mac",
      title: "Rebuild this Mac's system",
      consequence: "Until then this Mac keeps its old system.",
      instructions: ["Run the command in your terminal."],
      criterion: "darwin-rebuild exits with status 0.",
      prerequisites: [],
      completion: { kind: "terminal" },
      terminal: { command: REBUILD, on: ["this-mac"] },
    });
    expect(parsed.success).toBe(true);
  });
});

describe("the end of a run's output", () => {
  it("keeps the last 200 lines", () => {
    const lines = Array.from({ length: 250 }, (_, index) => `line ${index + 1}`);
    const tail = outputTail(`${lines.join("\r\n")}\r\n`).split("\n");
    expect(tail).toHaveLength(200);
    expect(tail[0]).toBe("line 51");
    expect(tail.at(-1)).toBe("line 250");
  });
});
