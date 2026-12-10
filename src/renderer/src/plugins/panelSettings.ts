import * as m from "@shared/i18n/messages.generated";
import { panelChangePlace } from "@shared/panelChangePlace";
import type { PanelMoveResult, PanelSettingChanges } from "@shared/personal/contracts";
import { actionNameSchema } from "@shared/plugins/manifest";
import type { ThisMac } from "@shared/thisMac";
import { z } from "zod";
import { useShellStore } from "../app/store";
import { changesOff, changesOffWords, isView } from "../devices/viewWords";

/**
 * Changing a setting from a panel, the window's side (docs/ui-plugins.md,
 * "Changing settings"): `PanelProps.settings`, for a panel whose manifest
 * names settings in its `actions` grant and that the captain agreed to when
 * he added it. A change counts only while his own click or key is in that
 * page (`gate`, as a task move does): the panel's frame holds the window's
 * focus. Focus is the gate, not a count of presses, because a panel's own
 * script can post the window's press notice itself. The core reads
 * the grant again and runs the setting's own catalog line as the captain,
 * naming the panel on the feed.
 */

/** The id a panel's frame changes a setting through (`inf.action`). */
export const PANEL_SETTINGS_ACTION = "settings.change";

/** What `inf:plugins:settings:change` needs from the window. */
export type SettingChanger = (
  extensionId: string,
  action: string,
  value: Record<string, unknown>,
) => Promise<PanelMoveResult>;

/**
 * A press while the first mate's computer is out of reach, or this window
 * may only read, answers at once in the words a card's button says, and is
 * never sent later: the grant stays through a drop so the page is not
 * rebuilt (`viewPanelChanges`).
 */
export async function changeFrom(
  thisMac: ThisMac | null,
  send: SettingChanger,
  ...[extensionId, action, value]: Parameters<SettingChanger>
): Promise<PanelMoveResult> {
  if (isView(thisMac) && changesOff(thisMac)) return { ok: false, text: changesOffWords(thisMac) };
  return send(extensionId, action, value);
}

const changeForReal: SettingChanger = (extensionId, action, value) =>
  changeFrom(
    useShellStore.getState().thisMac,
    (id, name, to) => window.infinitary.plugins.changeSetting(id, name, to),
    extensionId,
    action,
    value,
  );

const changeSchema = z.strictObject({
  action: actionNameSchema,
  value: z.record(z.string(), z.unknown()),
});

/**
 * `PanelProps.settings` for one page of `panel`. `gate` says the captain's
 * own click or key is on this page now.
 */
export function panelSettings(
  panel: { id: string },
  gate: () => Promise<boolean>,
  change: SettingChanger = changeForReal,
): PanelSettingChanges {
  return {
    change: async (action, value) => {
      const parsed = changeSchema.safeParse({ action, value });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Error(`settings.change: ${issue?.path.join(".") || "change"}: ${issue?.message}`);
      }
      if (!(await gate())) return { ok: false, text: m.panelChangeNotAsked() };
      try {
        return await change(panel.id, parsed.data.action, parsed.data.value);
      } catch (caught) {
        return { ok: false, text: caught instanceof Error ? caught.message : String(caught) };
      }
    },
  };
}

/** The host's answer to a frame's `settings.change`: the value carries the call's arguments. */
export function frameSettingsAction(
  settings: PanelSettingChanges,
): (value: unknown) => Promise<PanelMoveResult> {
  return (value) => {
    const arg = (value ?? {}) as { action?: unknown; value?: unknown };
    return settings.change(arg.action as never, arg.value as Record<string, unknown>);
  };
}

/**
 * The granted settings a panel may change in this window (docs/ui-plugins.md,
 * "Changing settings"): every one in the window of the first mate's computer.
 * In a window of another computer, none while the first mate there does not
 * take the change from a view (`panelSettings`, the
 * `panel-settings-from-a-view` contract change) or this window may only read
 * (`readOnly`); otherwise the settings that live with the first mate and this
 * window's own, never those that stay with the first mate's computer. A
 * contact drop keeps them: the grant is in the frame's config, so dropping it
 * would rebuild the page on every drop and return, and a press meanwhile
 * answers with the wait words instead (`changeFrom`).
 */
export function viewPanelChanges(
  thisMac: ThisMac | null,
  granted: readonly string[],
): readonly string[] {
  if (!isView(thisMac)) return granted;
  if (thisMac.panelSettings !== true || thisMac.readOnly !== null) return [];
  return granted.filter((action) => panelChangePlace(action) !== "home");
}
