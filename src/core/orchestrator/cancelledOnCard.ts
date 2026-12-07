import type { Card, CardContributor, CardMessage, CardMessageWho } from "@shared/cards";
import { resolveFirstmateCardId } from "../pi/cardTool";
import type { TaskService } from "../tasks/taskService";
import type { CardCaller, MessageFacts } from "./cardThreads";
import type { TaskMoves } from "./taskMoves";

export type CancelledLineCards = {
  stored(id: string): Card | undefined;
  contributorOf(caller: CardCaller): CardContributor;
  addMessage(
    cardId: string,
    who: CardMessageWho,
    text: string,
    submission?: unknown,
    answers?: undefined,
    revision?: undefined,
    interim?: boolean,
    facts?: MessageFacts,
  ): CardMessage;
};

/**
 * The first mate cancelled an effect the captain chose on a card: the app
 * writes the first mate's why, as its own line, in that card's thread, open
 * or closed. The line is the first mate's words, never the app's, so it
 * reads in the language the first mate writes in. On a card someone else
 * wrote it is a contribution, so it neither answers nor brings the card back.
 * Answers whether the card was there to write it in.
 */
export function writeCancelledLine(
  cards: CancelledLineCards,
  cardId: string,
  why: string,
): boolean {
  const id = cardId.trim();
  const card = cards.stored(id);
  const text = why.trim();
  if (!card || !text) return false;
  const facts: MessageFacts =
    card.author === "firstmate" ? {} : { contributor: cards.contributorOf({ actor: "firstmate" }) };
  cards.addMessage(id, "firstmate", text, undefined, undefined, undefined, false, facts);
  return true;
}

/**
 * The first mate's move_task: a move asked from the captain's choice on a
 * card keeps that card, so the first mate's cancel of it says why and the
 * app writes that in the card's thread (`writeCancelledLine`).
 */
export async function moveTaskAsked(
  supervisor: {
    cards: CancelledLineCards;
    moves: Pick<TaskMoves, "requestComputerMove" | "cancelComputerMove">;
  },
  tasks: Pick<TaskService, "get" | "resolve" | "placement">,
  ask: { taskId: string; computer: string | null; keep?: string[]; leaveBehind?: boolean },
  asked?: { fromCard?: string; why?: string },
): Promise<{ ok: boolean; text: string }> {
  const record = tasks.get(ask.taskId) ?? tasks.resolve(ask.taskId);
  const move = record?.shape?.computer_move;
  const why = asked?.why?.trim();
  if (ask.computer === null) {
    if (move?.card && !why)
      return {
        ok: false,
        // i18n-exempt: a tool answer served to the first mate
        text: `Not cancelled: the captain asked this move on card ${move.card}. Pass why, which the app writes in that card's thread as your line.`,
      };
    const done = await supervisor.moves.cancelComputerMove(ask.taskId, "firstmate");
    if (!done.ok || !move?.card || !why) return done;
    return writeCancelledLine(supervisor.cards, move.card, why)
      ? {
          ...done,
          // i18n-exempt: a tool answer served to the first mate
          text: `${done.text} The app wrote your why as your line under card ${move.card}.`,
        }
      : done;
  }
  const named = asked?.fromCard?.trim();
  // The id the first mate gave emit_card, or the card's full id.
  const fromCard = named
    ? [named, resolveFirstmateCardId(named)].find((id) => supervisor.cards.stored(id))
    : undefined;
  // i18n-exempt: a tool answer served to the first mate
  if (named && !fromCard) return { ok: false, text: `Not moved: there is no card ${named}.` };
  const done = await supervisor.moves.requestComputerMove(
    ask.taskId,
    ask.computer,
    "firstmate",
    ask.keep,
    ask.leaveBehind === true,
  );
  // A move that crossed at once has nothing left to cancel; one still
  // waiting keeps the card its cancel is said on.
  const waiting = tasks.get(record?.id ?? ask.taskId)?.shape?.computer_move;
  if (done.ok && fromCard && record && waiting?.phase === "waiting")
    tasks.placement.setComputerMove(record.id, { ...waiting, card: fromCard });
  return done;
}
