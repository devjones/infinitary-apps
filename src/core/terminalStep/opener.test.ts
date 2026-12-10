import { describe, expect, it } from "vitest";
import { openCommand } from "./opener";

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
});
