import * as m from "@shared/i18n/messages.generated";
import {
  type ManagedPolicy,
  type ManagedPolicyKey,
  type ManagedPolicyOf,
  POLICY_KEY_RULES,
  type PolicyKeyRule,
  type PolicyRules,
  setBy,
} from "@shared/managedPolicy";
import type { UsageReporting } from "@shared/usage";
import { type ReactNode, useEffect, useState } from "react";
import { appReadExecutor } from "../plugins/reads/appExecutor";
import { policySourceWords, useManagedPolicy } from "./policyLock";
import { ROW_GAP, SECTION_GAP, SETTINGS_QUIET_TEXT, SectionLabel, SettingRow } from "./settingRows";

/**
 * Settings -> General's rows Set by your organization (docs/managed-policy.md,
 * "In Settings"): what the first mate's computer's administrator policy turns
 * off or limits, and from where. Shown only on a computer some source manages, as
 * read-only rows with no switch (the captain's answer "person-switch":
 * managed computers only); a person changes nothing here. A computer whose
 * organization's managed Claude Code settings name a collector also has a
 * row naming its host, where usage and errors go (docs/usage-report.md).
 */

/** A row's source line; `mono` for a bare path, never for words a person reads. */
function Detail({ children, mono = false }: { children: ReactNode; mono?: boolean }) {
  return (
    <div
      data-policy-source=""
      style={{
        fontSize: "var(--text-sm)",
        color: SETTINGS_QUIET_TEXT,
        overflowWrap: "anywhere",
        ...(mono ? { fontFamily: "var(--font-mono)" } : {}),
      }}
    >
      {children}
    </div>
  );
}

/**
 * A key's words in its rows: a switch also says what it turns off, and
 * `limits` marks a switch that narrows its part rather than turning it off,
 * so its row says Limited.
 */
export type PolicyKeyWords<R extends PolicyKeyRule> = R extends { kind: "switch" }
  ? { title: () => string; off: () => string; limits?: boolean }
  : { title: () => string };

const KEY_WORDS: {
  [K in ManagedPolicyKey]: PolicyKeyWords<(typeof POLICY_KEY_RULES)[K]>;
} = {
  disableBrowser: { title: m.settingsPolicyBrowser, off: m.settingsPolicyBrowserOff },
  disableRemoteAccess: { title: m.settingsPolicyRemote, off: m.settingsPolicyRemoteOff },
  restrictLoopbackMcp: {
    title: m.settingsPolicyLoopbackMcp,
    off: m.settingsPolicyLoopbackMcpLimited,
    limits: true,
  },
  disableDiagnostics: { title: m.settingsPolicyDiagnostics, off: m.settingsPolicyDiagnosticsOff },
  disableUsageConnection: {
    title: m.settingsPolicyUsageConnection,
    off: m.settingsPolicyUsageConnectionOff,
  },
  disablePersonalResources: { title: m.settingsPolicyPersonal, off: m.settingsPolicyPersonalOff },
  disableClaudePluginSkills: {
    title: m.settingsPolicyPluginSkills,
    off: m.settingsPolicyPluginSkillsOff,
  },
  disableRepositorySkills: {
    title: m.settingsPolicyRepositorySkills,
    off: m.settingsPolicyRepositorySkillsOff,
  },
  disableBuiltInBrowserEngine: {
    title: m.settingsPolicyBrowserEngine,
    off: m.settingsPolicyBrowserEngineOff,
  },
};

/** What a list comes to, in words: what it allows only, that it allows nothing, or what it blocks. */
function listWords(kind: "allow" | "block", items: readonly string[]): string {
  if (kind === "block")
    return items.length === 0
      ? m.settingsPolicyListBlockedNone()
      : m.settingsPolicyListBlocked({ items: items.join(", ") });
  return items.length === 0
    ? m.settingsPolicyListAllowedNone()
    : m.settingsPolicyListAllowedOnly({ items: items.join(", ") });
}

/**
 * One read-only row per key a source names, by the key's kind: a switch
 * says whether it turned its part off, and a list what it allows or blocks.
 * Each names the sources behind it (`setBy`). A key no source names gets a
 * row only where an unreadable source turned it on or emptied it.
 */
export function PolicyKeyRows<T extends PolicyRules>({
  policy,
  rules,
  words,
}: {
  policy: ManagedPolicyOf<T>;
  rules: T;
  words: { [K in keyof T]: PolicyKeyWords<T[K]> };
}) {
  const effective = policy.effective as Record<string, boolean | string[] | null>;
  return Object.entries(rules).map(([key, rule]) => {
    const value = effective[key];
    const named = policy.sources.some(
      (source) => (source.values as Record<string, unknown>)[key] !== undefined,
    );
    if (!named && !(rule.kind === "switch" ? value : rule.kind === "allow" && value !== null))
      return null;
    const keyWords = words[key as keyof T] as {
      title: () => string;
      off?: () => string;
      limits?: boolean;
    };
    const on = rule.kind === "switch" && value === true;
    const behind =
      rule.kind !== "switch" || on
        ? setBy(policy, key as keyof T & string, rules)
        : policy.sources.filter(
            (source) => (source.values as Record<string, unknown>)[key] !== undefined,
          );
    return (
      <SettingRow
        key={key}
        id={`policy-${key}`}
        title={keyWords.title()}
        description={
          rule.kind === "switch"
            ? on
              ? keyWords.off?.()
              : m.settingsPolicyAllowed()
            : listWords(rule.kind, Array.isArray(value) ? value : [])
        }
        detail={
          <Detail>
            {m.settingsPolicyFrom({ sources: behind.map(policySourceWords).join(", ") })}
          </Detail>
        }
        control={
          rule.kind === "switch" ? (
            <span
              data-policy-value={on ? (keyWords.limits ? "limited" : "off") : "allowed"}
              style={{ fontSize: "var(--text-sm)", color: "var(--fg-2)", whiteSpace: "nowrap" }}
            >
              {on
                ? keyWords.limits
                  ? m.settingsPolicyLimited()
                  : m.settingsPolicyOff()
                : m.settingsPolicyOn()}
            </span>
          ) : null
        }
      />
    );
  });
}

/** The rows that name a source rather than a key: unreadable, unknown keys, unknown list items. */
export function PolicySourceRows<T extends PolicyRules>({
  policy,
}: {
  policy: ManagedPolicyOf<T>;
}) {
  return (
    <>
      {policy.sources
        .filter((source) => source.state === "unreadable")
        .map((source) => (
          <SettingRow
            key={`unreadable-${source.location}`}
            id="policy-unreadable"
            title={m.settingsPolicyUnreadable()}
            description={m.settingsPolicyUnreadableDescription()}
            detail={<Detail mono>{source.location}</Detail>}
            control={null}
          />
        ))}
      {policy.sources
        .filter((source) => source.unknownKeys.length > 0)
        .map((source) => (
          <SettingRow
            key={`unknown-${source.location}`}
            id="policy-unknown"
            title={m.settingsPolicyUnknown()}
            description={m.settingsPolicyUnknownDescription({
              keys: source.unknownKeys.join(", "),
            })}
            detail={<Detail mono>{source.location}</Detail>}
            control={null}
          />
        ))}
      {policy.sources
        .filter((source) => source.unknownValues.length > 0)
        .map((source) => (
          <SettingRow
            key={`unknown-values-${source.location}`}
            id="policy-unknown-values"
            title={m.settingsPolicyUnknownValues()}
            description={m.settingsPolicyUnknownValuesDescription({
              values: source.unknownValues.map(({ key, value }) => `${key}: ${value}`).join(", "),
            })}
            detail={<Detail mono>{source.location}</Detail>}
            control={null}
          />
        ))}
    </>
  );
}

export function OrganizationSection() {
  const policy = useManagedPolicy();
  const [reporting, setReporting] = useState<UsageReporting | null>(null);
  useEffect(
    () =>
      appReadExecutor().subscribe(
        "usage.reporting",
        {},
        {
          onValue: (value) => setReporting(value as UsageReporting),
          // An older home has no such read: no row.
          onError: () => setReporting(null),
        },
      ),
    [],
  );
  return <OrganizationRows policy={policy} reporting={reporting} />;
}

/** The section's rows from what the home last answered; nothing on a computer nobody manages. */
export function OrganizationRows({
  policy,
  reporting,
}: {
  policy: ManagedPolicy | null;
  reporting: UsageReporting | null;
}) {
  const managedHost = reporting?.managed ? reporting.host : null;
  if ((!policy || policy.sources.length === 0) && !managedHost) return null;
  return (
    <section data-policy-section="" style={{ marginTop: SECTION_GAP }}>
      <SectionLabel>{m.settingsPolicyHeading()}</SectionLabel>
      <div
        style={{ fontSize: "var(--text-sm)", color: SETTINGS_QUIET_TEXT, marginBottom: ROW_GAP }}
      >
        {m.settingsPolicyIntro()}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: ROW_GAP }}>
        {managedHost && (
          <SettingRow
            id="policy-reporting"
            title={m.settingsPolicyReporting()}
            description={m.settingsPolicyReportingTo({ host: managedHost })}
            control={null}
          />
        )}
        {policy && <PolicyKeyRows policy={policy} rules={POLICY_KEY_RULES} words={KEY_WORDS} />}
        {policy && <PolicySourceRows policy={policy} />}
      </div>
    </section>
  );
}
