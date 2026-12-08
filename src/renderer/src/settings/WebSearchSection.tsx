import * as m from "@shared/i18n/messages.generated";
import type { WebSearchRow } from "@shared/webSearch";
import { useEffect } from "react";
import { Switch } from "../design";
import { ROW_GAP, SECTION_GAP, SETTINGS_QUIET_TEXT, SectionLabel, SettingRow } from "./settingRows";
import { useDeviceSignIns } from "./useDeviceSignIns";
import { useSettingSave } from "./useSettingSave";

/** Each row's name, what it spends and where its queries go. */
const ROW_WORDS: Record<
  WebSearchRow,
  { name: () => string; uses: () => string; where: () => string }
> = {
  codex: {
    // i18n-exempt: a product's own name
    name: () => "Codex",
    uses: () => m.settingsWebSearchCodexUses(),
    where: () => m.settingsWebSearchCodexWhere(),
  },
  claude: {
    // i18n-exempt: a product's own name
    name: () => "Claude",
    uses: () => m.settingsWebSearchClaudeUses(),
    where: () => m.settingsWebSearchClaudeWhere(),
  },
  exa: {
    name: () => m.settingsWebSearchExaName(),
    uses: () => m.settingsWebSearchExaUses(),
    where: () => m.settingsWebSearchExaWhere(),
  },
};

/**
 * The Web search list (docs/web-search.md): the sources crewmates search
 * with instead of opening a browser, each with a switch. A plan row shows
 * only while its plan is connected here or on a computer that runs work; Exa
 * Free always shows, last. The list is read again whenever those accounts
 * change (`accountsKey` here, `thereKey` on the computers). Saves queue in
 * order, so the switch stays enabled and keeps keyboard focus.
 */
export function WebSearchSection({ accountsKey }: { accountsKey: string }) {
  const save = useSettingSave(() => window.infinitary.settings.getWebSearch());
  const thereKey = useDeviceSignIns()
    .flatMap((device) => device.signIns?.accounts ?? [])
    .map((account) => `${account.providerId}:${account.id}:${account.enabled ? 1 : 0}`)
    .join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the keys are the reason to read again
  useEffect(() => {
    void save.refresh();
  }, [save.refresh, accountsKey, thereKey]);
  const rows = save.value?.rows ?? [];
  return (
    // A section of its own between Models and the rows under it: the board
    // spaces its blocks by a row's gap, so the rest of a section's gap is added here.
    <section
      data-web-search-list=""
      style={{
        display: "flex",
        flexDirection: "column",
        marginBlock: `calc(${SECTION_GAP} - ${ROW_GAP})`,
      }}
    >
      <SectionLabel>{m.settingsWebSearchHeading()}</SectionLabel>
      <p
        style={{
          margin: 0,
          marginBottom: ROW_GAP,
          fontSize: "var(--text-sm)",
          color: SETTINGS_QUIET_TEXT,
        }}
      >
        {m.settingsWebSearchIntro()}
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: ROW_GAP }}>
        {rows.map((row, index) => {
          const words = ROW_WORDS[row.id];
          const name = words.name();
          return (
            <SettingRow
              key={row.id}
              id={`web-search-${row.id}`}
              // One error line, under the last row, so a failed save shows once.
              error={index === rows.length - 1 ? save.error : null}
              title={name}
              description={`${words.uses()} · ${words.where()}`}
              control={
                <Switch
                  aria-label={m.settingsWebSearchAllow({ source: name })}
                  checked={row.allowed}
                  onChange={(allowed) =>
                    void save.save(() =>
                      window.infinitary.settings.setWebSearch(row.id, allowed).catch(() => {
                        throw new Error(m.settingsWebSearchSaveFailed());
                      }),
                    )
                  }
                />
              }
            />
          );
        })}
      </div>
    </section>
  );
}
