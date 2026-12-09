import { describe, expect, it } from "vitest";
import {
  APP_TOOL_COMMANDS_SWITCH,
  type AppToolSwitch,
  appCommandLines,
  appToolCommandsOn,
} from "./appToolSwitch";

// Intent: INF-9584's approved plan, part 6 (`switch`): each runtime's switch
// has an alpha setting and a release setting, an alpha being a build whose
// version is an alpha; an environment setting turns it on for a test or
// evaluation run; every setting starts off.

const ALPHA = "0.8.16-alpha.131";
const RELEASE = "0.8.16";
// Each runtime's alpha and release settings differ, so a wrong read shows.
const SPLIT: AppToolSwitch = {
  claude: { alpha: true, release: false },
  pi: { alpha: false, release: true },
  antigravity: { alpha: true, release: false },
};
const NO_ENV = {};

describe("appToolCommandsOn", () => {
  it("reads the alpha setting on an alpha build and the release setting otherwise", () => {
    expect(appToolCommandsOn("claude", { version: ALPHA, env: NO_ENV }, SPLIT)).toBe(true);
    expect(appToolCommandsOn("claude", { version: RELEASE, env: NO_ENV }, SPLIT)).toBe(false);
    expect(appToolCommandsOn("pi", { version: ALPHA, env: NO_ENV }, SPLIT)).toBe(false);
    expect(appToolCommandsOn("pi", { version: RELEASE, env: NO_ENV }, SPLIT)).toBe(true);
    // A beta or a local build's version is no alpha.
    expect(appToolCommandsOn("claude", { version: "0.8.16-beta.2", env: NO_ENV }, SPLIT)).toBe(
      false,
    );
  });

  it("starts off for every runtime on every build", () => {
    for (const runtime of ["claude", "pi", "antigravity"])
      for (const version of [ALPHA, RELEASE])
        expect(appToolCommandsOn(runtime, { version, env: NO_ENV })).toBe(false);
    expect(APP_TOOL_COMMANDS_SWITCH).toEqual({
      claude: { alpha: false, release: false },
      pi: { alpha: false, release: false },
      antigravity: { alpha: false, release: false },
    });
  });

  it("turns on the runtimes the environment setting names, whatever the build", () => {
    const env = { INFINITARY_APP_TOOL_COMMANDS: "Claude, antigravity" };
    expect(appToolCommandsOn("claude", { version: RELEASE, env })).toBe(true);
    expect(appToolCommandsOn("antigravity", { version: ALPHA, env })).toBe(true);
    expect(appToolCommandsOn("pi", { version: RELEASE, env })).toBe(false);
    const all = { INFINITARY_APP_TOOL_COMMANDS: "all" };
    for (const runtime of ["claude", "pi", "antigravity"])
      expect(appToolCommandsOn(runtime, { version: RELEASE, env: all })).toBe(true);
    // It only turns runtimes on: another word leaves the table's setting.
    expect(
      appToolCommandsOn(
        "pi",
        { version: RELEASE, env: { INFINITARY_APP_TOOL_COMMANDS: "off" } },
        SPLIT,
      ),
    ).toBe(true);
  });

  it("serves tools to a runtime it has no switch for", () => {
    expect(
      appToolCommandsOn("openai", { version: ALPHA, env: { INFINITARY_APP_TOOL_COMMANDS: "all" } }),
    ).toBe(false);
  });
});

// Intent: INF-11054 item 7: a seat holding only some of a command's verbs was told the command
// files follow-ups or checks CI status, and its calls of those verbs were refused as unknown.
describe("appCommandLines", () => {
  const held = ["report", "note_progress", "start_program", "tasks", "emit_card"].map((name) => ({
    name,
  }));

  it("says only what the held verbs do on a command the seat holds in part", () => {
    expect(appCommandLines(held)).toEqual([
      "- `infinitary-task-axi`: Report finished work, note timeline progress, start programs, and query the task record. Verbs: report, progress, program, tasks. Read `infinitary-task-axi --help` once before first use: it lists every verb's flags and fields.",
      "- `infinitary-card-axi`: Show cards to the captain. Verbs: emit. Read `infinitary-card-axi --help` once before first use: it lists every verb's flags and fields.",
    ]);
  });

  it("keeps the whole description for a command the seat holds whole", () => {
    const whole = ["prepare_change", "open_change", "check_change", "show_merge_card"].map(
      (name) => ({ name }),
    );
    expect(appCommandLines(whole)).toEqual([
      "- `infinitary-change-axi`: Prepare change stories, open pull or merge requests, check CI status, and show merge cards. Verbs: prepare, open, check, merge-card. Read `infinitary-change-axi --help` once before first use: it lists every verb's flags and fields.",
    ]);
  });
});
