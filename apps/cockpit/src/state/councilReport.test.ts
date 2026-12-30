import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearParsedCouncilReports,
  parseCouncilReport,
  stripInlineMarkdown,
} from "./councilReport.ts";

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

  const verdictOf = (...text: ReadonlyArray<string>) =>
    parseCouncilReport(lines(...text)).verdict?.kind ?? null;
  const countsOf = (report: ReturnType<typeof parseCouncilReport>) => [
    report.blockersCount,
    report.majorsCount,
    report.minorsCount,
  ];

  it("reads a report-level recommendation after findings, but never a finding's own", () => {
    expect(verdictOf("Tests passed", "", "- [P1] Bug", "", "## Recommendation: BLOCK")).toBe(
      "block",
    );
    expect(
      verdictOf(
        "Tests passed",
        "",
        "## Findings",
        "### [P1] Stale token accepted",
        "Details.",
        "## Recommendation: request changes",
      ),
    ).toBe("changes");
    // The finding's own recommendation, as a bullet, a line or a deeper heading.
    for (const own of [
      "- Recommendation: reject stale tokens",
      "Recommendation: reject stale tokens",
      "#### Recommendation: reject stale tokens",
    ]) {
      expect(verdictOf("Tests passed", "", "### [P1] Stale token accepted", own)).toBe("approve");
    }
    // A tally is not a finding, so the line below it still speaks for the report.
    expect(verdictOf("**P0: 0 | P1: 0**", "", "Recommendation: approve")).toBe("approve");
  });

  it("keeps a blocker whose defect is described as not blocking something", () => {
    for (const defect of [
      "Worker does not block shutdown, so in-flight writes are lost",
      "Writer uses a non-blocking flush and drops the tail",
      "CI does not block merge when the security scan fails",
    ]) {
      const report = parseCouncilReport(lines("## Blockers", `- ${defect}`));
      expect(countsOf(report)).toEqual([1, 0, 0]);
      expect(report.items).toMatchObject([{ severity: "blocker", explicit: true }]);
    }
  });

  it("clears the blocker bucket only when the item says it is not a blocker", () => {
    for (const denial of [
      "Button label is inconsistent. This is not a blocker.",
      "Button label is inconsistent, but it isn't a blocker",
      "Button label is inconsistent; does not block merge",
      "Button label is inconsistent (non-blocking)",
      "This does not block merge.",
      "Not a blocker",
    ]) {
      const report = parseCouncilReport(lines("## Blockers", `- ${denial}`));
      expect([denial, report.blockersCount]).toEqual([denial, 0]);
    }
  });

  it("never turns tallies and annotated clearances into findings", () => {
    const tallies = [
      "- **P0:** None. The seams are safe.",
      "- P0: None (checked every caller)",
      "**P0:** None. The seams are safe.",
      "**P0: None. The seams are safe.**",
      "### P0: None. The seams are safe.",
      "**P0: 0 | P1: 2 | P2: 1**",
      "- **P0: 0 | P1: 2 | P2: 1**",
      "- **P0:** 0 | **P1:** 2 | **P2:** 1",
      "### P0: 0 | P1: 2 | P2: 1",
      "P0: 0, P1: 2 and P2: 1",
      "- P1: 1",
      "- **P1**: 1 finding",
      "**P1: 1**",
      "| Severity | Count |\n| - | - |\n| P0 | 0 |\n| P1 | 2 |",
    ];
    for (const section of ["## Findings", "## Summary", "### Contracts"]) {
      for (const tally of tallies) {
        const report = parseCouncilReport(lines(section, tally));
        const found = report.items.filter(({ severity }) => !/^(?:pass|note)$/u.test(severity));
        expect([section, tally, found, countsOf(report)]).toEqual([section, tally, [], [0, 0, 0]]);
      }
    }
    const cleared = parseCouncilReport(
      lines("## Findings", "- **P0:** None. The seams are safe.", "- [P1] Cache never evicts"),
    );
    expect(cleared.items.map(({ severity }) => severity)).toEqual(["major"]);
    expect(cleared.bucketClearances.get("bucket:blockers")?.excerpt).toBe(
      "None. The seams are safe.",
    );
  });

  it("still reads findings that start with a number or qualify a clearance", () => {
    for (const [finding, counts] of [
      ["- P1: 2/3 of requests fail", [0, 1, 0]],
      ["- P1: 5 retries hide the original error", [0, 1, 0]],
      ["- P0: None of the writes are fsynced", [1, 0, 0]],
      ["- P0: None, except that the token is logged", [1, 0, 0]],
    ] as const) {
      const report = parseCouncilReport(lines("## Findings", finding));
      expect([finding, countsOf(report)]).toEqual([finding, counts]);
    }
    const headed = parseCouncilReport(
      lines("## Findings", "**P0: 0**", "**P1: 2**", "- Cache never evicts", "- Retry loops"),
    );
    expect(countsOf(headed)).toEqual([0, 2, 0]);
    expect(countsOf(parseCouncilReport("## Blockers\n- P0: 2"))).toEqual([2, 0, 0]);
  });

  it("parses each distinct text once until the cache is cleared", () => {
    const text = "## Verdict\nBLOCK\n### [P0] Leak\n- **Impact**: Bad.";
    const first = parseCouncilReport(text);
    expect(parseCouncilReport(`${text}`)).toBe(first);
    clearParsedCouncilReports();
    expect(parseCouncilReport(text)).not.toBe(first);
  });

  it.each([
    {
      label: "explicit approve heading",
      markdown: lines("## Verdict", "APPROVE"),
      expectedVerdict: "approve",
      expectedCounts: [0, 0, 0],
    },
    {
      label: "explicit LGTM inline verdict",
      markdown: lines("**Verdict:** LGTM", "", "No defects found."),
      expectedVerdict: "approve",
      expectedCounts: [0, 0, 0],
    },
    {
      label: "approve with nits maps to warning",
      markdown: lines(
        "## Verdict: APPROVE WITH NITS",
        "",
        "- [P2] Clarify retry comment (`src/retry.ts:14`)",
      ),
      expectedVerdict: "warning",
      expectedCounts: [0, 0, 1],
    },
    {
      label: "approve with caveats maps to approve",
      markdown: lines(
        "## Verdict: APPROVE WITH CAVEATS",
        "",
        "- [P2] Clarify retry comment (`src/retry.ts:14`)",
      ),
      expectedVerdict: "approve",
      expectedCounts: [0, 0, 1],
    },
    {
      label: "request changes with major finding",
      markdown: lines(
        "## Verdict",
        "Request changes",
        "",
        "### [P1] Unbounded listener leak",
        "- **Location**: `src/events.ts:88`",
      ),
      expectedVerdict: "changes",
      expectedCounts: [0, 1, 0],
    },
    {
      label: "reject / block with P0 blocker",
      markdown: lines(
        "Verdict: REJECT",
        "",
        "### [P0] Arbitrary path traversal in upload route",
        "- **Location**: `src/upload.ts:19`",
      ),
      expectedVerdict: "block",
      expectedCounts: [1, 0, 0],
    },
    {
      label: "do not merge headline",
      markdown: lines("## Recommendation: DO NOT MERGE", "", "- [P0] Data loss on restart"),
      expectedVerdict: "block",
      expectedCounts: [1, 0, 0],
    },
    {
      label: "negated approve is not counted as approve",
      markdown: lines("## Verdict", "Not approved", "", "- [P1] Missing auth check"),
      expectedVerdict: "block",
      expectedCounts: [0, 1, 0],
    },
    {
      label: "mixed severities preserve counts alongside changes verdict",
      markdown: lines(
        "**Verdict: CHANGES REQUESTED**",
        "",
        "- [P0] Crash on null payload (`src/a.ts:10`)",
        "- [P1] Stale cache after switch (`src/b.ts:20`)",
        "- [P1] Missing retry cap (`src/c.ts:30`)",
        "- [P2] Typo in tooltip (`src/d.ts:40`)",
      ),
      expectedVerdict: "changes",
      expectedCounts: [1, 2, 1],
    },
    {
      label: "plain prose without verdict or findings yields null verdict and zero counts",
      markdown: lines("## Notes", "Walked through the diff and checked helper signatures."),
      expectedVerdict: null,
      expectedCounts: [0, 0, 0],
    },
  ] as const)("matrix: $label", ({ markdown, expectedVerdict, expectedCounts }) => {
    const report = parseCouncilReport(markdown);
    expect(report.verdict?.kind ?? null).toBe(expectedVerdict);
    expect(countsOf(report)).toEqual([...expectedCounts]);
  });

  it.each([
    ["Verdict: Not LGTM", "block"],
    ["Verdict: Do not LGTM", "block"],
    ["Verdict: Not a pass", "block"],
    ["## Verdict\nNot a pass", "block"],
  ] as const)("never reads negated positive verdicts as approve: %s", (markdown, expected) => {
    expect(parseCouncilReport(markdown).verdict?.kind).toBe(expected);
  });

  it.each([
    "This PR fixes the bug where requests failed on reconnect.",
    "The guard will reject invalid tokens before routing.",
    "This helper will pass the config object down to workers.",
    "Wait until the worker is blocked on I/O before retrying.",
    "Checked how the ready state propagates to child panes.",
    "I approved the previous version.",
    "The workflow requires two approved reviews.",
    "The worker is ready.",
    "Approved reviews are counted per seat.",
    "2 approved reviews are required.",
    "Approve once the retry test lands.",
    "The states are pending, approved, rejected, and expired.",
    "Runs wait until the queue is ready to merge.",
    "Seats that approve with comments are counted as warnings.",
  ])("does not infer a verdict from ordinary opening prose: %s", (prose) => {
    expect(parseCouncilReport(prose).verdict).toBeNull();
  });

  it.each([
    ["APPROVE", "APPROVE"],
    ["**Approved.** Clean diff.", "APPROVE"],
    ["\u2705 APPROVE (high confidence)", "APPROVE"],
    ["APPROVE: the retry path is sound.", "APPROVE"],
    ["I approve this change.", "APPROVE"],
    ["I would approve.", "APPROVE"],
    ["This PR is approved.", "APPROVE"],
    ["My verdict is approve.", "APPROVE"],
    ["Overall, LGTM with one small note on naming.", "APPROVE"],
    ["No blockers, APPROVE", "APPROVE"],
    ["Tests are thorough, LGTM.", "APPROVE"],
    ["Reviewed the full diff - approve.", "APPROVE"],
    ["Approve with nits.", "APPROVE WITH NITS"],
    ["Ready.", "READY"],
    ["This is ready to merge.", "READY"],
    ["Ship it!", "READY"],
  ] as const)("reads an opening line that states an approval: %s", (prose, label) => {
    expect(parseCouncilReport(prose).verdict?.label).toBe(label);
  });

  it("unwraps markdown links linearly on pathological repeated brackets without backtracking", () => {
    expect(stripInlineMarkdown("See [alpha](https://a.test) and [beta](https://b.test)")).toBe(
      "See alpha and beta",
    );
    expect(stripInlineMarkdown("[outer [inner](https://x.test) tail]")).toBe("[outer inner tail]");
    expect(stripInlineMarkdown("[".repeat(60_000))).toBe("[".repeat(60_000));
    expect(stripInlineMarkdown("[a](".repeat(16_000))).toBe("[a](".repeat(16_000));
    expect(stripInlineMarkdown(`${"[".repeat(30_000)}label](https://x.test)`)).toBe(
      `${"[".repeat(29_999)}label`,
    );
  });
});
