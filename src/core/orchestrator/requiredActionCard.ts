import type { Card } from "@shared/cards";
import * as m from "@shared/i18n/messages.generated";
import { said, saidMark } from "@shared/i18n/said";
import type { CaptainAction, RequiredAction } from "@shared/requiredActions";
import {
  type RequiredActionTerminal,
  TERMINAL_STEP_OP,
  type TerminalStepPress,
} from "@shared/terminalStep";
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
  /** A computer's name by the id a terminal step names it with; absent, the card shows the id. */
  computerName?: (id: string) => string;
};

export function requiredActionProvenance(
  tasks: Pick<TaskService, "get" | "graph" | "delivery">,
): RequiredActionProvenance {
  return {
    filedFrom: (sourceId) => tasks.get(sourceId)?.key || sourceId,
    waitingOn: (taskId) => tasks.graph.liveWaiters(taskId).map((waiter) => waiter.title),
    computerName: (id) => tasks.delivery.terminalComputers.name(id),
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
  const ranCompletes = requirements.every((entry) => entry.action.completion.kind === "terminal");
  const terminal = terminalOf(action);
  const site = crewBrowserSite(action);
  const name = provenance?.computerName ?? ((id: string) => id);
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
      requirements
        .map(
          ({ action: entry, source, corrections }) =>
            `<section><p>${e(entry.consequence)}</p>${entry.whyOnlyYou ? saidMark(said("cardWhyOnlyYou", { reason: entry.whyOnlyYou }), "p") : ""}<p>On ${e(entry.target)}</p><ol>${entry.instructions.map((instruction) => `<li>${e(instruction)}</li>`).join("")}</ol>${entry.terminal ? terminalBlock(entry.terminal, name) : ""}<p>Complete when: ${e(entry.criterion)}</p>${provenance ? provenanceLines(provenance.filedFrom(source), corrections ?? []) : ""}</section>`,
        )
        .join("") +
      (provenance?.waitingOn?.(taskId) ?? [])
        .map((title) => `<p>${saidMark(said("cardRequiredActionWaits", { task: title }))}</p>`)
        .join("") +
      "<p>If this fails, paste the output below and choose It failed.</p>" +
      (ranCompletes
        ? saidMark(said("cardRequiredActionTerminalCompletes"), "p")
        : manual
          ? "<p>Your confirmation runs nothing.</p>"
          : "<p>Your first mate will check a fresh connection from this computer. Opening Settings does not complete this action.</p>") +
      (terminal ? COPY_SCRIPT : ""),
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
      // Each window drops it unless it stands in front of one of `on`
      // (`terminalStepPress`); the step's own press, not a confirmation.
      ...(terminal
        ? [
            {
              id: REQUIRED_ACTION_TERMINAL,
              label: m.cardRequiredActionTerminalRun(),
              variant: ranCompletes ? ("primary" as const) : ("secondary" as const),
              ...(ranCompletes ? { default: true } : {}),
              effect: {
                kind: "host" as const,
                op: TERMINAL_STEP_OP,
                arg: JSON.stringify({
                  task: taskId,
                  generation: action.generation,
                  on: terminal.on,
                } satisfies TerminalStepPress),
              },
            },
          ]
        : []),
      ...(ranCompletes
        ? []
        : manual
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
export const REQUIRED_ACTION_TERMINAL = "run-in-terminal";

/** The step's terminal command: shared requirements of one step declare the same one. */
export function terminalOf(action: CaptainAction | undefined): RequiredActionTerminal | undefined {
  return action?.requirements.find((entry) => entry.action.terminal)?.action.terminal;
}

/**
 * The command whole, in mono, with Copy, then where Run in Terminal opens it
 * and the folder and version it runs in: every window shows this, so a
 * window that cannot open the terminal still carries the exact text.
 */
function terminalBlock(
  terminal: NonNullable<RequiredAction["terminal"]>,
  name: (id: string) => string,
): string {
  const e = escapeCardText;
  const computers = terminal.on.map(name).join(", ");
  return (
    `<figure data-inf-terminal-command aria-label="${e(terminal.command.split("\n")[0] ?? "")}">` +
    `<pre class="inf-mono">${e(terminal.command)}</pre>` +
    // i18n-exempt: HTML attributes, not words
    saidMark(said("cardNoteCopy"), "button", 'type="button" data-inf-copy') +
    "</figure>" +
    saidMark(said("cardRequiredActionTerminalWhere", { computers }), "p") +
    (terminal.folder
      ? saidMark(said("cardRequiredActionTerminalFolder", { folder: terminal.folder }), "p")
      : "") +
    (terminal.version
      ? saidMark(
          said("cardRequiredActionTerminalVersion", { version: terminal.version }),
          "p",
          'class="inf-mono"',
        )
      : "")
  );
}

/**
 * Copy selects the command's own text and copies the selection: a card's
 * frame has no clipboard permission of its own, and a selection copy needs none.
 */
const COPY_SCRIPT =
  "<script>document.querySelectorAll('[data-inf-terminal-command]').forEach(function(f){var b=f.querySelector('[data-inf-copy]'),p=f.querySelector('pre');if(!b||!p)return;b.addEventListener('click',function(){var r=document.createRange();r.selectNodeContents(p);var s=getSelection();s.removeAllRanges();s.addRange(r);document.execCommand('copy');});});</script>";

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
