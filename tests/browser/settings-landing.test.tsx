import * as m from "@shared/i18n/messages.generated";
import { useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { useShellStore } from "../../src/renderer/src/app/store";
import { Switch } from "../../src/renderer/src/design";
import { SettingRow } from "../../src/renderer/src/settings/settingRows";
import { useSettingsLanding } from "../../src/renderer/src/settings/settingsLanding";
import { shown } from "./devicesTab";

// Outside request #385: a card that asks for one setting opens Settings at
// that row, in view, its control ringed and the row marked until the person
// moves on; a row this window does not draw opens its section with one line
// saying so (the approved plan's part 1, items 3 and 4).

const FILLER = ["start-at-login", "show-in-dock", "crew-actions", "dictation", "your-panels"];

function General({ rows }: { rows: readonly string[] }) {
  const region = useRef<HTMLDivElement>(null);
  const missing = useSettingsLanding("general", region);
  return (
    <div
      ref={region}
      data-settings-section="general"
      style={{ height: 160, overflowY: "auto", display: "grid", gap: 12 }}
    >
      {missing && (
        <p role="status" data-setting-missing={missing.item}>
          {m.settingsPlaceMissing({ setting: missing.title() })}
        </p>
      )}
      {rows.map((id) => (
        <SettingRow
          key={id}
          id={id}
          title={id}
          description="A row of Settings."
          control={<Switch checked={false} aria-label={id} onChange={() => {}} />}
        />
      ))}
    </div>
  );
}

function mountGeneral(rows: readonly string[]) {
  const mount = document.createElement("div");
  const outside = document.createElement("button");
  outside.textContent = "Elsewhere";
  document.body.append(mount, outside);
  const root = createRoot(mount);
  const draw = (next: readonly string[]) => flushSync(() => root.render(<General rows={next} />));
  draw(rows);
  return {
    mount,
    outside,
    draw,
    close: () => {
      root.unmount();
      mount.remove();
      outside.remove();
      useShellStore.setState({ settingsLanding: null });
    },
  };
}

test("a landing scrolls its row into view, rings its control and marks the row until focus moves on", async () => {
  const general = mountGeneral([...FILLER, "notifications"]);
  try {
    const region = await shown('[data-settings-section="general"]');
    const row = await shown('[data-setting="notifications"]');
    // Below the region's fold before the landing.
    expect(row.getBoundingClientRect().top).toBeGreaterThan(region.getBoundingClientRect().bottom);
    useShellStore.setState({ settingsLanding: { section: "general", item: "notifications" } });
    await expect.poll(() => row.getAttribute("data-setting-landed")).toBe("on");
    expect(document.activeElement).toBe(row.querySelector('[role="switch"]'));
    expect(document.activeElement?.matches(":focus-visible")).toBe(true);
    const shownBox = row.getBoundingClientRect();
    const regionBox = region.getBoundingClientRect();
    expect(shownBox.top).toBeGreaterThanOrEqual(regionBox.top);
    expect(shownBox.bottom).toBeLessThanOrEqual(regionBox.bottom);
    expect(useShellStore.getState().settingsLanding).toBeNull();
    // The switch stays the person's own to turn.
    expect(row.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    // Focus moving within the row keeps the mark; moving on takes it away.
    general.outside.focus();
    await expect.poll(() => row.getAttribute("data-setting-landed")).toBeNull();
  } finally {
    general.close();
  }
});

test("a row this window does not draw opens its section with one line naming it, and a row drawn later still lands", async () => {
  const general = mountGeneral(FILLER);
  try {
    await shown('[data-settings-section="general"]');
    useShellStore.setState({ settingsLanding: { section: "general", item: "local-seat" } });
    const line = await shown('[data-setting-missing="local-seat"]');
    expect(line.textContent).toBe(
      "This computer has no “Run your first mate on a local model” setting.",
    );
    expect(general.mount.querySelector("[data-setting-landed]")).toBeNull();
    general.draw([...FILLER, "local-seat"]);
    const row = await shown('[data-setting="local-seat"][data-setting-landed="on"]');
    expect(document.activeElement).toBe(row.querySelector('[role="switch"]'));
    await expect.poll(() => general.mount.querySelector("[data-setting-missing]")).toBeNull();
  } finally {
    general.close();
  }
});

test("a landing on another section waits until that section shows", async () => {
  const general = mountGeneral([...FILLER, "notifications"]);
  try {
    await shown('[data-setting="notifications"]');
    useShellStore.setState({ settingsLanding: { section: "appearance", item: "theme" } });
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    expect(general.mount.querySelector("[data-setting-landed]")).toBeNull();
    expect(useShellStore.getState().settingsLanding).toEqual({
      section: "appearance",
      item: "theme",
    });
  } finally {
    general.close();
  }
});
