import { describe, expect, it } from "@effect/vitest";

import { shortenStatusComment } from "../../pullRequests/shortenStatusComment.ts";

const filler = "x".repeat(400);
const fill = (part: string, length: number) =>
  part.repeat(Math.ceil(length / part.length)).slice(0, length);

describe("shortenStatusComment", () => {
  it("drops comments and nested details but keeps summaries and quoted markup", () => {
    const quoted = "`<!-- a -->` ```\n<details>\n<!-- b -->\n```";
    const details = `<DETAILS open><summary><!-- c --><img src="i.png" alt="Failed"> <b>2&nbsp;tests</b></summary><details>${filler}</details><!-- d --></DETAILS >`;
    expect(shortenStatusComment(`${quoted}<!-- ${filler} -->\n${details} end`)).toBe(
      `${quoted}\n[Failed 2 tests: ${details.length} characters left out, read with fullTextCursor] end`,
    );
  });

  it("keeps the text around tokens that never close", () => {
    const hidden = `<!-- ${filler} -->`;
    expect(shortenStatusComment(`${hidden}a <details <!-- b`)).toBe("a <details <!-- b");
    expect(shortenStatusComment(`${hidden}\`\`\`<details>${filler}</details>`)).toBe(
      "```[Details: 419 characters left out, read with fullTextCursor]",
    );
  });

  it("caps a long summary without leaving half a tag", () => {
    const summary = `Build failed ${"<i>y</i>".repeat(300)}`;
    const short = shortenStatusComment(
      `<details><summary><!-- ${fill("z", 5_000)} -->${summary}</summary>${filler}</details>`,
    );
    expect(short).toMatch(/^\[Build failed (?:y )+y?\.\.\.: \d+ characters left out/u);
  });

  // regression: these took hundreds of milliseconds at 64 KB. A quadratic scan of 2 MB takes
  // minutes, so it runs into the test timeout.
  describe.each([65_536, 2_097_152])("stays linear over %i characters", (length) => {
    it.each(["<!--", "<img ", "<details ", "<summary ", "```a", "`\n", "</details ", "<"])(
      "of unclosed %j",
      (part) => {
        const body = fill(part, length);
        expect(shortenStatusComment(body)).toBe(body);
      },
    );

    it.each(["<!--", "<img ", '<img alt="', '<img alt="" ', "<summary>", "<"])(
      "of %j in a summary",
      (part) => {
        const body = `<details><summary>${fill(part, length)}</summary></details>`;
        expect(shortenStatusComment(body).length).toBeLessThan(2_200);
      },
    );

    it("of details blocks whose summaries never close", () => {
      const block = `<details>${fill("<summary>", 1_000)}</details>`;
      expect(shortenStatusComment(fill(block, length)).length).toBeLessThan(length / 10);
    });
  });
});
