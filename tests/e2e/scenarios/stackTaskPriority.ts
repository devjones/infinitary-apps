import type { Scenario } from "../mockProvider";
import { answering, lookUpTask, sinceLastUser } from "../providerRequest";

/**
 * The captain asks the first mate to make one task urgent; the mock first
 * mate follows the served tool contract by script: it looks the task up and
 * sets its priority to 0 with update_task, then answers in the shown card's
 * thread. Asked for the release check's
 * status, it asks a decision naming that task in related.
 */
export const STACK_PRIORITY_ASK = "make the settings labels work urgent";
export const STACK_PRIORITY_TASK = "Rename the settings labels";
export const STACK_NEW_CARD_ASK = "how does the release check stand";
export const STACK_NEW_CARD_TASK = "Repair the failing release check";
/** The release task's id, as the journey seeds it. */
export const STACK_NEW_CARD_TASK_ID = "task-release";
export const STACK_NEW_CARD_TITLE = "Hold the release until its check passes?";

export const stackTaskPriority: Scenario =
  () =>
  ({ body, isFirstmate, wantsStream }) => {
    if (!isFirstmate || !wantsStream) return undefined;
    const { user, results } = sinceLastUser(body);
    if (user.includes(STACK_NEW_CARD_ASK))
      return results.length > 0
        ? { text: "The note is up." }
        : {
            calls: [
              {
                name: "emit_card",
                args: {
                  title: STACK_NEW_CARD_TITLE,
                  body: "<p>The release check now runs on every push to main.</p>",
                  related: [STACK_NEW_CARD_TASK_ID],
                  answering: true,
                  actions: [
                    { id: "hold", label: "Hold the release", default: true },
                    { id: "ship", label: "Ship it now" },
                  ],
                  ...answering(user),
                },
              },
            ],
          };
    if (!user.includes(STACK_PRIORITY_ASK)) return undefined;
    const shown = user.match(/\((card-[\w-]+)\)/)?.[1];
    if (results.length === 2 && shown)
      return {
        calls: [
          {
            name: "reply",
            args: { card_id: shown, text: "It is urgent now.", ...answering(user) },
          },
        ],
      };
    return (
      lookUpTask(STACK_PRIORITY_TASK, results, (task) => [
        { name: "update_task", args: { task, priority: 0 } },
      ]) ?? { text: "It is urgent now." }
    );
  };
