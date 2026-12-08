import { expect, it, vi } from "vitest";
import { workContext } from "../workContext";

vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    commandLine: { hasSwitch: () => false },
    getAppPath: () => "/Infinitary/resources/app.asar",
    getPath: () => "/Users/worker/AppData/Roaming",
  },
}));
vi.mock("@core/platform", async (original) => ({
  ...(await original<typeof import("@core/platform")>()),
  hostPlatform: () => "win32",
}));

it("assembles the installed Windows worker with exact task lookup", () => {
  const manager = workContext().serviceManager;
  expect(manager && "schtasks" in manager && manager.schtasks.lookup).toBeTypeOf("function");
});
