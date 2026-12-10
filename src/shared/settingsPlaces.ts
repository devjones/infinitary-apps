import { FONT_SLOTS } from "./fonts";
import * as m from "./i18n/messages.generated.ts";
import { INBOX_WORDS } from "./integrations";
import { SETTINGS_SECTION_NAMES } from "./showActions";
import { UPDATE_WORDS } from "./updateWords";

/**
 * One place in Settings a card's button, the first mate's `show-settings` or
 * a panel's `point.openSettings` can land on (docs/card-authoring.md,
 * "Actions and effects"; primitives/app-actions.md, "Pointing"): a built-in
 * section's id, the row's own id - the `data-setting` its `SettingRow`
 * draws, or the box that holds the setting - and the title Settings shows
 * it under, in the window's language.
 */
export type SettingsPlace = {
  section: keyof typeof SETTINGS_SECTION_NAMES;
  item: string;
  title: () => string;
};

const FONT_ROW_PREFIX = "font-";

// A null family has no individually named places; the section owns any arrivals.
export const SETTINGS_ROW_FAMILIES: Readonly<Record<string, readonly string[] | null>> = {
  [FONT_ROW_PREFIX]: FONT_SLOTS,
  "policy-": null,
  "runbook-": null,
  "web-search-": null,
};

// These hooks do not accept a generic arrival: the section owns it or the row only reports state.
export const SETTINGS_ROWS_WITHOUT_PLACES = [
  "delete-outside-data",
  "device-address",
  "home-update",
  "policy-address",
  "policy-reporting",
  "policy-unknown",
  "policy-unknown-values",
  "policy-unreadable",
  "project-accounts",
] as const;

const FONT_TITLES = {
  app: m.settingsFontApp,
  reading: m.settingsFontReading,
  code: m.settingsFontCode,
} satisfies Record<(typeof FONT_SLOTS)[number], () => string>;

/**
 * Every Settings row a place can name, in each section's order. A row that
 * only reports a state (an unreadable policy, a computer's pending update),
 * one per project or computer, and a row whose title depends on what is
 * kept are left out: those are opened by the section's own item, such as a
 * project's id, or not at all.
 */
export const SETTINGS_PLACES: readonly SettingsPlace[] = [
  { section: "general", item: "stop-command", title: m.settingsCommandStopTitle },
  { section: "general", item: "start-at-login", title: m.settingsGeneralStartAtLogin },
  { section: "general", item: "show-in-dock", title: m.settingsGeneralShowInDock },
  { section: "general", item: "notifications", title: m.settingsGeneralNotify },
  { section: "general", item: "crew-actions", title: m.settingsCrewActions },
  { section: "general", item: "dictation", title: m.settingsGeneralDictation },
  { section: "general", item: "your-panels", title: m.settingsGeneralYourPanels },
  { section: "general", item: "kept-working-files", title: m.settingsGeneralKeptFiles },
  { section: "general", item: "purge-task-data", title: m.settingsGeneralPurge },
  { section: "general", item: "reset-infinitary", title: m.settingsGeneralReset },
  { section: "general", item: "firstmate-model", title: m.settingsGeneralFirstMateModel },
  { section: "general", item: "claude-policy-crew", title: m.settingsClaudePolicyCrew },
  {
    section: "general",
    item: "claude-policy-first-mate",
    title: m.settingsClaudePolicyFirstMate,
  },
  { section: "general", item: "diagnostics", title: m.settingsSharingDiagnostics },
  { section: "general", item: "contribution", title: m.settingsSharingContribution },
  { section: "general", item: "local-seat", title: m.settingsLocalSeatRun },
  { section: "general", item: "local-seat-url", title: m.settingsLocalSeatEndpoint },
  { section: "general", item: "local-seat-model", title: m.settingsLocalSeatModel },
  { section: "general", item: "version", title: m.settingsVersionTitle },
  { section: "general", item: "update-channel", title: () => UPDATE_WORDS.channel },
  { section: "appearance", item: "language", title: m.settingsLanguage },
  { section: "appearance", item: "size", title: m.settingsAppearanceSize },
  { section: "appearance", item: "default-card-size", title: m.settingsAppearanceCardSize },
  {
    section: "appearance",
    item: "keep-cards-maximized",
    title: m.settingsAppearanceKeepMaximized,
  },
  { section: "appearance", item: "side-by-side-views", title: m.settingsAppearanceSideBySide },
  { section: "appearance", item: "crew-model-names", title: m.settingsAppearanceCrewModelNames },
  { section: "appearance", item: "crew-grouping", title: m.settingsAppearanceCrewGrouping },
  { section: "appearance", item: "window-wash", title: m.settingsAppearanceWash },
  { section: "appearance", item: "theme", title: m.settingsAppearanceTheme },
  ...FONT_SLOTS.map((slot) => ({
    section: "appearance" as const,
    item: `${FONT_ROW_PREFIX}${slot}`,
    title: FONT_TITLES[slot],
  })),
  { section: "appearance", item: "ambient-music", title: m.settingsSoundAmbientMusic },
  { section: "appearance", item: "ambient-style", title: m.settingsSoundStyle },
  { section: "appearance", item: "ambient-own", title: m.settingsSoundOwn },
  { section: "appearance", item: "ambient-volume", title: m.settingsSoundVolume },
  { section: "appearance", item: "ambient-away", title: m.settingsSoundPauseWhenAway },
  { section: "keyboard", item: "keyboard-preset", title: m.settingsKeyboardPreset },
  { section: "keyboard", item: "keyboard-prefix", title: m.settingsKeyboardPrefix },
  { section: "keyboard", item: "keyboard-reminders", title: m.settingsKeyboardReminders },
  { section: "keyboard", item: "keyboard-typing-mark", title: m.settingsKeyboardTypingMark },
  { section: "keyboard", item: "keyboard-card-overlay", title: m.settingsKeyboardCardOverlay },
  {
    section: "subscriptions",
    item: "personal-resources",
    title: m.settingsSubscriptionsPersonalResourcesTitle,
  },
  { section: "subscriptions", item: "cost-limit", title: m.settingsCostLimitTitle },
  { section: "subscriptions", item: "usage-connection", title: m.settingsUsageConnectionTitle },
  { section: "subscriptions", item: "summary-point", title: m.settingsSummaryPointTitle },
  { section: "runbooks", item: "runbooks-folder", title: m.settingsRunbooksFolder },
  // The Infinitary command's box, which Settings titles so and the served words call the inbox.
  { section: "integrations", item: "inbox", title: () => INBOX_WORDS.title },
  { section: "integrations", item: "delete-inbox-notes", title: () => INBOX_WORDS.deleteTitle },
];

/** The place a section and row name, if the list holds it. */
export function settingsPlaceOf(
  section: string | undefined,
  item: string | undefined,
): SettingsPlace | undefined {
  if (!section || !item) return undefined;
  return SETTINGS_PLACES.find((place) => place.section === section && place.item === item);
}

/**
 * Why a card's open effect names no place, in the served words a model
 * reads (English, docs/i18n.md "What stays English"), or null when the
 * section and row are a place: an unknown section names the sections, an
 * unknown row names that section's rows.
 */
export function settingsPlaceRefusal(section: string, item: string | undefined): string | null {
  if (!Object.hasOwn(SETTINGS_SECTION_NAMES, section))
    // i18n-exempt: a refusal served to the model, never shown to a person
    return `section "${section}" names no Settings section: give one of ${Object.keys(SETTINGS_SECTION_NAMES).join(", ")}.`;
  if (item === undefined || settingsPlaceOf(section, item)) return null;
  const rows = SETTINGS_PLACES.filter((place) => place.section === section).map(
    (place) => place.item,
  );
  // i18n-exempt: refusals served to the model, never shown to a person
  return rows.length === 0
    ? `item "${item}" names no row in ${section}: that section has no row to name, so leave item out.`
    : `item "${item}" names no row in ${section}: give one of ${rows.join(", ")}.`;
}
