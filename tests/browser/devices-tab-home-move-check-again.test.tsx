import { type DeviceView, deviceLabel } from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { ADDRESSES, AIR, button, LISTED_AT, openDevices, selectDevice, shown } from "./devicesTab";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * The Ready list's Check again, offered on a gap only the other computer can
 * clear (docs/devices.md, "Secrets in a move").
 */

/** A computer that runs work, in reach on this computer's version. */
const BOX: DeviceView = {
  id: "box",
  kind: "work",
  name: "Build box",
  pairedAt: LISTED_AT - 7_200_000,
  inReach: true,
  seenAt: LISTED_AT,
  connectedAt: LISTED_AT - 600_000,
  tasks: 0,
  runs: [],
  abilities: { control: { on: false, fixed: "joined-before" }, work: { on: true } },
};

function runsSwitch(id: string): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    `[data-device-abilities="${id}"] [data-ability="runs"] [role="switch"]`,
  );
}

// Intent: the task goal, "when it cannot, the Ready list's Secrets line says
// that computer's keyring is locked, to unlock it there and press Check
// again", and the project's rule that every feature works from the keyboard.
test("Check again reads the list in place by keyboard, and hands the focus to Move now once the line is gone", async () => {
  const home = freshHome();
  const bridge = fakeBridge(home);
  bridge.answer("inf:devices:list", [AIR, BOX]);
  bridge.answer("inf:devices:addresses", ADDRESSES);
  bridge.answer("inf:devices:sign-ins", []);
  bridge.answer("inf:devices:nearby", { state: "off", user: null, macs: [] });
  const label = deviceLabel(BOX);
  const locked = `Your Secrets stay on this computer: the keychain on ${label} is locked.`;
  const going = "Your Secrets go along.";
  const list = (text: string, checkAgain?: true) => ({
    deviceId: "box",
    name: label,
    gaps: [{ id: "secrets", level: "notes" as const, text, ...(checkAgain ? { checkAgain } : {}) }],
  });
  bridge.answer("inf:home-move:ready", list(locked, true));
  await openSize();
  await openWindow(bridge);
  await openDevices();
  await selectDevice("box");
  await shown('[data-device-row="box"]');
  await userEvent.click(runsSwitch("box") as HTMLButtonElement);
  const aside = await shown('[data-home-move="box"]');
  await shown('[data-gap="secrets"]');
  const focused = () => (document.activeElement as HTMLElement | null)?.innerText.trim();
  const line = () => aside.querySelector('[data-gap="secrets"]')?.firstChild?.textContent;

  // Section: still locked there, the line stands and the focus stays on its button.
  const check = button(aside, m.settingsDevicesMoveCheckAgain());
  check.focus();
  const asked = bridge.requests("inf:home-move:ready").length;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => bridge.requests("inf:home-move:ready").length).toBe(asked + 1);
  await expect.poll(focused).toBe(m.settingsDevicesMoveCheckAgain());
  expect(line()).toBe(locked);

  // Section: unlocked there, the same press says the Secrets go and Move now takes the focus.
  bridge.answer("inf:home-move:ready", list(going));
  await userEvent.keyboard("{Enter}");
  await expect.poll(line).toBe(going);
  expect(aside.textContent).not.toContain(m.settingsDevicesMoveCheckAgain());
  await expect.poll(focused).toBe(m.settingsDevicesMoveNow());
});
