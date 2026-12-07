import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FirstMatesSectionView } from "./FirstMatesSection";

/** Settings -> Devices' first mates (docs/view.md, "Several first mates"). */
describe("your first mates", () => {
  // INF-9920's spec, part 2: "MacBook Pro · this computer takes work for it · cannot control it".
  it("says of a first mate this computer only takes work for that it cannot control it", () => {
    const html = renderToStaticMarkup(
      <FirstMatesSectionView
        view={{
          shown: "own",
          rows: [
            {
              id: "own",
              name: "Mac mini",
              own: true,
              reach: "shown",
              runsWork: false,
              listedAsWork: false,
            },
            {
              id: "primary",
              name: "MacBook Pro",
              own: false,
              reach: "not-answering",
              runsWork: true,
              listedAsWork: false,
              cannotControl: true,
            },
          ],
          joinsByAddress: true,
          keeps: true,
        }}
        mac={null}
        onShow={() => {}}
        onLeave={() => Promise.resolve()}
      />,
    );
    const row = html.slice(html.indexOf('data-first-mate-row="primary"'));
    expect(row).toContain("MacBook Pro");
    expect(row).toContain("This computer takes work for it · Cannot control it");
    expect(row).not.toContain("Not answering from here");
  });
});
