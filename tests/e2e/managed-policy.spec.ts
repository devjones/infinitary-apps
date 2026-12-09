import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { personalResourcesHome } from "./homeFixtures";
import { launchApp } from "./launch";
import { SPAWN_PROMPT_MARKER } from "./mockProvider";
import { seedRunbookCopy } from "./personalFixtures";
import { heroShot, regionShot } from "./pictures";
import { promptInput } from "./prompt";
import { requestToolNames } from "./providerRequest";
import { settingRow, settingsSection } from "./settings";
import { focusOn, pressKey, pressWindowKey } from "./windowKeys";

const PERSONAL_MARKER = "Personal policy tone marker: use short sentences.";
const SKILL_NAME = "personal-policy-rivets";

// The approved enterprise controls plan's policy reader (docs/managed-policy.md):
// an administrator's policy, read from places only an administrator writes,
// where the strictest value of every source wins, a source that is there but
// unreadable turns both switches on and is named (the captain's answer
// "unreadable"), every change applies at once both ways, and Settings ->
// General shows read-only rows only on a managed computer (the captain's
// answer "person-switch": managed-only).

function writePolicy(folder: string, name: string, value: unknown): void {
  writeFileSync(join(folder, name), typeof value === "string" ? value : JSON.stringify(value));
}

function section(page: Page) {
  return settingsSection(page, "general").locator("[data-policy-section]");
}

test("Administrator policy: read-only rows on a managed computer, the strictest source wins, unreadable turns both off, and changes apply both ways", async () => {
  const policyDir = scratchDir("infinitary-policy-");
  const app = await launchApp({ env: { INFINITARY_MANAGED_POLICY_DIR: policyDir } });
  try {
    const { page } = app;
    await pressWindowKey(app.app, ",", ["meta"]);
    await expect(settingsSection(page, "general")).toBeVisible();

    await test.step("a computer with no source shows no organization section", async () => {
      // The section waits on the read; Sharing below it is drawn by then.
      await expect(settingRow(page, "diagnostics")).toBeVisible();
      await expect(section(page)).toHaveCount(0);
      expect(await page.evaluate(() => window.infinitary.policy.get())).toEqual({
        sources: [],
        effective: {
          disableBrowser: false,
          disableRemoteAccess: false,
          restrictLoopbackMcp: false,
          disableDiagnostics: false,
          disableUsageConnection: false,
          disablePersonalResources: false,
          disableClaudePluginSkills: false,
          disableRepositorySkills: false,
          disableBuiltInBrowserEngine: false,
        },
      });
    });

    const file = join(policyDir, "managed-policy.json");
    await test.step("a policy file turns both off, named as the source, with no switch", async () => {
      writePolicy(policyDir, "managed-policy.json", {
        disableBrowser: true,
        disableRemoteAccess: true,
      });
      await expect(section(page)).toBeVisible();
      await expect(section(page)).toContainText(m.settingsPolicyHeading());
      for (const key of ["disableBrowser", "disableRemoteAccess"]) {
        const row = settingRow(page, `policy-${key}`);
        await expect(row.locator("[data-policy-value]")).toHaveAttribute(
          "data-policy-value",
          "off",
        );
        await expect(row.locator("[data-policy-source]")).toHaveText(
          m.settingsPolicyFrom({ sources: file }),
        );
      }
      await expect(
        section(page).locator('input, button, select, [role="switch"], [tabindex]'),
      ).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("managed-rows.png") });
    });

    await test.step("removing a key brings its part back without a restart", async () => {
      writePolicy(policyDir, "managed-policy.json", { disableRemoteAccess: true });
      await expect(settingRow(page, "policy-disableBrowser")).toHaveCount(0);
      await expect(
        settingRow(page, "policy-disableRemoteAccess").locator("[data-policy-value]"),
      ).toHaveAttribute("data-policy-value", "off");
    });

    await test.step("deleting the file leaves the computer unmanaged", async () => {
      rmSync(file);
      await expect(section(page)).toHaveCount(0);
    });

    await test.step("writing it again turns both off again", async () => {
      writePolicy(policyDir, "managed-policy.json", {
        disableBrowser: true,
        disableRemoteAccess: true,
      });
      await expect(settingRow(page, "policy-disableBrowser")).toBeVisible();
      await expect(settingRow(page, "policy-disableRemoteAccess")).toBeVisible();
    });

    await test.step("a drop-in cannot loosen the file, and its unknown key is listed, not applied", async () => {
      writePolicy(policyDir, "managed-policy.json", { disableBrowser: true });
      const dropIn = join(policyDir, "managed-policy.d");
      mkdirSync(dropIn);
      // An unknown key holding a list, as a later version's allow list would,
      // is listed like any unknown key and leaves the source readable.
      writePolicy(dropIn, "20-team.json", {
        disableBrowser: false,
        allowTelemetry: true,
        allowRemoteAccess: ["phones"],
      });
      const unknown = settingRow(page, "policy-unknown");
      await expect(unknown).toContainText(
        m.settingsPolicyUnknownDescription({ keys: "allowTelemetry, allowRemoteAccess" }),
      );
      await expect(settingRow(page, "policy-unreadable")).toHaveCount(0);
      await expect(unknown.locator("[data-policy-source]")).toHaveText(
        join(dropIn, "20-team.json"),
      );
      const browser = settingRow(page, "policy-disableBrowser");
      await expect(browser.locator("[data-policy-value]")).toHaveAttribute(
        "data-policy-value",
        "off",
      );
      // The drop-in names the key too, but only the file turned it off.
      await expect(browser.locator("[data-policy-source]")).toHaveText(
        m.settingsPolicyFrom({ sources: file }),
      );
      await expect(settingRow(page, "policy-disableRemoteAccess")).toHaveCount(0);
      expect((await page.evaluate(() => window.infinitary.policy.get())).effective).toEqual({
        disableBrowser: true,
        disableRemoteAccess: false,
        restrictLoopbackMcp: false,
        disableDiagnostics: false,
        disableUsageConnection: false,
        disablePersonalResources: false,
        disableClaudePluginSkills: false,
        disableRepositorySkills: false,
        disableBuiltInBrowserEngine: false,
      });
      rmSync(dropIn, { recursive: true });
      await expect(unknown).toHaveCount(0);
    });

    await test.step("a file that is not JSON turns all three off and is named", async () => {
      writePolicy(policyDir, "managed-policy.json", "{ disableBrowser: true");
      const unreadable = settingRow(page, "policy-unreadable");
      await expect(unreadable.locator("[data-policy-source]")).toHaveText(file);
      for (const key of ["disableBrowser", "disableRemoteAccess", "disableBuiltInBrowserEngine"])
        await expect(
          settingRow(page, `policy-${key}`).locator("[data-policy-value]"),
        ).toHaveAttribute("data-policy-value", "off");
      await page.screenshot({ path: test.info().outputPath("unreadable-json.png") });
    });

    await test.step("a known key that is not a boolean turns all three off too", async () => {
      writePolicy(policyDir, "managed-policy.json", { disableBrowser: "yes" });
      await expect
        .poll(async () => (await page.evaluate(() => window.infinitary.policy.get())).sources)
        .toEqual([
          {
            kind: "file",
            location: file,
            state: "unreadable",
            values: {},
            unknownKeys: [],
            unknownValues: [],
          },
        ]);
      await expect(settingRow(page, "policy-unreadable")).toBeVisible();
      for (const key of ["disableBrowser", "disableRemoteAccess", "disableBuiltInBrowserEngine"])
        await expect(
          settingRow(page, `policy-${key}`).locator("[data-policy-value]"),
        ).toHaveAttribute("data-policy-value", "off");
    });

    await test.step("fixing the file applies at once", async () => {
      writePolicy(policyDir, "managed-policy.json", { disableBrowser: false });
      await expect(settingRow(page, "policy-unreadable")).toHaveCount(0);
      const browser = settingRow(page, "policy-disableBrowser");
      await expect(browser.locator("[data-policy-value]")).toHaveAttribute(
        "data-policy-value",
        "allowed",
      );
      await expect(settingRow(page, "policy-disableRemoteAccess")).toHaveCount(0);
    });
  } finally {
    await app.close();
  }
});

// The approved plan for organizations adopting the app (docs/managed-policy.md):
// under disablePersonalResources, Settings > Intelligence shows Global
// instructions and skills off and read-only with the organization's line,
// Settings > Runbooks says why a personal runbook stopped and serves the
// built-in its copy replaced, a new crewmate gets none of the person's own
// instructions or skills, and the switch is refused until the policy lifts.
test("Administrator policy: turning off personal resources holds the switch, the runbooks and the crew", async () => {
  const policyDir = scratchDir("infinitary-policy-personal-");
  const app = await launchApp({
    env: { INFINITARY_MANAGED_POLICY_DIR: policyDir },
    withMockProvider: true,
    prepareHome: personalResourcesHome(PERSONAL_MARKER, SKILL_NAME),
  });
  try {
    const { page, userDataDir } = app;
    const crewRequests = () =>
      app.mockProvider
        ?.requestBodies()
        .filter((body) => requestToolNames(body).includes("report")) ?? [];
    seedRunbookCopy(userDataDir, "sequences", "my-workflows", "My workflows");
    await page.evaluate(() => window.infinitary.settings.setRunbook("my-workflows", true));
    await page.evaluate(() => window.infinitary.settings.setPersonalResources(true));
    writePolicy(policyDir, "managed-policy.json", { disablePersonalResources: true });
    const policyFile = join(policyDir, "managed-policy.json");
    await expect
      .poll(async () => (await page.evaluate(() => window.infinitary.policy.get())).effective)
      .toMatchObject({ disablePersonalResources: true });

    await test.step("Settings > Intelligence shows Off in place of the switch, naming the policy that set it", async () => {
      await pressWindowKey(app.app, ",", ["meta"]);
      const intelligence = page.locator('[role="tab"][id$="-tab-subscriptions"]');
      await focusOn(intelligence);
      await pressKey(intelligence, "Enter");
      const row = settingRow(page, "personal-resources");
      await expect(row.locator("[data-policy-locked-value]")).toHaveText(m.settingsPolicyOff());
      await expect(row.locator('[data-policy-locked="disablePersonalResources"]')).toHaveText(
        m.settingsPolicyLockedFrom({ sources: policyFile }),
      );
      await expect(row.getByRole("switch")).toHaveCount(0);
      await regionShot(row, test.info().outputPath("personal-resources-off.png"));
      await heroShot(app.app, page, {
        region: row,
        name: "policy-skill-switches",
        dir: test.info().outputPath("hero"),
      });
      await expect(
        page.evaluate(() => window.infinitary.settings.setPersonalResources(true)),
      ).rejects.toThrow(m.settingsPersonalResourcesPolicyRefused());
    });

    await test.step("Settings > Runbooks says why the copy is not used and serves the built-in", async () => {
      await page.getByRole("tab", { name: "Runbooks", exact: true }).click();
      const row = settingRow(page, "runbook-my-workflows");
      await expect(row.locator("[data-policy-line]")).toContainText(
        m.settingsRunbooksPersonalPolicy(),
      );
      await expect(row.locator("[data-policy-locked-value]")).toHaveText(m.settingsPolicyOff());
      await expect(row.locator('[data-policy-locked="disablePersonalResources"]')).toHaveText(
        m.settingsPolicyLockedFrom({ sources: policyFile }),
      );
      await expect(row.getByRole("switch")).toHaveCount(0);
      await expect(settingRow(page, "runbook-sequences").getByRole("switch")).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await regionShot(
        page.locator('[data-runbooks-group="yours"]'),
        test.info().outputPath("runbooks-personal-off.png"),
      );
    });

    await test.step("Settings > General names the key", async () => {
      await page.getByRole("tab", { name: "General", exact: true }).click();
      await expect(
        settingRow(page, "policy-disablePersonalResources").locator("[data-policy-value]"),
      ).toHaveAttribute("data-policy-value", "off");
      await page.keyboard.press("Escape");
    });

    await test.step("a new crewmate gets none of the person's own instructions or skills", async () => {
      const field = promptInput(page);
      await field.fill(`${SPAWN_PROMPT_MARKER} Policy crew example`);
      await pressKey(field, "Enter");
      await expect.poll(() => crewRequests().length).toBeGreaterThan(0);
      expect(
        crewRequests().every(
          (body) => !body.includes(PERSONAL_MARKER) && !body.includes(SKILL_NAME),
        ),
      ).toBe(true);
    });

    await test.step("lifting the policy brings back the saved switch", async () => {
      rmSync(join(policyDir, "managed-policy.json"));
      await pressWindowKey(app.app, ",", ["meta"]);
      const intelligence = page.locator('[role="tab"][id$="-tab-subscriptions"]');
      await focusOn(intelligence);
      await pressKey(intelligence, "Enter");
      const toggle = settingRow(page, "personal-resources").getByRole("switch");
      await expect(toggle).toBeChecked();
      await expect(toggle).toBeEnabled();
    });
  } finally {
    await app.close();
  }
});
