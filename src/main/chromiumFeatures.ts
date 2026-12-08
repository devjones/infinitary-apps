/** The part of Electron's `app.commandLine` this module needs. */
export type ChromiumCommandLine = {
  getSwitchValue: (name: string) => string;
  appendSwitch: (name: string, value?: string) => void;
};

/**
 * Chromium features the app never uses and turns off before it is ready.
 *
 * `DIPS` is Chromium's bounce-tracking mitigation (renamed BTM in its code,
 * still DIPS on the command line). It keeps a SQLite store in every profile
 * and opens it on a lowest-priority worker thread, and a task that has
 * started there must finish before the process may exit. When the Mac is
 * loaded that thread is the last to run, so a quit that had already done
 * all of its own work stayed alive for seconds - twenty and more in the
 * e2e suite, where the launch helper then killed it. The app is not a web
 * browser that tracks bounces, and a task browser's site data already goes
 * when it closes, so the store buys nothing.
 */
export const DISABLED_CHROMIUM_FEATURES: readonly string[] = ["DIPS"];

/**
 * Adds features to `--disable-features` and keeps the ones already there.
 * Chromium holds one value per switch, the last one written, so a plain
 * append would drop a list set before the app's code ran: a person's own
 * launch flag, or the one Playwright's loader sets in e2e.
 */
export function disableChromiumFeatures(
  commandLine: ChromiumCommandLine,
  features: readonly string[] = DISABLED_CHROMIUM_FEATURES,
): void {
  const current = commandLine
    .getSwitchValue("disable-features")
    .split(",")
    .map((feature) => feature.trim())
    .filter(Boolean);
  const added = features.filter((feature) => !current.includes(feature));
  if (added.length === 0) return;
  commandLine.appendSwitch("disable-features", [...current, ...added].join(","));
}

/**
 * Switches the window's Chromium starts with, besides the features above.
 *
 * `disable-accelerated-2d-canvas` draws every 2D canvas on the CPU. Any one
 * canvas drawn on the GPU - the first mate figure, the crew orbit, the
 * glow's offscreen canvases - opens Chromium's canvas drawing context in the
 * graphics process, about 110 MB held for as long as the window lives, and no
 * single canvas held it alone. So the switch is the whole process's rather
 * than a hint per canvas, and a canvas added later cannot bring it back. On
 * the CPU the figures keep 60 frames a second for the same processor time.
 * WebGL is not a 2D canvas and stays on the GPU.
 */
export const CHROMIUM_SWITCHES: readonly string[] = ["disable-accelerated-2d-canvas"];

/**
 * Turns off `DISABLED_CHROMIUM_FEATURES` in every process, and sets
 * `CHROMIUM_SWITCHES` only in one that shows the window: the windowless
 * background run draws task-browser pages as Chromium does by default.
 */
export function setChromiumSwitches(
  commandLine: ChromiumCommandLine,
  process: { window: boolean },
): void {
  if (process.window) for (const name of CHROMIUM_SWITCHES) commandLine.appendSwitch(name);
  disableChromiumFeatures(commandLine);
}
