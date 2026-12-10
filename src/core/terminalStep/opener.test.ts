import { describe, expect, it } from "vitest";
import { openCommand, terminalEnv } from "./opener";

// The #399 plan's openers (docs/required-actions.md, "Opening it"): each
// system's own file opener or terminal, or none, so the card keeps Copy.

const FILE = "/tmp/infinitary-step-abc/step.command";
const found =
  (...programs: string[]) =>
  (name: string) =>
    programs.includes(name) ? `/usr/bin/${name}` : undefined;

describe("the terminal a step opens in", () => {
  it("hands a Mac's .command file to the system opener", () => {
    expect(openCommand(FILE, "darwin", {}, found())).toEqual({
      program: "/usr/bin/open",
      args: [FILE],
    });
  });

  it("starts Linux's own $TERMINAL first, then the first terminal it finds", () => {
    expect(
      openCommand(FILE, "linux", { DISPLAY: ":0", TERMINAL: "foot" }, found("foot", "xterm")),
    ).toEqual({
      program: "/usr/bin/foot",
      args: ["-e", "/bin/sh", FILE],
    });
    expect(
      openCommand(
        FILE,
        "linux",
        { WAYLAND_DISPLAY: "wayland-0" },
        found("gnome-terminal", "xterm"),
      ),
    ).toEqual({
      program: "/usr/bin/gnome-terminal",
      args: ["--", "/bin/sh", FILE],
    });
  });

  it("finds no terminal on Linux without a display, or with none installed", () => {
    expect(openCommand(FILE, "linux", {}, found("xterm"))).toBeUndefined();
    expect(openCommand(FILE, "linux", { DISPLAY: ":0" }, found())).toBeUndefined();
  });

  it("opens PowerShell in Windows Terminal, or in a console of its own", () => {
    const script = "C:\\Users\\sam\\AppData\\Local\\Temp\\infinitary-step-abc\\step.ps1";
    const powershell = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
    expect(openCommand(script, "win32", {}, found("wt.exe", "powershell.exe"))).toEqual({
      program: "/usr/bin/wt.exe",
      args: ["-w", "new", "powershell.exe", ...powershell],
    });
    expect(openCommand(script, "win32", {}, found("powershell.exe"))).toEqual({
      program: "/usr/bin/powershell.exe",
      args: powershell,
    });
    expect(openCommand(script, "win32", {}, found())).toBeUndefined();
  });

  // Review finding F2: in work mode the app's own Xvfb is DISPLAY, and a
  // terminal opened there would wait where nobody sees it.
  it("never opens a terminal on the work mode's own display", () => {
    const work = { DISPLAY: ":99", XAUTHORITY: "/run/infinitary/xauth", PATH: "/usr/bin" };
    const env = terminalEnv(work, ":99");
    expect(env).toEqual({ PATH: "/usr/bin" });
    expect(openCommand(FILE, "linux", env, found("xterm"))).toBeUndefined();
  });

  it("keeps the person's own session display", () => {
    const session = { DISPLAY: ":0", XAUTHORITY: "/home/sam/.Xauthority" };
    expect(terminalEnv(session, ":99")).toBe(session);
    expect(terminalEnv(session, undefined)).toBe(session);
    expect(openCommand(FILE, "linux", terminalEnv(session, ":99"), found("xterm"))).toEqual({
      program: "/usr/bin/xterm",
      args: ["-e", "/bin/sh", FILE],
    });
  });
});
