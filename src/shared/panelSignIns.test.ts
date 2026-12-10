import { describe, expect, it } from "vitest";
import { panelNamer } from "./panelSignIns";

/**
 * The ask: a line a panel reads never holds a Claude account's sign-in
 * email, while a line naming anyone else's address says it as written.
 */
const namer = panelNamer([
  { signIn: "sam@example.com", name: "Account 1" },
  { signIn: "sam@work.example.org", name: "Account 2" },
]);

describe("panelNamer", () => {
  it("writes a sign-in as its account's name, whatever its letter case or the punctuation after it", () => {
    expect(namer("Your first mate is answering again on sam@example.com.")).toBe(
      "Your first mate is answering again on Account 1.",
    );
    expect(namer("Captain: forward it to Sam@Example.com, then sam@work.example.org")).toBe(
      "Captain: forward it to Account 1, then Account 2",
    );
  });

  it("leaves an address that only holds a sign-in as written", () => {
    for (const line of [
      "Captain: send it to jsam@example.com",
      "Captain: send it to sam@example.com.au",
      "Captain: send it to sam@example.community",
      "Captain: send it to team.sam@example.com",
    ])
      expect(namer(line)).toBe(line);
  });
});
