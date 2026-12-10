import { describe, expect, it } from "vitest";
import { markedWordingsHtml, markWordings, type WordingPart } from "./wordingMarks";

// Intent: INF-11387's approved plan, part 2 (outside request #406): the Keep
// card shows the current and proposed wording of a direction with what the
// new wording removes and adds marked word by word, punctuation apart from
// words, and both unmarked when they are too long or share almost nothing.

const text = (parts: WordingPart[]) => parts.map((part) => part.text).join("");
const unchanged = (parts: WordingPart[]) =>
  parts
    .filter((part) => !part.changed)
    .map((part) => part.text)
    .join("");

describe("markWordings", () => {
  it("marks an added clause and leaves the shared words plain", () => {
    expect(
      markWordings(
        "For the next 3 reviews, ask me before adding scope.",
        "For the next 3 reviews, ask me before adding scope, including extra tests.",
      ),
    ).toEqual({
      marked: true,
      before: [{ text: "For the next 3 reviews, ask me before adding scope.", changed: false }],
      after: [
        { text: "For the next 3 reviews, ask me before adding scope", changed: false },
        { text: ", including extra tests", changed: true },
        { text: ".", changed: false },
      ],
    });
  });

  it("marks a replaced word on each side and joins a reworded phrase into one run", () => {
    expect(
      markWordings(
        "Ask me before merging anything in website.",
        "Ask me before merging anything in the docs project.",
      ),
    ).toEqual({
      marked: true,
      before: [
        { text: "Ask me before merging anything in ", changed: false },
        { text: "website", changed: true },
        { text: ".", changed: false },
      ],
      after: [
        { text: "Ask me before merging anything in ", changed: false },
        { text: "the docs project", changed: true },
        { text: ".", changed: false },
      ],
    });
  });

  it("keeps punctuation apart from the word it follows", () => {
    expect(markWordings("Use Claude for every task.", "Use Claude for every task!")).toEqual({
      marked: true,
      before: [
        { text: "Use Claude for every task", changed: false },
        { text: ".", changed: true },
      ],
      after: [
        { text: "Use Claude for every task", changed: false },
        { text: "!", changed: true },
      ],
    });
  });

  // Review of INF-11387's part 2: a changed skin tone or flag marks the whole
  // emoji, never one code point of it.
  it("marks a changed emoji whole", () => {
    expect(markWordings("Ship it 👍🏽 today.", "Ship it 👍🏿 today.")).toEqual({
      marked: true,
      before: [
        { text: "Ship it ", changed: false },
        { text: "👍🏽", changed: true },
        { text: " today.", changed: false },
      ],
      after: [
        { text: "Ship it ", changed: false },
        { text: "👍🏿", changed: true },
        { text: " today.", changed: false },
      ],
    });
    expect(markWordings("Ship from 🇺🇸 first.", "Ship from 🇺🇦 first.").after).toEqual([
      { text: "Ship from ", changed: false },
      { text: "🇺🇦", changed: true },
      { text: " first.", changed: false },
    ]);
  });

  it("shows two wordings that share almost nothing as they are", () => {
    expect(
      markWordings(
        "Ask me before merging anything in website.",
        "Use Claude for every task in the docs project.",
      ),
    ).toEqual({
      marked: false,
      before: [{ text: "Ask me before merging anything in website.", changed: false }],
      after: [{ text: "Use Claude for every task in the docs project.", changed: false }],
    });
  });

  it("shows a wording past the size bound as it is", () => {
    // 301 words and 300 spaces: 601 pieces, one past the bound of 600.
    const long = Array.from({ length: 301 }, (_, i) => `word${i}`).join(" ");
    const result = markWordings(long, `${long} more`);
    expect(result.marked).toBe(false);
    expect(result.after).toEqual([{ text: `${long} more`, changed: false }]);
  });
});

describe("markedWordingsHtml", () => {
  it("escapes both wordings and marks additions with ins, leaving the run's edge spaces unmarked", () => {
    expect(
      markedWordingsHtml("Merge <only> on green.", "Merge <only> on green & reviewed.", {
        before: "Current wording",
        after: "Proposed wording",
      }),
    ).toBe(
      '<figure class="inf-wording">' +
        '<div data-inf-wording-side="before"><p class="inf-quote-k">Current wording</p>' +
        "<blockquote>Merge &lt;only&gt; on green.</blockquote></div>" +
        '<div data-inf-wording-side="after"><p class="inf-quote-k">Proposed wording</p>' +
        "<blockquote>Merge &lt;only&gt; on green <ins>&amp; reviewed</ins>.</blockquote></div>" +
        "</figure>",
    );
  });
});

/** mulberry32, as tests/helpers/seededRandom.ts, which this side's project cannot import. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Directions in the shapes people keep: merges, models, reviews, conditions, other scripts. */
const DIRECTIONS = [
  "In Harbor, for the next 3 reviews, ask me before adding scope.",
  "From now on, ask me before merging anything in website.",
  "Use Claude for every task in the docs project.",
  "A fix for a broken main merges on its own once all checks pass; product changes stay ask-first.",
  "Never push to main -- open a pull request (even for a one-line fix)!",
  "Spend up to 100M input tokens per round on evaluations without asking.",
  "Write release notes in plain words: no jargon, no emoji, no exclamation points.",
  "Review my changes with Opus 5.5, and tell me why when it can't take the review.",
  "在 Harbor 项目中，合并前先问我。",
  "レビューの前に、必ずテストを実行してください。",
  "Pour le projet site, demande-moi avant de fusionner « quoi que ce soit ».",
  "",
] as const;
const WORDS = ["always", "never", "Harbor", "tests", "the", "review", "merge", "3", "5.5", "docs"];
const MARKS = [".", ",", ";", ":", "!", "?", "--", "(", ")", "'", '"', "…", "、", "。"];
const SPACES = [" ", "  ", "\n", "\t"];

/** One rewording: replace, insert or delete a word, a mark or a space, as a correction would. */
function reword(next: () => number, from: string): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const tokens = from.split(/(\s+|[.,;:!?()'"…、。-])/u).filter((token) => token !== "");
  const at = Math.floor(next() * (tokens.length + 1));
  const kind = Math.floor(next() * 5);
  const piece = kind < 2 ? pick(WORDS) : kind < 4 ? pick(MARKS) : pick(SPACES);
  if (next() < 0.4 && tokens.length > 0) tokens.splice(Math.min(at, tokens.length - 1), 1);
  else if (next() < 0.5 && tokens.length > 0) tokens[Math.min(at, tokens.length - 1)] = piece;
  else tokens.splice(at, 0, piece, pick(SPACES));
  return tokens.join("");
}

describe("markWordings over generated rewordings", () => {
  // Formal verification, property test: when the card marks two wordings,
  // removing the marks from each side gives back that side's exact wording,
  // and the unmarked words read the same, in order, on both sides; when it
  // shows them unmarked, each side is its exact wording.
  it("gives back each exact wording and the same unmarked words on both sides", () => {
    const next = seededRandom(406);
    let marked = 0;
    for (let run = 0; run < 2_000; run += 1) {
      const current = DIRECTIONS[Math.floor(next() * DIRECTIONS.length)] ?? "";
      let proposed: string = current;
      const edits = 1 + Math.floor(next() * 6);
      for (let edit = 0; edit < edits; edit += 1) proposed = reword(next, proposed);
      const result = markWordings(current, proposed);
      const where = { run, current, proposed };
      expect({ ...where, before: text(result.before) }).toEqual({ ...where, before: current });
      expect({ ...where, after: text(result.after) }).toEqual({ ...where, after: proposed });
      if (!result.marked) {
        expect(result.before.every((part) => !part.changed)).toBe(true);
        expect(result.after.every((part) => !part.changed)).toBe(true);
        continue;
      }
      marked += 1;
      expect({ ...where, same: unchanged(result.after) }).toEqual({
        ...where,
        same: unchanged(result.before),
      });
    }
    // The generator reaches the marked case most of the time, not only the fallback.
    expect(marked).toBeGreaterThan(1_500);
  });
});
