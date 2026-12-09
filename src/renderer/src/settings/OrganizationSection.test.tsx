import * as m from "@shared/i18n/messages.generated";
import { type PolicySourceOf, policyOf } from "@shared/managedPolicy";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LIST_RULES } from "../../../../tests/fixtures/policyListRules";
import { PolicyKeyRows, PolicySourceRows } from "./OrganizationSection";

/**
 * Settings' rows Set by your organization for list keys (docs/managed-policy.md,
 * "In Settings", from the approved enterprise plan's policy lists part):
 * a list is a read-only row saying what it allows only or blocks and which
 * sources set it, an unreadable source is named, and an item the key does
 * not know gets a row naming its source. No shipped key is a list yet, so
 * the rows draw `LIST_RULES`.
 */

type Source = PolicySourceOf<typeof LIST_RULES>;

const WORDS = {
  disableBrowser: { title: () => "Task browsers", off: () => "Off." },
  allowRemoteAccess: { title: () => "Remote access" },
  blockedSites: { title: () => "Blocked sites" },
};

const FILE = "/Library/Application Support/Infinitary/managed-policy.json";
const DROP_IN = "/Library/Application Support/Infinitary/managed-policy.d/20-team.json";

function source(location: string, values: Source["values"], more: Partial<Source> = {}): Source {
  return {
    kind: location === FILE ? "file" : "drop-in",
    location,
    state: "read",
    values,
    unknownKeys: [],
    unknownValues: [],
    ...more,
  };
}

function render(sources: Source[]) {
  const policy = policyOf(sources, LIST_RULES);
  return renderToStaticMarkup(
    <>
      <PolicyKeyRows policy={policy} rules={LIST_RULES} words={WORDS} />
      <PolicySourceRows policy={policy} />
    </>,
  );
}

/** Each row's id and its text, in order: the rows are siblings, so each runs to the next. */
function rows(markup: string): [string, string][] {
  return markup
    .split('data-setting="')
    .slice(1)
    .map((row) => [
      row.slice(0, row.indexOf('"')),
      row
        .slice(row.indexOf(">") + 1)
        .replace(/<[^>]+>/g, "")
        // The next row's opening tag, cut at its attribute.
        .replace(/<[^>]*$/, "")
        .replaceAll("&#x27;", "'")
        .replaceAll("&amp;", "&"),
    ]);
}

describe("the rows Set by your organization for list keys", () => {
  it("draws what an allow list allows only and what a block list blocks, from the sources behind each", () => {
    const markup = render([
      source(FILE, {
        allowRemoteAccess: ["phones", "work-computers"],
        blockedSites: ["ads.example.com"],
      }),
      source(DROP_IN, {
        allowRemoteAccess: ["work-computers"],
        blockedSites: ["*.tracker.example"],
      }),
    ]);
    expect(rows(markup)).toEqual([
      [
        "policy-allowRemoteAccess",
        `Remote access${m.settingsPolicyListAllowedOnly({ items: "work-computers" })}${m.settingsPolicyFrom({ sources: `${FILE}, ${DROP_IN}` })}`,
      ],
      [
        "policy-blockedSites",
        `Blocked sites${m.settingsPolicyListBlocked({ items: "*.tracker.example, ads.example.com" })}${m.settingsPolicyFrom({ sources: `${FILE}, ${DROP_IN}` })}`,
      ],
    ]);
    // Read-only: nothing to press, type or switch.
    expect(markup).not.toMatch(/<(input|button|select)\b|role="switch"|tabindex/);
  });

  it("draws an allow list an unreadable source emptied, and names that source", () => {
    const markup = render([
      source(FILE, { allowRemoteAccess: ["phones"] }),
      source(DROP_IN, {}, { state: "unreadable" }),
    ]);
    expect(rows(markup)).toEqual([
      [
        "policy-disableBrowser",
        `Task browsersOff.${m.settingsPolicyFrom({ sources: DROP_IN })}${m.settingsPolicyOff()}`,
      ],
      [
        "policy-allowRemoteAccess",
        `Remote access${m.settingsPolicyListAllowedNone()}${m.settingsPolicyFrom({ sources: `${FILE}, ${DROP_IN}` })}`,
      ],
      [
        "policy-unreadable",
        `${m.settingsPolicyUnreadable()}${m.settingsPolicyUnreadableDescription()}${DROP_IN}`,
      ],
    ]);
  });

  it("names the source of a list item the key does not know", () => {
    const markup = render([
      source(
        FILE,
        { allowRemoteAccess: ["phones"] },
        { unknownValues: [{ key: "allowRemoteAccess", value: "tablets" }] },
      ),
    ]);
    expect(rows(markup).at(-1)).toEqual([
      "policy-unknown-values",
      `${m.settingsPolicyUnknownValues()}${m.settingsPolicyUnknownValuesDescription({ values: "allowRemoteAccess: tablets" })}${FILE}`,
    ]);
  });

  it("draws no row for a list no source names", () => {
    expect(rows(render([source(FILE, { disableBrowser: false })])).map(([id]) => id)).toEqual([
      "policy-disableBrowser",
    ]);
  });
});
