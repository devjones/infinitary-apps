import type { Scenario } from "../mockProvider";
import { lookUpTask, sinceLastUser } from "../providerRequest";

/**
 * The captain asks the first mate to make one task urgent; the mock first
 * mate follows the served tool contract by script: it looks the task up and
 * sets its priority to 0 with update_task.
 */
export const STACK_PRIORITY_ASK = "make the settings labels work urgent";
export const STACK_PRIORITY_TASK = "Rename the settings labels";

export const stackTaskPriority: Scenario =
  () =>
  ({ body, isFirstmate, wantsStream }) => {
    if (!isFirstmate || !wantsStream) return undefined;
    const { user, results } = sinceLastUser(body);
    if (!user.includes(STACK_PRIORITY_ASK)) return undefined;
    return (
      lookUpTask(STACK_PRIORITY_TASK, results, (task) => [
        { name: "update_task", args: { task, priority: 0 } },
      ]) ?? { text: "It is urgent now." }
    );
  };
