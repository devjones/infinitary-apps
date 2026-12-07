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
  addToFeatureList(commandLine, "disable-features", features);
}

function addToFeatureList(
  commandLine: ChromiumCommandLine,
  list: "disable-features" | "enable-features",
  features: readonly string[],
): void {
  const current = commandLine
    .getSwitchValue(list)
    .split(",")
    .map((feature) => feature.trim())
    .filter(Boolean);
  const added = features.filter((feature) => !current.includes(feature));
  if (added.length === 0) return;
  commandLine.appendSwitch(list, [...current, ...added].join(","));
}

/**
 * A process that draws nothing a person sees - a background run, or the work
 * mode - runs Chromium's graphics and network services as threads of its own
 * process rather than as processes beside it, and graphics never touches the
 * hardware: its hidden pages, such as a task's browser, draw on the
 * processor. Each of those processes costs its own memory for as long as it
 * lives (docs/run.md, "What each process holds"). Called before the app is
 * ready, which is when Chromium reads all three.
 */
export function keepServicesInProcess(app: {
  disableHardwareAcceleration: () => void;
  commandLine: ChromiumCommandLine;
}): void {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("in-process-gpu");
  addToFeatureList(app.commandLine, "enable-features", ["NetworkServiceInProcess2"]);
}
