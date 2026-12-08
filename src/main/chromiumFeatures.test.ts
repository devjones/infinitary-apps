import { expect, it } from "vitest";
import {
  type ChromiumCommandLine,
  disableChromiumFeatures,
  setChromiumSwitches,
} from "./chromiumFeatures";

/** Chromium's command line: one value per switch, the last one written. */
function commandLine(
  initial: Record<string, string> = {},
): ChromiumCommandLine & { switches: Map<string, string> } {
  const switches = new Map(Object.entries(initial));
  return {
    switches,
    getSwitchValue: (name) => switches.get(name) ?? "",
    appendSwitch(name, value = "") {
      switches.set(name, value);
    },
  };
}

it("turns off the bounce-tracking store when nothing else is disabled", () => {
  const line = commandLine();
  disableChromiumFeatures(line);
  expect(line.getSwitchValue("disable-features")).toBe("DIPS");
});

it("keeps a list set before the app's code ran, such as Playwright's", () => {
  const line = commandLine({ "disable-features": "PaintHolding,Translate" });
  disableChromiumFeatures(line);
  expect(line.getSwitchValue("disable-features").split(",")).toEqual([
    "PaintHolding",
    "Translate",
    "DIPS",
  ]);
});

// Intent: the captain's ask to trim the window's graphics process at rest
// while the figures keep 60 frames a second: its 2D canvases draw on the CPU.
it("draws the window's 2D canvases on the CPU and still turns the unused features off", () => {
  const line = commandLine({ "disable-features": "Translate" });
  setChromiumSwitches(line, { window: true });
  expect([...line.switches.keys()].sort()).toEqual([
    "disable-accelerated-2d-canvas",
    "disable-features",
  ]);
  expect(line.getSwitchValue("disable-features")).toBe("Translate,DIPS");
});

// Intent: the captain's "Drop the switch: the run works as it did before":
// the windowless run's task-browser pages draw as Chromium does by default.
it("leaves the windowless run's canvases where Chromium puts them", () => {
  const line = commandLine({ "disable-features": "Translate" });
  setChromiumSwitches(line, { window: false });
  expect([...line.switches.keys()]).toEqual(["disable-features"]);
  expect(line.getSwitchValue("disable-features")).toBe("Translate,DIPS");
});
