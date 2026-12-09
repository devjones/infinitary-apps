import { type Card, compareStack } from "@shared/cards";
import { type StepRunner, unstepped } from "../freeze/passSteps";
import type { TaskService } from "../tasks/taskService";
import { reviewedTaskOf } from "./reviewCard";
import { isRunCard, type RunCards } from "./runCards";

/**
 * The task rank of a card with no task, or one whose task the record does
 * not know: a normal task's (P2), as the heavy-run line ranks one.
 */
export const NORMAL_TASK_RANK = 2;

/** What the ranks read: the task record, and the cards a run card lists in its place. */
export type StackRankReader = {
  tasks: Pick<TaskService, "rankRow" | "graph" | "capture" | "readProjection">;
  /** The open cards a run card lists in its place (`RunCards.listedIn`). */
  listedIn(runCardId: string): readonly string[];
  /** An open card by id, for a run card's rows. */
  card(id: string): Pick<Card, "taskId"> | undefined;
};

/**
 * Each card's task rank, the stack's second key inside one card priority
 * (`compareStack`): the priority of the task the card asks about, 0 urgent
 * to 3 low, read for every card in one task read projection.
 *
 * - A reviewer's Review finding card asks about its builder (`reviewedTaskOf`).
 * - A run card asks about its most urgent row's task.
 * - A first mate decision with no task asks about the most urgent task its
 *   decision row's related links name.
 * - Any other card asks about its own task.
 *
 * No task, or a task the record does not know, ranks normal.
 */
export function stackRanks(
  read: StackRankReader,
  cards: readonly Card[],
): (card: Pick<Card, "id">) => number {
  const ranks = read.tasks.readProjection(() => {
    // The lean row read keeps the task flags' snapshot free of composed records (INF-2186).
    const rows = { get: (id: string) => read.tasks.rankRow(id) };
    const priorityOf = (taskId: string | undefined) =>
      (taskId ? rows.get(taskId)?.priority : undefined) ?? NORMAL_TASK_RANK;
    const mostUrgent = (taskIds: readonly (string | undefined)[]) =>
      taskIds.length === 0 ? NORMAL_TASK_RANK : Math.min(...taskIds.map(priorityOf));
    const rankOf = (card: Card): number => {
      if (isRunCard(card.id))
        return mostUrgent(read.listedIn(card.id).map((id) => read.card(id)?.taskId));
      const reviewed = reviewedTaskOf(card, rows);
      if (reviewed) return priorityOf(reviewed);
      if (card.author === "firstmate" && !card.taskId && card.actions.length > 0) {
        const row = read.tasks.capture.openDecisionFor(card.id);
        if (!row) return NORMAL_TASK_RANK;
        return mostUrgent(
          read.tasks.graph
            .linksFrom(row.id)
            .flatMap((link) => (link.type === "related" ? [link.toId] : [])),
        );
      }
      return priorityOf(card.taskId);
    };
    return new Map(cards.map((card) => [card.id, rankOf(card)]));
  });
  return (card) => ranks.get(card.id) ?? NORMAL_TASK_RANK;
}

/**
 * The stack's order, and its push when a task change moved it, such as a
 * priority change, and only then: task writes are frequent (INF-6958), so a
 * change that leaves the order as last pushed pushes nothing. It checks once
 * after the current turn's changes are in, not once per change.
 */
export class StackOrder {
  private pushed = "";
  private check: ReturnType<typeof setImmediate> | undefined;
  private readonly read: StackRankReader;
  private readonly step: StepRunner;
  private readonly unsubscribe: () => void;

  constructor(
    host: {
      tasks: StackRankReader["tasks"] & Pick<TaskService, "onChange">;
      step?: StepRunner | undefined;
    },
    private readonly stack: {
      /** The open cards as their authors last wrote them. */
      cards: ReadonlyMap<string, Card>;
      /** A card as the stage shows it (`CardService.stageVersion`). */
      staged(card: Card): Card;
      runs(): Pick<RunCards, "listedIn">;
      /** The ended cards the views' stack still draws (`EndedCards`). */
      ended(): Iterable<Card>;
      push(): void;
    },
  ) {
    this.read = {
      tasks: host.tasks,
      listedIn: (id) => stack.runs().listedIn(id),
      card: (id) => stack.cards.get(id),
    };
    this.step = host.step ?? unstepped;
    this.unsubscribe = host.tasks.onChange(() => this.taskChanged());
  }

  /** These cards in stack order. */
  sort<C extends Card>(cards: readonly C[]): C[] {
    const rank = this.ranks(cards);
    return [...cards].sort((a, b) => compareStack(a, b, rank));
  }

  /** Each card's task rank (`stackRanks`). */
  ranks(cards: readonly Card[]): (card: Pick<Card, "id">) => number {
    return stackRanks(this.read, cards);
  }

  /** The stack went out in its current order. */
  pushedNow(): void {
    this.pushed = this.orderKey();
  }

  private taskChanged(): void {
    if (this.check) return;
    this.check = setImmediate(() =>
      this.step("card-order", () => {
        this.check = undefined;
        if (this.orderKey() !== this.pushed) this.stack.push();
      }),
    );
  }

  private orderKey(): string {
    const open = [...this.stack.cards.values()].map((card) => this.stack.staged(card));
    return this.sort([...open, ...this.stack.ended()])
      .map((card) => card.id)
      .join("\n");
  }

  dispose(): void {
    this.unsubscribe();
    if (this.check) clearImmediate(this.check);
    this.check = undefined;
  }
}
