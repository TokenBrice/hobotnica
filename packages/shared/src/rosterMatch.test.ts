import { describe, expect, it } from "vite-plus/test";
import { matchRosters, resolveRosters } from "./rosterMatch.ts";

const roster = (id: string, ...keywords: string[]) => ({ id, keywords });

describe("roster matching", () => {
  const council = roster("council", "council");
  const review = roster("review", "review council", "révision");

  it("prefers the longest overlapping keyword at Unicode boundaries", () => {
    expect(
      matchRosters("/review REVIEW COUNCIL, preCouncil. Re\u0301vision!", [council, review]),
    ).toEqual([review]);
    expect(matchRosters("councillors and αcouncil", [council])).toEqual([]);
  });

  it("ignores fenced code, inline code, quotes and negated mentions", () => {
    expect(
      matchRosters(
        "> council\n\n````md\ncouncil\n```\ncouncil\n````\n\n`council`. Don't use council. Do not use council. Skip the council. Avoid council. No council. Without the council.",
        [council],
      ),
    ).toEqual([]);
    expect(matchRosters("No. Please use the council. Council!", [council])).toEqual([council]);
    expect(
      matchRosters("Use ``with `nested` council``. Do not please use council.", [council]),
    ).toEqual([]);
  });

  it("ignores tilde fences and lazy blockquote continuations", () => {
    expect(matchRosters("~~~md\n```\ncouncil\n~~~\n> quoted\ncouncil", [council])).toEqual([]);
    expect(
      matchRosters("```md\n~~~\ncouncil\n```\n\n> quoted\ncouncil\n\nUse council", [council]),
    ).toEqual([council]);
  });

  it("replaces whole repo rosters and resolves ties locally, then lexically", () => {
    const local = roster("council", "review");
    const lexical = roster("aardvark", "review");
    const remote = roster("aaa", "review");
    expect(resolveRosters([local], [council, remote])).toEqual([local, remote]);
    expect(matchRosters("review", [local], [council, remote])).toEqual([local]);
    expect(matchRosters("review", [local, lexical], [remote])).toEqual([lexical]);
    expect(matchRosters("council review", [local], [council], ["council"])).toEqual([]);
  });
});
