import { afterEach, describe, expect, it } from "vite-plus/test";

import { clearParsedCouncilReports, parseCouncilReport } from "./councilReport.ts";

const lines = (...text: ReadonlyArray<string>) => text.join("\n");

/** What an operator sees of each finding: its severity and title. */
function findings(markdown: string) {
  return parseCouncilReport(markdown).items.map((item) => [item.severity, item.topicLabel]);
}

afterEach(clearParsedCouncilReports);

describe("parseCouncilReport", () => {
  it("keeps a tagged heading and its metadata bullets as one finding", () => {
    const report = parseCouncilReport(
      lines(
        "## Verdict",
        "CHANGES REQUESTED",
        "",
        "### [P1] [BUG] Session cache never evicts closed threads",
        "- **Location**: `apps/server/src/session/cache.ts:42`",
        "- **Evidence**: `close()` drops the socket but keeps the entry.",
        "- **Impact**: Memory grows until the server restarts.",
        "- **Concrete Fix**: Delete the entry in `close()`.",
      ),
    );
    expect(report.items).toHaveLength(1);
    expect(report.items[0]).toMatchObject({
      topicLabel: "Session cache never evicts closed threads",
      severity: "major",
      explicit: true,
      structured: true,
      fileAnchor: { file: "cache.ts", line: 42 },
    });
    expect([report.blockersCount, report.majorsCount, report.minorsCount]).toEqual([0, 1, 0]);
    expect(report.verdict?.kind).toBe("changes");
  });

  it("maps P0 to blocker, P1 to major and never reads P2 or P3 as a blocker", () => {
    const report = parseCouncilReport(
      ["P0", "P1", "P2", "P3"]
        .map((tag) =>
          lines(`### [${tag}] [BUG] Finding ${tag}`, `- **Location**: \`src/${tag}.ts:1\``),
        )
        .join("\n\n"),
    );
    expect(report.items.map((item) => item.severity)).toEqual([
      "blocker",
      "major",
      "minor",
      "note",
    ]);
    expect([report.blockersCount, report.majorsCount, report.minorsCount]).toEqual([1, 1, 1]);
  });

  it("reads bold pseudo-headings and plain bullets instead of dropping the report", () => {
    expect(
      findings(
        lines(
          "**Verdict: BLOCK**",
          "",
          "**[P0] Refresh token is logged**",
          "- Location: `src/auth.ts:12`",
          "- Impact: Anyone with log access can sign in.",
          "",
          "**[P2] Retry label is unclear**",
          "- Location: `src/retry.ts:8`",
        ),
      ),
    ).toEqual([
      ["blocker", "Refresh token is logged"],
      ["minor", "Retry label is unclear"],
    ]);

    const bullets = parseCouncilReport(
      lines(
        "Verdict: BLOCK",
        "",
        "- [P0] Refresh token is logged (`src/auth.ts:12`)",
        "- [P1] Retries swallow the original error (`src/retry.ts:8`)",
      ),
    );
    expect(bullets.verdict?.kind).toBe("block");
    expect(bullets.items.map((item) => [item.severity, item.topicLabel])).toEqual([
      ["blocker", "Refresh token is logged"],
      ["major", "Retries swallow the original error"],
    ]);
  });

  it("parses each distinct text once until the cache is cleared", () => {
    const text = "## Verdict\nBLOCK\n### [P0] Leak\n- **Impact**: Bad.";
    const first = parseCouncilReport(text);
    expect(parseCouncilReport(`${text}`)).toBe(first);
    clearParsedCouncilReports();
    expect(parseCouncilReport(text)).not.toBe(first);
  });
});
