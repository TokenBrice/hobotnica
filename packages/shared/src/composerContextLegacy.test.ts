import { describe, expect, it } from "vite-plus/test";

import { stripLegacyContextMarkers } from "./composerContextLegacy.ts";

const review = '<review_comment sectionId="s" filePath="f.ts" startIndex="1" endIndex="1">';
const terminal =
  "<terminal_context>\n- Build line 7:\n  7 | hidden terminal output\n</terminal_context>";
const element =
  "<element_context>\n- <div>:\n  html:\n    <div>hidden element</div>\n</element_context>";

describe("stripLegacyContextMarkers", () => {
  it("strips appended mixed context and preserves earlier line breaks", () => {
    const preview = `<preview_annotation>\nComment: ${review}hidden note</review_comment>\n${element}\n</preview_annotation>`;
    expect(
      stripLegacyContextMarkers(
        `First line  \nSecond line\n\n${terminal}\n${element}\n${preview}\n${review}hidden review</review_comment>`,
      ),
    ).toBe("First line  \nSecond line");
  });

  it("hides inline reviews through the end of their diff fence", () => {
    const diff = "\n````diff\n```\n</review_comment>\n+ hidden patch\n````\n";
    const stripped = stripLegacyContextMarkers(`Before ${review}${diff}</review_comment> after`);
    expect(stripped).toMatch(/^Before \[context\]\(t3-context:\/\/[^)]+\) after$/);
  });

  it.each([
    "<review_comment>literal</review_comment>",
    review + "\n```diff\n+ unclosed fence\n</review_comment>",
    `${terminal}\nLiteral prose after the tag`,
    "Prompt\n<terminal_context>\nneedle\n</terminal_context>",
    "Prompt\n<element_context>\nneedle\n</element_context>",
    "Literal private-use character \uE000",
  ])("keeps ordinary text and incomplete attachments", (text) => {
    expect(stripLegacyContextMarkers(text)).toBe(text);
  });

  it("keeps an unclosed review opener as prose while still stripping trailing attachments", () => {
    expect(stripLegacyContextMarkers(`Intro ${review}unclosed\n${terminal}`)).toBe(
      `Intro ${review}unclosed`,
    );
  });

  it("normalizes single-line ranges so @label:N chips stay hidden", () => {
    const singleLineRange =
      "<terminal_context>\n- Build lines 7-7:\n  7 | hidden terminal output\n</terminal_context>";
    expect(stripLegacyContextMarkers(`See @build:7\n${singleLineRange}`)).toMatch(
      /^See \[context\]\(t3-context:\/\/[^)]+\)$/,
    );
  });

  it("keeps terminal references embedded in other text and hides matching chips", () => {
    expect(stripLegacyContextMarkers(`email@build:7 @build:70 @build:7\n${terminal}`)).toMatch(
      /^email@build:7 @build:70 \[context\]\(t3-context:\/\/[^)]+\)$/,
    );
    expect(stripLegacyContextMarkers(`Look at \uFFFC here\n${terminal}`)).toMatch(
      /^Look at \[context\]\(t3-context:\/\/[^)]+\) here$/,
    );
  });
});
