import type { Card } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import { said, saidMark } from "@shared/i18n/said";
import type { CaptainAction } from "@shared/requiredActions";
import { stepWaits } from "../tasks/stepWaits";
import type { TaskService } from "../tasks/taskService";
import { escapeCardText } from "./cardText";

/**
 * Where each requirement came from and who corrected its words, as the card
 * says it on every view (docs/required-actions.md, "Correcting the words"):
 * the source task's name for its filing. Absent, the card says neither.
 */
export type RequiredActionProvenance = {
  filedFrom: (sourceId: string) => string;
  /** The open work that waits on the step, by title: a plan's later parts (docs/required-actions.md, "A plan's steps"). */
  waitingOn?: (taskId: string) => string[];
  /**
   * How the step's tag wait ended (docs/required-actions.md, "A step's waits"): the tag found
   * holding the work it waited for, or the titles of the waits no tag will hold.
   */
  waitEnded?: (taskId: string) => { tag?: string; unmerged?: string[] };
};

export function requiredActionProvenance(
  tasks: Pick<TaskService, "get" | "graph">,
): RequiredActionProvenance {
  return {
    filedFrom: (sourceId) => tasks.get(sourceId)?.key || sourceId,
    waitingOn: (taskId) => tasks.graph.liveWaiters(taskId).map((waiter) => waiter.title),
    waitEnded: (taskId) => {
      const waits = stepWaits(tasks.graph, tasks.get(taskId));
      return {
        ...(waits.tag ? { tag: waits.tag } : {}),
        ...(waits.unmerged ? { unmerged: waits.unmerged.map((wait) => wait.title) } : {}),
      };
    },
  };
}

/** Instructions stay inert; completion and deferral alone carry host lifecycle effects. */
export function requiredActionCard(
  taskId: string,
  action: CaptainAction,
  now: number,
  provenance?: RequiredActionProvenance,
): Card {
  const requirements = action.requirements;
  const first = requirements[0];
  if (!first) throw new Error("A required action has no requirements.");
  const e = escapeCardText;
  const manual = requirements.every((entry) => entry.action.completion.kind === "manual");
  const site = crewBrowserSite(action);
  const ended = provenance?.waitEnded?.(taskId);
  return {
    id: action.cardId,
    taskId,
    author: "firstmate",
    priority: 40,
    title: first.action.title,
    meta: "Waiting on you",
    status: "ready",
    createdAt: now,
    body:
      (ended?.tag
        ? `<p>${saidMark(said("cardRequiredActionTagFound", { tag: ended.tag }))}</p>`
        : "") +
      (ended?.unmerged ?? [])
        .map(
          (title) => `<p>${saidMark(said("cardRequiredActionNothingMerged", { task: title }))}</p>`,
        )
        .join("") +
      requirements
        .map(
          ({ action: entry, source, corrections }) =>
            `<section><p>${e(entry.consequence)}</p>${entry.whyOnlyYou ? saidMark(said("cardWhyOnlyYou", { reason: entry.whyOnlyYou }), "p") : ""}<p>On ${e(entry.target)}</p><ol>${entry.instructions.map((instruction) => `<li>${e(instruction)}</li>`).join("")}</ol><p>Complete when: ${e(entry.criterion)}</p>${provenance ? provenanceLines(provenance.filedFrom(source), corrections ?? []) : ""}</section>`,
        )
        .join("") +
      (provenance?.waitingOn?.(taskId) ?? [])
        .map((title) => `<p>${saidMark(said("cardRequiredActionWaits", { task: title }))}</p>`)
        .join("") +
      "<p>If this fails, paste the output below and choose It failed.</p>" +
      (manual
        ? "<p>Your confirmation runs nothing.</p>"
        : "<p>Your first mate will check a fresh connection from this computer. Opening Settings does not complete this action.</p>"),
    actions: [
      {
        id: "defer",
        label: "Not now",
        variant: "secondary",
        effect: { kind: "host", op: "defer-required-action", arg: taskId },
      },
      { id: "failed", label: "It failed", variant: "secondary" },
      // Like It failed, a choice with no effect: it reaches the first mate in
      // the card's thread, which starts the task that does the step
      // (docs/required-actions.md, "A step on a website").
      ...(site
        ? [
            {
              id: REQUIRED_ACTION_CREW_BROWSER,
              label: site.label,
              variant: "secondary" as const,
            },
          ]
        : []),
      ...(manual
        ? [
            {
              id: "confirm",
              label:
                first.action.completion.kind === "manual"
                  ? first.action.completion.label
                  : "I completed it",
              default: true,
              variant: "primary" as const,
              effect: {
                kind: "host" as const,
                op: "confirm-required-action" as const,
                arg: `${taskId}:${action.generation}`,
              },
            },
          ]
        : [
            {
              id: "devices",
              label: "Open Devices",
              default: true,
              variant: "primary" as const,
              effect: { kind: "open" as const, target: "devices" as const },
            },
          ]),
    ],
  };
}

export const REQUIRED_ACTION_CREW_BROWSER = "crew-browser";

/**
 * The website a step the captain confirms is done on, with the label of its
 * card's choice handing it to a task's browser: absent for a step on no
 * website, or one a device's version confirms.
 */
export function crewBrowserSite(
  action: CaptainAction | undefined,
): { site: string; label: string } | undefined {
  if (!action?.requirements.every((entry) => entry.action.completion.kind === "manual"))
    return undefined;
  const site = action.requirements.find((entry) => entry.action.site)?.action.site;
  return site ? { site, label: m.cardRequiredActionCrewBrowser() } : undefined;
}

function provenanceLines(
  filedFrom: string,
  corrections: NonNullable<CaptainAction["requirements"][number]["corrections"]>,
): string {
  const e = escapeCardText;
  const lines = [
    `Filed from ${e(filedFrom)}`,
    ...corrections.map(
      (correction) => `Corrected by ${e(correction.label)}: ${e(correction.reason)}`,
    ),
  ];
  return `<p class="inf-muted" data-inf-provenance>${lines.join("<br>")}</p>`;
}
