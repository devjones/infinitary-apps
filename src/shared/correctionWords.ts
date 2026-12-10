import * as m from "./i18n/messages.generated";

/**
 * The Keep card's own words, shared by the independent correction offer and
 * its product journeys; worded in the captain's language each time the core
 * draws the card.
 */
export const CORRECTION_OFFER_WORDS = {
  get title() {
    return m.correctionOfferTitle();
  },
  get keep() {
    return m.correctionOfferKeep();
  },
  get decline() {
    return m.correctionOfferDecline();
  },
  question: (project: string) => m.correctionOfferQuestion({ project }),
  fromTask: (task: string) => m.correctionOfferFromTask({ task }),
  get fromConversation() {
    return m.correctionOfferFromConversation();
  },
  get current() {
    return m.correctionOfferCurrent();
  },
  get proposed() {
    return m.correctionOfferProposed();
  },
  get reword() {
    return m.correctionOfferReword();
  },
  get yourCorrection() {
    return m.correctionOfferYourCorrection();
  },
  /** Why the card ended without a keep, shown on the ended card. */
  get endedNotSaved() {
    return m.correctionEndedNotSaved();
  },
  get endedNotNeeded() {
    return m.correctionEndedNotNeeded();
  },
  get endedNoProject() {
    return m.correctionEndedNoProject();
  },
};

/** The kept confirmation; a project the app no longer knows reads as this project. */
export function keptProjectDirection(project: string | undefined, text: string): string {
  return project ? m.correctionKept({ project, text }) : m.correctionKeptHere({ text });
}
