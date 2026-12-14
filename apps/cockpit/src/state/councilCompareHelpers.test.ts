import { describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import {
  buildCouncilCompareDigest,
  formatCouncilVerdictLabel,
  parseCouncilVerdict,
  readCouncilReview,
  type CouncilDigestSeat,
} from "./councilCompareHelpers.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";

const T0_MS = Date.parse("2026-11-27T10:00:00.000Z");
const DIGEST_MAX_CHARS = 6_000;

function makeEntry(
  overrides: Partial<FleetAgentEntry> & { readonly key: string },
): FleetAgentEntry {
  return {
    subagentId: overrides.key,
    owningThreadId: "thread-council",
    childThreadId: null,
    origin: "app_owned",
    waveId: "run-1:wave-0",
    waveOrder: 0,
    role: "reviewer",
    title: overrides.key,
    providerInstanceId: "codex",
    providerDriver: "codex",
    model: "gpt-6.2-astra",
    effort: null,
    status: "completed",
    phase: "completed",
    isActive: false,
    isFailed: false,
    isStopped: false,
    isPaused: false,
    pause: null,
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    planProgress: null,
    workingSet: [],
    tokenUsage: null,
    toolCount: 0,
    pendingActions: [],
    pendingActionCount: 0,
    operatorPendingActions: [],
    operatorPendingActionCount: 0,
    failureSummary: null,
    failureClass: null,
    promptPreview: "Review the patch",
    resultPreview: null,
    fullResult: null,
    turnItemId: null,
    nativeSessionId: null,
    startedAtMs: T0_MS,
    updatedAtMs: T0_MS + 10_000,
    completedAtMs: T0_MS + 10_000,
    ...overrides,
  };
}

function longReviewMarkdown(seatLabel: string): string {
  const item = (kind: string, index: number) =>
    `- ${seatLabel} ${kind} ${index}: ${"detailed explanation of the defect ".repeat(6)}`;
  return [
    "## Verdict",
    "BLOCK",
    "## Blockers",
    ...[1, 2, 3, 4, 5].map((index) => item("blocker", index)),
    "## Majors",
    ...[1, 2, 3, 4, 5].map((index) => item("major", index)),
  ].join("\n");
}

function makeSeat(
  title: string,
  markdown: string,
  overrides?: Partial<FleetAgentEntry> & { readonly hasFullReport?: boolean },
): CouncilDigestSeat {
  const { hasFullReport = true, ...entryOverrides } = overrides ?? {};
  return {
    entry: makeEntry({ key: title.toLowerCase().replace(/\s+/gu, "-"), title, ...entryOverrides }),
    verdict: parseCouncilVerdict(markdown),
    markdown,
    hasFullReport,
  };
}

function sectionFor(digest: string, title: string): string {
  const start = digest.indexOf(`### ${title} (`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = digest.indexOf("\n\n### ", start + 1);
  return digest.slice(start, next === -1 ? undefined : next);
}

describe("buildCouncilCompareDigest whole-round coverage", () => {
  it("keeps heading-free review evidence and the opposing seat's rationale", () => {
    const handoff = makeSeat("Handoff", "A retry can lose the draft in send.ts at line 42.");
    const digest = buildCouncilCompareDigest([
      {
        ...handoff,
        verdict: { ...handoff.verdict, label: "BLOCK", kind: "block", blockersCount: 1 },
      },
      makeSeat("Delivery", "APPROVE. Retries preserve queued text."),
    ]);

    expect(sectionFor(digest, "Handoff")).toContain("send.ts at line 42");
    expect(sectionFor(digest, "Delivery")).toContain("Retries preserve queued text.");
  });

  it("orders accepted findings across seats without merging conflicting advice at the same source", () => {
    const reviewSeat = (title: string, verdict: string, priority: string, issue: string) => {
      const review = readCouncilReview(undefined, {
        status: "accepted",
        sourceRunId: title,
        value: {
          verdict,
          findings: [
            null,
            { priority: "custom", issue: "Not a review" },
            { priority, issue, file: "draft.ts", line: 7 },
          ],
        },
      })!;
      return {
        ...makeSeat(title, "## Majors\n- Superseded prose"),
        verdict: review.verdict,
        review,
      };
    };
    const digest = buildCouncilCompareDigest([
      reviewSeat("Delivery", "approve", "minor", "Retry sooner"),
      reviewSeat("Durability", "block", "blocker", "Never retry"),
    ]);

    expect(digest).toContain("[Blocker]** Durability (BLOCK) · Never retry (draft.ts:7)");
    expect(digest).toContain("[Minor]** Delivery (APPROVE) · Retry sooner (draft.ts:7)");
    expect(digest.indexOf("Never retry")).toBeLessThan(digest.indexOf("Retry sooner"));
    expect(digest).not.toContain("Not a review");
    expect(digest).not.toContain("Superseded prose");
  });

  it("covers all 6 seats with a per-seat budget, names the preview-only seat, and reports post-truncation coverage", () => {
    const fullSeats = [1, 2, 3, 4, 5].map((index) =>
      makeSeat(`Seat ${index}`, longReviewMarkdown(`S${index}`)),
    );
    const previewSeat = makeSeat("Seat 6", "## Blockers\n- Preview-only blocker note", {
      hasFullReport: false,
    });

    const digest = buildCouncilCompareDigest([...fullSeats, previewSeat]);

    expect(digest.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    for (const index of [1, 2, 3, 4, 5, 6]) {
      expect(digest).toContain(`| Seat ${index} |`);
    }
    expect(digest).toContain("**Coverage:** 6 seats · 5 full reports · 1 missing · 5 truncated");
    expect(digest).toContain("Missing: Seat 6 (preview only)");
    expect(digest).toContain("Truncated: Seat 1, Seat 2, Seat 3, Seat 4, Seat 5");

    // Seats 4-6 keep their own findings instead of being tail-chopped off the end.
    expect(digest).toContain("S4 blocker 1");
    expect(digest).toContain("S5 blocker 1");
    expect(digest).toContain(
      "### Seat 6 (BLOCK, preview only)\n- **[Blocker]** Preview-only blocker note",
    );
    expect(digest.trimEnd().endsWith("Preview-only blocker note")).toBe(true);

    const fullSectionLengths = [1, 2, 3, 4, 5].map(
      (index) => sectionFor(digest, `Seat ${index}`).length,
    );
    expect(Math.max(...fullSectionLengths) - Math.min(...fullSectionLengths)).toBeLessThan(40);
    for (const index of [1, 2, 3, 4, 5]) {
      expect(sectionFor(digest, `Seat ${index}`).endsWith("…(truncated)")).toBe(true);
    }
  });

  it("reports every seat as full and untruncated when the round fits the budget", () => {
    const seats = [1, 2, 3, 4, 5, 6].map((index) =>
      makeSeat(`Seat ${index}`, `## Majors\n- Short finding ${index}`),
    );

    const digest = buildCouncilCompareDigest(seats);

    expect(digest).toContain("**Coverage:** 6 seats · 6 full reports\n");
    expect(digest).not.toContain("Missing:");
    expect(digest).not.toContain("Truncated:");
    for (const index of [1, 2, 3, 4, 5, 6]) {
      expect(digest).toContain(`- **[Major]** Short finding ${index}`);
    }
  });

  it("counts unresolved selected keys, running, empty, and failed seats in the denominator and names them", () => {
    const digest = buildCouncilCompareDigest(
      [
        makeSeat("Seat Done", "Migration plan looks good."),
        makeSeat("Seat Running", "", { hasFullReport: false, isActive: true, status: "running" }),
        makeSeat("Seat Empty", "", { hasFullReport: false }),
        makeSeat("Seat Failed", "Timed out while running tests.", {
          isFailed: true,
          status: "failed",
        }),
      ],
      ["seat-gone"],
    );

    expect(digest).toContain("**Coverage:** 5 seats · 2 full reports · 3 missing · 1 failed");
    expect(digest).toContain(
      "Missing: Seat Running (still running), Seat Empty (no report), seat-gone (not found)",
    );
    expect(digest).toContain("Failed: Seat Failed");
    expect(digest).toContain("| Seat Failed | Codex · gpt-6.2-astra | Failed | 10s |");
  });

  it.each(["Seat 99 review of the active provider session", "X".repeat(512)])(
    "preserves a late blocker and the verdict split in an overflowing seat table (case %#)",
    (blockerTitle) => {
      const seats = Array.from({ length: 100 }, (_, index) => {
        const last = index === 99;
        const review = readCouncilReview(undefined, {
          status: "accepted",
          sourceRunId: String(index),
          value: {
            verdict: last ? "block" : "approve",
            findings: last
              ? [
                  {
                    priority: "blocker",
                    issue: "Draft lost",
                    file: "send.ts",
                    line: 42,
                    fix: "Keep the queue",
                  },
                ]
              : [],
          },
        })!;
        return {
          ...makeSeat(
            last ? blockerTitle : `Seat ${index} review of the active provider session`,
            "A long report. ".repeat(30),
            { seatIndex: index },
          ),
          review,
          verdict: review.verdict,
        };
      });
      const digest = buildCouncilCompareDigest(seats);
      expect(digest.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
      expect(digest).toContain("Split verdicts");
      expect(digest).toContain("99 approve");
      expect(digest).toContain("Blocking seat indexes: 99");
      expect(digest).toContain("Seat 99");
      expect(digest).toContain("Draft lost (send.ts:42)");
      expect(digest).toContain("Keep the queue");
      expect(digest).toContain("omitted");
    },
  );

  it("clips an oversized seat table at a row boundary instead of mid-row", () => {
    const seats = Array.from({ length: 120 }, (_, index) =>
      makeSeat(`Seat ${index}`, "Looks good."),
    );

    const digest = buildCouncilCompareDigest(seats);

    expect(digest.length).toBeLessThanOrEqual(DIGEST_MAX_CHARS);
    expect(digest.length).toBeGreaterThan(DIGEST_MAX_CHARS - 600);
    expect(digest.endsWith(" |")).toBe(true);
    expect(digest.split("\n").at(-1)).toMatch(/^\| Seat \d+ \| .* \| 10s \|$/u);
  });

  it("localizes known verdict display labels in Serbian while keeping parsing and digests invariant", async () => {
    try {
      await setLanguage("sr-Cyrl");
      expect(formatCouncilVerdictLabel("BLOCK")).toBe("БЛОКИРАЈ");
      expect(formatCouncilVerdictLabel("CHANGES REQUESTED")).toBe("ТРАЖЕНЕ ИЗМЕНЕ");
      expect(formatCouncilVerdictLabel("Pending")).toBe("На чекању");
      expect(formatCouncilVerdictLabel("Custom agent text")).toBe("Custom agent text");

      const verdict = parseCouncilVerdict("## Verdict\nCHANGES REQUESTED");
      expect(verdict.label).toBe("CHANGES REQUESTED");
      const digest = buildCouncilCompareDigest([makeSeat("Seat 1", "## Verdict\nAPPROVE")]);
      expect(digest).toContain("## Council Compare Digest");
      expect(digest).toContain("| Seat 1 |");
    } finally {
      await setLanguage("en");
    }
    expect(formatCouncilVerdictLabel("BLOCK")).toBe("BLOCK");
  });
});

describe("parseCouncilVerdict negation guards and prose extraction", () => {
  it.each([
    "This issue does not block merge.",
    "The formatting nit doesn't block release.",
    "Not a blocker for this milestone.",
    "No blockers identified.",
    "Non-blocking suggestion on naming.",
    "Can land without blocking downstream work.",
  ])("does not misclassify negated block phrase as BLOCK: %s", (line) => {
    const verdict = parseCouncilVerdict(line);
    expect(verdict.kind).not.toBe("block");
    expect(verdict.label).not.toBe("BLOCK");
  });

  it.each([
    "I don't approve this change.",
    "Do not approve until tests cover retries.",
    "I cannot approve without a migration.",
    "Can't approve in its current state.",
    "Won't approve while sockets leak.",
    "Verdict: not approved.",
    "Unable to approve without verification.",
  ])("maps explicit disapproval to BLOCK and never APPROVE: %s", (line) => {
    const verdict = parseCouncilVerdict(line);
    expect(verdict.kind).toBe("block");
    expect(verdict.label).toBe("BLOCK");
  });

  it.each([
    "The parser does not fail on empty lines.",
    "No failures observed in the test suite.",
    "Retry handling did not fail under load.",
  ])("does not misclassify negated fail phrase as FAIL: %s", (line) => {
    const verdict = parseCouncilVerdict(line);
    expect(verdict.kind).not.toBe("block");
    expect(verdict.label).not.toBe("FAIL");
  });

  it.each([
    "The smoke suite does not pass.",
    "Integration tests did not pass.",
    "CI is not passing on Linux.",
  ])("maps negated pass phrase to FAIL (block) and never PASS: %s", (line) => {
    const verdict = parseCouncilVerdict(line);
    expect(verdict.kind).toBe("block");
    expect(verdict.label).toBe("FAIL");
  });

  it.each([
    "No changes requested.",
    "No changes needed after the latest commit.",
    "Does not need changes.",
  ])("does not misclassify negated changes phrase as CHANGES REQUESTED: %s", (line) => {
    const verdict = parseCouncilVerdict(line);
    expect(verdict.kind).not.toBe("changes");
    expect(verdict.label).not.toBe("CHANGES REQUESTED");
  });

  it("preserves positive verdicts alongside negated phrases", () => {
    expect(parseCouncilVerdict("No blockers and no changes needed. APPROVE.")).toMatchObject({
      kind: "approve",
      label: "APPROVE",
    });
    expect(parseCouncilVerdict("Does not block merge; LGTM.")).toMatchObject({
      kind: "approve",
      label: "APPROVE",
    });
    expect(parseCouncilVerdict("Did not fail; all checks pass.")).toMatchObject({
      kind: "approve",
      label: "PASS",
    });
  });

  it("extracts prose paragraphs under severity headings and skips none placeholders", () => {
    const proseReport = [
      "## Verdict",
      "BLOCK",
      "",
      "## Blockers",
      "The retry loop leaks open sockets when upstream closes early.",
      "",
      "Second blocker paragraph describing unbounded buffer growth.",
      "",
      "## Majors",
      "None.",
      "",
      "## Minors",
      "No minors found.",
    ].join("\n");

    const verdict = parseCouncilVerdict(proseReport);
    expect(verdict).toEqual({
      label: "BLOCK",
      kind: "block",
      blockersCount: 2,
      majorsCount: 0,
      minorsCount: 0,
    });

    const digest = buildCouncilCompareDigest([makeSeat("Prose Seat", proseReport)]);
    expect(digest).toContain(
      "- **[Blocker]** The retry loop leaks open sockets when upstream closes early.",
    );
    expect(digest).toContain(
      "- **[Blocker]** Second blocker paragraph describing unbounded buffer growth.",
    );

    const placeholderReport = [
      "## Verdict",
      "APPROVE",
      "",
      "## Blockers",
      "No blockers.",
      "",
      "## Majors",
      "N/A",
      "",
      "## Minors",
      "None found.",
    ].join("\n");
    expect(parseCouncilVerdict(placeholderReport)).toEqual({
      label: "APPROVE",
      kind: "approve",
      blockersCount: 0,
      majorsCount: 0,
      minorsCount: 0,
    });
  });

  it.each([
    ["Tests have not yet passed.", "FAIL"],
    ["CI still hasn't passed on main.", "FAIL"],
    ["I cannot yet approve this revision.", "BLOCK"],
    ["This PR is not really approved.", "BLOCK"],
  ] as const)(
    "handles intervening adverbs and contractions in negated approval/pass phrases: %s",
    (line, expectedLabel) => {
      const verdict = parseCouncilVerdict(line);
      expect(verdict.kind).toBe("block");
      expect(verdict.label).toBe(expectedLabel);
    },
  );

  it("treats clearance prose under severity headings as non-blocking clearances and never generates BLOCK", () => {
    const clearanceReport = [
      "## Blockers",
      "No blockers found in this revision.",
      "",
      "This does not block merge.",
      "",
      "Nothing blocking.",
      "",
      "## Majors",
      "No major issues found.",
    ].join("\n");

    const verdict = parseCouncilVerdict(clearanceReport);
    expect(verdict.kind).not.toBe("block");
    expect(verdict.kind).not.toBe("changes");
    expect(verdict.blockersCount).toBe(0);
    expect(verdict.majorsCount).toBe(0);
  });
});
