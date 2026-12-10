import type { PlacedSpec } from "@shared/work";
import type { ModelSession, SessionSpec } from "../session/session";
import type { PlacedSession } from "./placedSession";

/**
 * What of a session crosses to a computer that runs work (docs/helper.md,
 * "Holding a conversation"): each optional `ModelSession` member the home's
 * proxy (`PlacedSession`) serves, and each `SessionSpec` field the open
 * order carries (`askedSpec`, src/core/placed/placedSpecs.ts), or the listed
 * reason it stays (docs/principles.md, "A rule about what every computer
 * keeps is written once, for every computer"). The build fails on a member
 * or field named nowhere here, so a session ability added at the home either
 * reaches every computer or says why not.
 */

/** The seven reasons a difference between computers stands (docs/principles.md). */
export type ListedReason =
  | "owns"
  | "one-record"
  | "link"
  | "older"
  | "nobody-there"
  | "platform"
  | "captain";

/** A member or field that stays, with its listed reason and why. */
type Stays = { readonly stays: ListedReason; readonly why: string };

/** The members a session may leave out. */
type OptionalMember<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? K : never;
}[keyof T];

/**
 * Each optional `ModelSession` member: `serves` when the proxy serves it
 * there, else why it stays. A member the proxy serves is checked on
 * `PlacedSession` itself (`PlacedSessionCoverage`).
 */
// i18n-exempt: reasons for the build and its readers, never shown to a person
export const PLACED_SESSION_MEMBERS = {
  answersPrompts: "serves",
  promptOverflow: "serves",
  hasUnreadPrompt: "serves",
  promptOrJoin: "serves",
  // The steer order's `first` (`steer-first.md`); an older computer is sent a steer.
  steerFirst: "serves",
  letGoIdle: "serves",
  stopSafely: {
    stays: "owns",
    why: "each computer saves its own crew's turns before its own update (docs/alpha.md, 'Saving work before an update'), so the home never asks another computer's turn to stop safely",
  },
} as const satisfies Record<OptionalMember<ModelSession>, "serves" | Stays>;

/** The open order's own fields beside its spec (`inf:session:open`). */
type OrderField = "task";

/**
 * Each `SessionSpec` field: the open order's fields that carry it there,
 * `home` when only the home reads it to choose and send the order, so
 * nothing of it differs there, or why it stays.
 */
// i18n-exempt: reasons for the build and its readers, never shown to a person
export const PLACED_SPEC_FIELDS = {
  homeSource: { carries: ["homeSource"] },
  machine: { home: "names the computer the order goes to" },
  owner: { carries: ["task"] },
  cwd: {
    stays: "owns",
    why: "a working copy lives on its own computer, which opens the conversation in its own copy of the task",
  },
  binding: { carries: ["binding"] },
  model: { carries: ["model"] },
  speed: { carries: ["speed"] },
  thinking: { carries: ["thinking"] },
  instructions: { carries: ["instructions"] },
  builtins: { home: "the home refuses any but the coding set before it sends (`refuseUnheld`)" },
  fenced: { carries: ["fenced"] },
  providerSearch: { carries: ["providerSearch"] },
  clientSearch: {
    home: "only the app's one-shot search opens with it, and the home refuses a one-shot before it sends (`refuseUnheld`)",
  },
  personalResources: { carries: ["personalResources"] },
  personalRoot: {
    stays: "owns",
    why: "each computer reads its own kept copy of the home's personal set (docs/personal-resources.md)",
  },
  noClaudePluginSkills: { carries: ["noClaudePluginSkills", "personalResources"] },
  noRepositorySkills: { carries: ["noRepositorySkills"] },
  runbookSkills: { carries: ["runbookSkills"] },
  tools: { carries: ["tools"] },
  appCommands: { carries: ["appCommands", "tools"] },
  shape: { carries: ["resume", "reattach", "fresh"] },
  bounds: { carries: ["retries"] },
  compaction: { carries: ["compaction"] },
  approval: { carries: ["approval"] },
  needs: { home: "the home admits a role to a factory with it before anything opens (`admits`)" },
  shell: {
    stays: "owns",
    why: "a shell's commands and commit name are granted by the computer it runs on, from the flags the spec carries",
  },
  browserEligible: { carries: ["browser"] },
  load: { carries: ["load"] },
  stops: { carries: ["stops", "keeps"] },
  callbacks: {
    carries: [
      "browser",
      "integrations",
      "files",
      "secrets",
      "secretUses",
      "secretAsks",
      "secretBrings",
      "tools",
    ],
  },
} as const satisfies {
  readonly [K in keyof SessionSpec]-?:
    | { readonly carries: readonly (keyof PlacedSpec | OrderField)[] }
    | { readonly home: string }
    | Stays;
};

/** Fails the build when `T` names anything: each name is a fault to fix. */
type None<T extends never> = T;

type Served = {
  [K in keyof typeof PLACED_SESSION_MEMBERS]: (typeof PLACED_SESSION_MEMBERS)[K] extends "serves"
    ? K
    : never;
}[keyof typeof PLACED_SESSION_MEMBERS];

/** The members a session must have: a class's methods, never one left optional. */
type RequiredMember<T> = Exclude<keyof T, OptionalMember<T>>;

/**
 * Fails the build when an optional `ModelSession` member is named neither
 * served nor staying, when a member named served is missing from
 * `PlacedSession` or optional there, or when a name is no member
 * (INF-11366's plan, part 3).
 */
export type PlacedSessionCoverage = None<
  | Exclude<OptionalMember<ModelSession>, keyof typeof PLACED_SESSION_MEMBERS>
  | Exclude<keyof typeof PLACED_SESSION_MEMBERS, OptionalMember<ModelSession>>
  | Exclude<Served, RequiredMember<PlacedSession>>
>;

/**
 * Fails the build when a `SessionSpec` field is named neither carried, read
 * only at the home nor staying, when a name is no field, or when a field
 * names an order field that does not exist (INF-11366's plan, part 3).
 */
export type PlacedSpecCoverage = None<
  | Exclude<keyof SessionSpec, keyof typeof PLACED_SPEC_FIELDS>
  | Exclude<keyof typeof PLACED_SPEC_FIELDS, keyof SessionSpec>
>;
