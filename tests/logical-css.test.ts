import { expect, it } from "vitest";
import { logicalCssProblems } from "../scripts/logical-css";

// The approved plan (INF-3674): a right-to-left language ships in the first
// round, so the window lays out from the start of a line and mirrors.

it("accepts logical sides, a stated physical one, and words about sides in a comment", () => {
  const sheet = [
    "/* The age keeps the line's right edge. */",
    ".row { margin-inline-start: 4px; padding-inline-end: 2px; inset-inline-start: 0; text-align: start; }",
    ".tip { left: 50%; /* physical: centred with translateX(-50%), which mirrors to itself */ }",
    ":root { --rail-docked-left: 0px; }",
  ].join("\n");
  const code =
    'export const s = { marginInlineStart: 4, textAlign: "start", left: pointer.x, borderInlineStart: "1px solid" };';
  expect(
    logicalCssProblems({
      "src/renderer/src/app/row.css": sheet,
      "src/renderer/src/app/Row.tsx": code,
    }),
  ).toEqual([]);
});

it("refuses a physical side in a stylesheet and an inline style, outside the window's roots never", () => {
  const sheet =
    ".row {\n  margin-left: 4px;\n  right: 0;\n  text-align: left;\n  border-top-right-radius: 2px;\n}";
  const code = 'export const s = { paddingRight: 8, textAlign: "right" };';
  expect(
    logicalCssProblems({
      "src/renderer/src/app/row.css": sheet,
      "src/panels/now/Row.tsx": code,
      "docs-site/src/styles/infinitary.css": ".x { margin-left: 4px; }",
    }).map((problem) => problem.replace(/ names a physical side.*/, "")),
  ).toEqual([
    "src/renderer/src/app/row.css:2: margin-left: 4px;",
    "src/renderer/src/app/row.css:3: right: 0;",
    "src/renderer/src/app/row.css:4: text-align: left;",
    "src/renderer/src/app/row.css:5: border-top-right-radius: 2px;",
    "src/panels/now/Row.tsx:1: paddingRight: 8",
    'src/panels/now/Row.tsx:1: textAlign: "right"',
  ]);
});

// INF-6735: card frames take the language's direction, so card markup the
// app's core and shared code build in strings, and the card sections'
// templates, name their sides logically too.

it("refuses a physical side in card markup built in core and shared code and in a card section", () => {
  const story = [
    'const LINE = "1px solid var(--line-1)";',
    "const cell = (column: number) =>",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    '  `<td style="vertical-align:top${column ? `;border-left:${LINE}` : ""}"></td>`;',
  ].join("\n");
  const secret = [
    "export const body = (name: string) => `<style>",
    "    .secret-request li { margin:0; }",
    "    .secret-request-as { margin-left:6px; color:var(--fg-3); }",
    "  </style>",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    "  <b>${name}</b>`;",
  ].join("\n");
  const steps =
    'export const steps = () => `<span style="margin-left:auto;display:inline-flex;gap:var(--space-2)"></span>`;';
  const row =
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    'export const row = (legend: string) => `<fieldset><legend style="float: left; padding: 0">${legend}</legend></fieldset>`;';
  expect(
    logicalCssProblems({
      "src/core/forge/presentationTiers.ts": story,
      "src/core/secrets/approvalCard.ts": secret,
      "src/shared/welcome.ts": steps,
      "src/core/workspace/projectSetups.ts": row,
      "resources/card-sections/checked/card.html":
        '<ul style="list-style:none;padding-left:0">{{#facts}}<li>{{check}}: {{result}}</li>{{/facts}}</ul>\n',
    }).map((problem) => problem.replace(/ names a physical side.*/, "")),
  ).toEqual([
    "src/core/forge/presentationTiers.ts:3: border-left:",
    "src/core/secrets/approvalCard.ts:3: margin-left:",
    "src/shared/welcome.ts:1: margin-left:",
    "src/core/workspace/projectSetups.ts:1: float: left",
    "resources/card-sections/checked/card.html:1: padding-left:",
  ]);
});

it("reads only card markup's words, and passes logical sides, a stated physical one, coordinates and a frame's script", () => {
  const code = [
    "// Back and Next sit at the line's end, as margin-left: auto once put them.",
    'const steps = `<span style="margin-inline-start:auto;display:inline-flex">`;',
    "const sheet = `.secret-request-as { margin-inline-start:6px; }`;",
    'const row = `<legend style="float: inline-start; padding: 0">`;',
    "// physical: the overlay sits on the drawing's own coordinates, which do not mirror",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    'const over = (x: number) => `<div style="position:absolute;margin-left:${x}px"></div>`;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    "const place = (x: string) => `left:${x};top:0;aspect-ratio:1`;",
    'const script = `if (key === "ArrowLeft") box.scrollBy({ left: -40 });`;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text the check parses, placeholders as written.
    "const said = (earlier: string) => `removed what an earlier move left: ${earlier}`;",
    "const rail = `[data-rail]{--rail-margin-left: 4px}`;",
  ].join("\n");
  expect(
    logicalCssProblems({
      "src/shared/welcome.ts": code,
      "resources/card-sections/checked/card.html":
        '<ul style="list-style:none;padding-inline-start:0">{{#facts}}<li>{{check}}</li>{{/facts}}</ul>\n',
    }),
  ).toEqual([]);
});
