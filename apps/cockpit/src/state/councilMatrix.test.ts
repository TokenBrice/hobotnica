import type { WireDelegatedStructuredResult } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import {
  buildCouncilMatrix,
  computeCouncilRoundDelta,
  createCouncilMatrixBuilder,
  councilSeverityPips,
  formatCouncilCellLabel,
  formatCouncilSeverityLabel,
  formatCouncilTopicLabel,
  resolveDefaultCouncilFocus,
  selectCappedCouncilSeatKeys,
  selectCouncilBlockerTargets,
  type CouncilMatrixInput,
} from "./councilMatrix.ts";
import type { FleetAgentEntry } from "./fleetReducer.ts";

const T0_MS = Date.parse("2026-12-01T10:00:00.000Z");

function makeAgent(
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
    model: "gpt-6.2-sol",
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

function seat(
  agent: Partial<FleetAgentEntry> & { readonly key: string },
  reportMarkdown: string,
  structuredResult: WireDelegatedStructuredResult | null = null,
): CouncilMatrixInput {
  return { agent: makeAgent(agent), reportMarkdown, structuredResult };
}

const CLAUDE_REPORT = [
  "# Review",
  "",
  "Overall the change is close.",
  "",
  "## Verdict",
  "BLOCK",
  "",
  "## Blockers",
  "### Auth token handling",
  "The refresh token is written to logs in plain text.",
  "```ts",
  "logger.info({ token });",
  "```",
  "",
  "## Majors",
  "- **Error paths**: retries swallow the original error.",
  "",
  "## Test coverage",
  "Coverage looks good for the happy path.",
].join("\n");

const CODEX_REPORT = [
  "## Verdict",
  "APPROVE",
  "",
  "## 1. Auth Token Handling (2)",
  "Looks good, tokens are redacted before logging.",
  "",
  "## Error paths",
  "Minor: the retry message could be clearer.",
  "",
  "## Tests",
  "LGTM.",
].join("\n");

function alignedCouncil() {
  return buildCouncilMatrix([
    seat(
      {
        key: "seat-claude",
        title: "Claude seat",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        tokenUsage: { inputTokens: 1_200, outputTokens: 300 },
      },
      CLAUDE_REPORT,
    ),
    seat({ key: "seat-codex", title: "Codex seat" }, CODEX_REPORT),
  ]);
}

describe("buildCouncilMatrix", () => {
  it("aligns topics across differently numbered and nested Markdown headings", () => {
    const matrix = alignedCouncil();

    expect(matrix.rows.map((row) => row.topicLabel)).toEqual([
      "Auth token handling",
      "Error paths",
      "Test coverage",
    ]);
    const [auth, errors, tests] = matrix.rows;
    expect(auth!.cellsBySeatKey["seat-claude"]).toMatchObject({
      severity: "blocker",
      label: "The refresh token is written to logs in plain text.",
      codeSnippet: "logger.info({ token });",
      findingId: "seat-claude::auth token handling",
    });
    expect(auth!.cellsBySeatKey["seat-codex"]!.severity).toBe("pass");
    expect(auth).toMatchObject({ hasDivergence: true, highestSeverity: "blocker" });
    expect(errors!.cellsBySeatKey["seat-claude"]!.severity).toBe("major");
    expect(errors!.cellsBySeatKey["seat-codex"]!.severity).toBe("minor");
    expect(errors!.hasDivergence).toBe(true);
    expect(tests).toMatchObject({ hasDivergence: false, highestSeverity: "pass" });
  });

  it("derives seat identity, verdicts and split-verdict alignment math", () => {
    const matrix = alignedCouncil();

    expect(matrix.seats[0]).toMatchObject({
      key: "seat-claude",
      providerKey: "claude",
      providerColorVar: "var(--provider-claude)",
      modelLabel: "claude-opus-5-5 · high",
    });
    expect(matrix.seats[0]!.verdict).toMatchObject({ kind: "block", blockersCount: 1 });
    expect(matrix.seats[1]!.verdict.kind).toBe("approve");
    expect(matrix.splitVerdict).toBe(true);
    // Two of three rows split one-against-one; the third is unanimous: (0.5 + 0.5 + 1) / 3.
    expect(matrix.alignedPercent).toBe(67);
    expect(matrix.divergenceCount).toBe(2);
    expect(matrix.blockerCount).toBe(1);
    expect(resolveDefaultCouncilFocus(matrix)).toEqual({
      topicKey: "auth token handling",
      seatKey: "seat-claude",
    });
  });

  it("falls back to severity buckets when seat headings share no topic", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "a", title: "Seat A" },
        "## Database layer\nMissing index on users.email (major).",
      ),
      seat({ key: "b", title: "Seat B" }, "## UI polish\nButton misaligned, minor."),
    ]);

    expect(matrix.rows.map((row) => row.topicKey)).toEqual([
      "bucket:blockers",
      "bucket:majors",
      "bucket:minor-risks",
      "bucket:summary",
    ]);
    const majors = matrix.rows[1]!;
    expect(majors.cellsBySeatKey.a).toMatchObject({
      severity: "major",
      label: "Database layer: Missing index on users.email (major).",
    });
    expect(majors.cellsBySeatKey.b).toMatchObject({
      severity: "na",
      stance: "silent",
      label: "Not raised",
    });
    expect(matrix.rows[0]!.hasDivergence).toBe(false);
  });

  it("buckets plain severity sections and scores unanimous clean reviews as aligned", () => {
    const divergent = buildCouncilMatrix([
      seat(
        { key: "a" },
        "## Blockers\n- Missing migration for the users table.\n## Minor\n- Rename helper.",
      ),
      seat({ key: "b" }, "## Verdict\nAPPROVE\n## Summary\nSolid change, nothing blocking."),
    ]);
    expect(divergent.rows.map((row) => [row.topicLabel, row.hasDivergence])).toEqual([
      ["Blockers", true],
      ["Major Findings", false],
      ["Minor & Risks", true],
      ["Summary", true],
    ]);
    expect(divergent.rows[3]!.cellsBySeatKey.b).toMatchObject({
      severity: "pass",
      label: "APPROVE",
      excerpt: "Solid change, nothing blocking.",
    });
    expect(divergent.alignedPercent).toBe(50);

    const unanimous = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\n\nLGTM"),
      seat({ key: "b" }, "## Verdict\nAPPROVE\n\nShip it."),
    ]);
    expect(unanimous.alignedPercent).toBe(100);
    expect(unanimous.splitVerdict).toBe(false);
    expect(unanimous.divergenceCount).toBe(0);
  });

  it("reads structured findings and sections ahead of report prose", () => {
    const structured: WireDelegatedStructuredResult = {
      status: "accepted",
      sourceRunId: "run-a",
      value: {
        verdict: "block",
        summary: "One injection bug.",
        findings: [
          {
            priority: "blocker",
            issue: "SQL injection in search",
            file: "src/search.ts",
            line: 42,
            fix: "Use bound parameters",
            topic: "Search query",
            snippet: "db.raw(`SELECT * FROM t WHERE q = '${q}'`)",
          },
          { priority: "minor", issue: "Typo in usage text", file: "README.md" },
        ],
      },
    };
    const matrix = buildCouncilMatrix([
      seat({ key: "a", title: "Structured seat" }, "ignored prose", structured),
      seat(
        { key: "b", title: "Prose seat" },
        "## Search Query\nParameterized already, looks good.",
      ),
    ]);

    expect(matrix.seats[0]!.verdict).toMatchObject({ kind: "block", blockersCount: 1 });
    const search = matrix.rows.find((row) => row.topicLabel === "Search query")!;
    expect(search.cellsBySeatKey.a).toMatchObject({
      severity: "blocker",
      label: "SQL injection in search",
      excerpt: "SQL injection in search · src/search.ts:42 · Fix: Use bound parameters",
      codeSnippet: "db.raw(`SELECT * FROM t WHERE q = '${q}'`)",
    });
    expect(search.cellsBySeatKey.b!.severity).toBe("pass");
    const readme = matrix.rows.find((row) => row.topicKey === "file:readme.md")!;
    expect(readme.cellsBySeatKey.a!.severity).toBe("minor");
    expect(readme.cellsBySeatKey.b).toMatchObject({ severity: "na", label: "Not raised" });
  });

  it("keeps running and failed seats out of the consensus math", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "a" }, "## Auth\nCritical: token leak."),
      seat({ key: "b" }, "## Auth\nBlocker: token leak in logs."),
      seat({ key: "c", isActive: true, status: "running", phase: "thinking" }, ""),
      seat({ key: "d", isFailed: true, status: "failed" }, ""),
    ]);

    const auth = matrix.rows[0]!;
    expect(auth.cellsBySeatKey.c).toMatchObject({ severity: "na", label: "Still running" });
    expect(auth.cellsBySeatKey.d).toMatchObject({ severity: "na", label: "Seat failed" });
    expect(auth.hasDivergence).toBe(false);
    expect(matrix.alignedPercent).toBe(100);
  });
});

describe("severity inference through buildCouncilMatrix", () => {
  it("honours leading tags and negated issue phrases", () => {
    const seat = makeAgent({ key: "seat-1", title: "Reviewer", providerDriver: "claudeAgent" });
    const matrix = buildCouncilMatrix([
      {
        agent: seat,
        structuredResult: null,
        reportMarkdown: [
          "## Minor case",
          "Minor: this could become a risk later",
          "",
          "## Clean case",
          "No blockers found here.",
          "",
          "## Race case",
          "No blockers, but a race condition in refresh.",
          "",
          "## Note case",
          "Consider extracting a helper.",
        ].join("\n"),
      },
    ]);
    const severityOf = (label: string) =>
      matrix.rows.find((row) => row.topicLabel === label)?.cellsBySeatKey["seat-1"]?.severity;
    expect(severityOf("Minor case")).toBe("minor");
    expect(severityOf("Clean case")).toBe("pass");
    expect(severityOf("Race case")).toBe("risk");
    expect(severityOf("Note case")).toBe("note");
  });
});

describe("severity pips and localization", () => {
  it("maps severities to three, two or one pip", () => {
    expect(councilSeverityPips("blocker")).toBe(3);
    expect(councilSeverityPips("major")).toBe(2);
    expect(councilSeverityPips("risk")).toBe(2);
    expect(councilSeverityPips("minor")).toBe(1);
    expect(councilSeverityPips("pass")).toBe(0);
  });

  it("localizes built-in matrix display labels in Serbian without altering agent topics", async () => {
    try {
      await setLanguage("sr-Cyrl");
      expect(formatCouncilSeverityLabel("blocker")).toBe("БЛОКЕР");
      expect(formatCouncilSeverityLabel("na")).toBe("Н/П");
      expect(formatCouncilTopicLabel("bucket:blockers", "Blockers")).toBe("Блокери");
      expect(formatCouncilTopicLabel("auth token handling", "Auth token handling")).toBe(
        "Auth token handling",
      );
      expect(
        formatCouncilCellLabel(
          {
            seatKey: "a",
            severity: "na",
            stance: "silent",
            label: "Still running",
            excerpt: "",
            codeSnippet: null,
            findingId: "a::t",
          },
          "t",
        ),
      ).toBe("Још ради");
      expect(
        formatCouncilCellLabel(
          {
            seatKey: "a",
            severity: "blocker",
            stance: "raised",
            label: "Still running",
            excerpt: "Agent prose",
            codeSnippet: null,
            findingId: "a::t",
          },
          "t",
        ),
      ).toBe("Still running");
    } finally {
      await setLanguage("en");
    }
    expect(formatCouncilSeverityLabel("blocker")).toBe("BLOCKER");
    expect(formatCouncilTopicLabel("bucket:blockers", "Blockers")).toBe("Blockers");
  });

  it("preserves verbatim seatIndex including 0, separates blocking/failed/approval states, and surfaces 40-seat blockers 22/31/38", () => {
    const inputs: CouncilMatrixInput[] = Array.from({ length: 40 }, (_, index) => {
      const seatNumber = index + 1;
      const recordedIndex = index === 0 ? 0 : seatNumber;
      const isBlocker = seatNumber === 22 || seatNumber === 31 || seatNumber === 38;
      const isFailed = seatNumber === 5;
      const isApproval = seatNumber === 9;
      return {
        agent: makeAgent({
          key: `seat-${seatNumber}`,
          subagentId: `task-${seatNumber}`,
          title: `Reviewer ${seatNumber}`,
          seatIndex: recordedIndex,
          isFailed,
          status: isFailed ? "failed" : isApproval ? "waiting" : "completed",
          phase: isFailed ? "failed" : isApproval ? "awaiting_approval" : "completed",
          isActive: isApproval,
          operatorPendingActionCount: isApproval ? 1 : 0,
        }),
        needsOperatorAttention: isApproval,
        reportMarkdown: isBlocker
          ? `## Verdict\nBLOCK\n## Blockers\n### Finding ${seatNumber}\nCritical regression in seat ${seatNumber}.`
          : isFailed || isApproval
            ? ""
            : "## Verdict\nAPPROVE\n## Summary\nLooks good.",
        structuredResult: null,
      };
    });

    const matrix = buildCouncilMatrix(inputs);
    expect(matrix.seats[0]!.seatIndex).toBe(0);
    expect(matrix.seats[21]!.seatIndex).toBe(22);
    expect(matrix.seats[4]!.exceptionKind).toBe("failed");
    expect(matrix.seats[8]!.exceptionKind).toBe("approval");
    expect(matrix.seats[21]!.exceptionKind).toBe("blocking");
    expect(matrix.seats[0]!.exceptionKind).toBe("none");

    const blockers = selectCouncilBlockerTargets(matrix);
    expect(blockers.map((b) => [b.seatIndex, b.seatKey, b.findingLabel])).toEqual([
      [22, "seat-22", "Finding 22: Critical regression in seat 22."],
      [31, "seat-31", "Finding 31: Critical regression in seat 31."],
      [38, "seat-38", "Finding 38: Critical regression in seat 38."],
    ]);

    const capped = selectCappedCouncilSeatKeys(matrix.seats, 16, "seat-31", ["seat-1", "seat-2"]);
    expect(capped).toHaveLength(16);
    expect(capped).toContain("seat-5");
    expect(capped).toContain("seat-9");
    expect(capped).toContain("seat-22");
    expect(capped).toContain("seat-31");
    expect(capped).toContain("seat-38");
    expect(capped.slice(0, 2)).toEqual(["seat-1", "seat-2"]);
    expect(selectCappedCouncilSeatKeys(matrix.seats, 3, "seat-38", [])).toEqual([
      "seat-5",
      "seat-9",
      "seat-38",
    ]);
  });
});

describe("prose finding extraction, silent-vs-pass consensus, focus and R1->R2 deltas", () => {
  it("extracts prose paragraphs under severity headings while skipping none placeholders", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "seat-a", title: "Seat A" },
        [
          "## Verdict",
          "BLOCK",
          "",
          "## Blockers",
          "The retry loop leaks open sockets when upstream closes early.",
          "",
          "## Risks",
          "Connection pool can starve under burst traffic.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b", title: "Seat B" },
        [
          "## Verdict",
          "APPROVE",
          "",
          "## Blockers",
          "None.",
          "",
          "## Risks",
          "No risks identified.",
        ].join("\n"),
      ),
    ]);

    expect(matrix.seats[0]!.verdict).toMatchObject({ kind: "block", blockersCount: 1 });
    expect(matrix.seats[1]!.verdict).toMatchObject({ kind: "approve", blockersCount: 0 });
    expect(matrix.blockerCount).toBe(1);

    const blockersRow = matrix.rows.find((row) => row.topicKey === "bucket:blockers")!;
    expect(blockersRow.cellsBySeatKey["seat-a"]).toMatchObject({
      severity: "blocker",
      stance: "raised",
      label: "The retry loop leaks open sockets when upstream closes early.",
    });
    expect(blockersRow.cellsBySeatKey["seat-b"]).toMatchObject({
      severity: "pass",
      stance: "explicit_pass",
      label: "None found",
    });

    const risksRow = matrix.rows.find((row) => row.topicKey === "bucket:minor-risks")!;
    expect(risksRow.cellsBySeatKey["seat-a"]).toMatchObject({
      severity: "risk",
      stance: "raised",
      label: "Connection pool can starve under burst traffic.",
    });
    expect(risksRow.cellsBySeatKey["seat-b"]).toMatchObject({
      severity: "pass",
      stance: "explicit_pass",
    });

    const singleProse = buildCouncilMatrix([
      seat(
        { key: "seat-c", title: "Seat C" },
        [
          "## Verdict",
          "BLOCK",
          "",
          "## Critical",
          "Auth header bypasses signature verification.",
          "",
          "## Concerns",
          "Retry jitter is deterministic across workers.",
          "",
          "## Findings",
          "None.",
        ].join("\n"),
      ),
    ]);
    expect(singleProse.blockerCount).toBe(1);
    expect(
      singleProse.rows.find((row) => row.topicKey === "bucket:blockers")?.cellsBySeatKey["seat-c"],
    ).toMatchObject({
      severity: "blocker",
      stance: "raised",
      label: "Auth header bypasses signature verification.",
    });
    expect(
      singleProse.rows.find((row) => row.topicKey === "bucket:minor-risks")?.cellsBySeatKey[
        "seat-c"
      ],
    ).toMatchObject({
      severity: "risk",
      stance: "raised",
      label: "Retry jitter is deterministic across workers.",
    });
  });

  it("separates silent/unraised cells from explicit pass and never inflates agreement", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "seat-a", title: "Seat A" },
        [
          "## Verdict",
          "BLOCK",
          "## Auth",
          "Looks good, tokens are redacted.",
          "## Retry leak",
          "Blocker: retry loop leaks open sockets.",
          "## Docs",
          "Looks good.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b", title: "Seat B" },
        ["## Verdict", "APPROVE", "## Auth", "Verified, looks good."].join("\n"),
      ),
      seat(
        { key: "seat-c", title: "Seat C" },
        ["## Verdict", "APPROVE", "## Auth", "LGTM."].join("\n"),
      ),
    ]);

    const auth = matrix.rows.find((row) => row.topicKey === "auth")!;
    const retryLeak = matrix.rows.find((row) => row.topicKey === "retry leak")!;
    const docs = matrix.rows.find((row) => row.topicKey === "docs")!;

    expect(auth.cellsBySeatKey["seat-a"]!.stance).toBe("explicit_pass");
    expect(auth.cellsBySeatKey["seat-b"]!.stance).toBe("explicit_pass");
    expect(auth.cellsBySeatKey["seat-c"]!.stance).toBe("explicit_pass");
    expect(auth.hasDivergence).toBe(false);

    // Retry leak: 1 blocker raised, 2 silent -> silent seats MUST NOT form a 2/3 majority.
    expect(retryLeak.cellsBySeatKey["seat-a"]).toMatchObject({
      severity: "blocker",
      stance: "raised",
    });
    expect(retryLeak.cellsBySeatKey["seat-b"]).toMatchObject({
      severity: "na",
      stance: "silent",
      label: "Not raised",
    });
    expect(retryLeak.cellsBySeatKey["seat-c"]!.stance).toBe("silent");
    expect(retryLeak.hasDivergence).toBe(true);

    // Docs: 1 explicit_pass, 2 silent -> silent seats MUST NOT agree with pass.
    expect(docs.cellsBySeatKey["seat-a"]!.stance).toBe("explicit_pass");
    expect(docs.cellsBySeatKey["seat-b"]!.stance).toBe("silent");
    expect(docs.cellsBySeatKey["seat-c"]!.stance).toBe("silent");

    // Row agreements: Auth = 3/3 (1.0), Retry leak = 1/3, Docs = 1/3 -> mean = 5/9 -> 56%.
    expect(matrix.alignedPercent).toBe(56);
    expect(matrix.roundSummary).toMatchObject({
      outcome: "hold",
      consensusState: "lone_blocker",
      loneBlockerSeatKeys: ["seat-a"],
      counts: {
        approve: 2,
        caution: 0,
        changes: 0,
        block: 1,
        pending: 0,
        failed: 0,
        ready: 3,
        total: 3,
      },
    });
  });

  it("never returns full_consensus with fewer than 2 ready verdicts or pending/failed/missing seats", () => {
    const singleSeat = buildCouncilMatrix([seat({ key: "a" }, "## Verdict\nAPPROVE\nLGTM.")]);
    expect(singleSeat.alignedPercent).toBe(0);
    expect(singleSeat.roundSummary.consensusState).toBe("insufficient");

    const withPending = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "b" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "c", isActive: true, status: "running", phase: "thinking" }, ""),
    ]);
    expect(withPending.roundSummary.consensusState).toBe("pending");
    expect(withPending.roundSummary.outcome).toBe("pending");
    expect(withPending.roundSummary.counts).toMatchObject({
      approve: 2,
      pending: 1,
      ready: 2,
      total: 3,
    });

    const withLoading = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "b" }, "## Verdict\nAPPROVE\nLGTM."),
      {
        agent: makeAgent({ key: "c" }),
        reportMarkdown: "",
        structuredResult: null,
        isLoading: true,
      },
    ]);
    expect(withLoading.roundSummary.consensusState).toBe("pending");

    const withFailed = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "b" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "c", isFailed: true, status: "failed" }, ""),
    ]);
    expect(withFailed.roundSummary.consensusState).toBe("majority");
    expect(withFailed.roundSummary.outcome).toBe("mixed");

    const withMissing = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "b" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "c" }, ""),
    ]);
    expect(withMissing.roundSummary.consensusState).toBe("majority");

    const fullConsensus = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\n## Auth\nLooks good."),
      seat({ key: "b" }, "## Verdict\nAPPROVE\n## Auth\nVerified."),
    ]);
    expect(fullConsensus.roundSummary).toMatchObject({
      outcome: "approve",
      consensusState: "full_consensus",
      loneBlockerSeatKeys: [],
      counts: {
        approve: 2,
        caution: 0,
        changes: 0,
        block: 0,
        pending: 0,
        failed: 0,
        ready: 2,
        total: 2,
      },
    });

    const splitRound = buildCouncilMatrix([
      seat({ key: "a" }, "## Verdict\nAPPROVE\n## Auth\nLooks good."),
      seat({ key: "b" }, "## Verdict\nCHANGES REQUESTED\n## Auth\nMajor: handle expired tokens."),
    ]);
    expect(splitRound.roundSummary).toMatchObject({
      outcome: "changes",
      consensusState: "split",
      loneBlockerSeatKeys: [],
    });
  });

  it("resolveDefaultCouncilFocus strictly prioritizes blockers over minor divergences", () => {
    const unanimousBlockerWithMinorDivergence = buildCouncilMatrix([
      seat(
        { key: "seat-a" },
        [
          "## Verdict",
          "BLOCK",
          "## Formatting",
          "Minor: rename local variable.",
          "## Socket leak",
          "Blocker: retry loop leaks open sockets.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b" },
        [
          "## Verdict",
          "BLOCK",
          "## Formatting",
          "Looks good.",
          "## Socket leak",
          "Critical: sockets stay open on upstream close.",
        ].join("\n"),
      ),
    ]);

    expect(resolveDefaultCouncilFocus(unanimousBlockerWithMinorDivergence)).toEqual({
      topicKey: "socket leak",
      seatKey: "seat-a",
    });

    const loneBlockerPriority = buildCouncilMatrix([
      seat(
        { key: "seat-a" },
        [
          "## Verdict",
          "APPROVE",
          "## Naming",
          "Minor: nitpick on helper name.",
          "## Auth",
          "Looks good.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b" },
        [
          "## Verdict",
          "BLOCK",
          "## Naming",
          "Looks good.",
          "## Auth",
          "Blocker: token leaked in logs.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-c" },
        ["## Verdict", "APPROVE", "## Naming", "Looks good.", "## Auth", "Looks good."].join("\n"),
      ),
    ]);

    expect(resolveDefaultCouncilFocus(loneBlockerPriority)).toEqual({
      topicKey: "auth",
      seatKey: "seat-b",
    });

    const majorOverMinorDivergence = buildCouncilMatrix([
      seat(
        { key: "seat-a" },
        [
          "## Verdict",
          "CHANGES REQUESTED",
          "## Formatting",
          "Minor: spacing nit.",
          "## Error handling",
          "Major: retries swallow errors.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b" },
        [
          "## Verdict",
          "CHANGES REQUESTED",
          "## Formatting",
          "Looks good.",
          "## Error handling",
          "Major: errors are dropped on retry.",
        ].join("\n"),
      ),
    ]);

    expect(resolveDefaultCouncilFocus(majorOverMinorDivergence)).toEqual({
      topicKey: "error handling",
      seatKey: "seat-a",
    });

    expect(resolveDefaultCouncilFocus(buildCouncilMatrix([]))).toEqual({
      topicKey: null,
      seatKey: null,
    });
  });

  it("computeCouncilRoundDelta classifies resolved, persistent, and new findings across R1 -> R2", () => {
    const r1 = buildCouncilMatrix([
      seat(
        { key: "a" },
        [
          "## Verdict",
          "BLOCK",
          "## Auth token leak",
          "Blocker: refresh token is logged in plain text.",
          "## Retry error paths",
          "Major: retries swallow the original error.",
          "## Cache staleness",
          "Risk: race condition during logout.",
        ].join("\n"),
      ),
      seat(
        { key: "b" },
        [
          "## Verdict",
          "CHANGES REQUESTED",
          "## Auth token leak",
          "Blocker: redact token before logging.",
          "## Retry error paths",
          "Major: preserve cause on retry.",
          "## Cache staleness",
          "Looks good.",
        ].join("\n"),
      ),
    ]);

    expect(computeCouncilRoundDelta(null, r1)).toBeNull();

    const r2 = buildCouncilMatrix([
      seat(
        { key: "a" },
        [
          "## Verdict",
          "CHANGES REQUESTED",
          // Resolved: dropped to pass
          "## Auth token leak",
          "Verified, tokens are now redacted.",
          // Persistent via strong token Jaccard overlap ("retry error paths" <-> "retry error handling paths")
          "## Retry error handling paths",
          "Major: still drops nested error cause.",
          // New finding introduced in R2
          "## Webhook timeout",
          "Risk: missing timeout on outbound webhook call.",
        ].join("\n"),
      ),
      seat(
        { key: "b" },
        [
          "## Verdict",
          "APPROVE",
          "## Auth token leak",
          "Looks good.",
          "## Retry error handling paths",
          "Looks good.",
          "## Webhook timeout",
          "Looks good.",
        ].join("\n"),
      ),
    ]);

    const delta = computeCouncilRoundDelta(r1, r2)!;
    expect(delta).not.toBeNull();
    expect(delta.statusByTopicKey).toEqual({
      "retry error handling paths": "persistent",
      "webhook timeout": "new",
    });
    expect(delta.resolvedTopics).toEqual([
      {
        topicKey: "auth token leak",
        topicLabel: "Auth token leak",
        previousSeverity: "blocker",
      },
      {
        topicKey: "cache staleness",
        topicLabel: "Cache staleness",
        previousSeverity: "risk",
      },
    ]);
    expect(delta.counts).toEqual({
      resolved: 2,
      persistent: 1,
      newCount: 1,
    });
    expect(delta.resolvedDeferred).toBe(false);
  });

  it("shares negation handling with intervening adverbs and contractions so 'not yet passed' + 'passed' never yields FULL CONSENSUS", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "seat-a" }, "## Tests\nTests have not yet passed."),
      seat({ key: "seat-b" }, "## Tests\nTests passed."),
    ]);

    const testsRow = matrix.rows.find((row) => row.topicKey === "tests")!;
    expect(testsRow.cellsBySeatKey["seat-a"]).toMatchObject({
      severity: "blocker",
      stance: "raised",
    });
    expect(testsRow.cellsBySeatKey["seat-b"]).toMatchObject({
      severity: "pass",
      stance: "explicit_pass",
    });
    expect(testsRow.hasDivergence).toBe(true);
    expect(matrix.roundSummary.consensusState).not.toBe("full_consensus");
    expect(matrix.roundSummary.outcome).toBe("hold");

    const variants = buildCouncilMatrix([
      seat(
        { key: "seat-v" },
        [
          "## Build",
          "Build still hasn't passed.",
          "## Auth",
          "I cannot yet approve this change.",
          "## Release",
          "Not really approved for production.",
        ].join("\n"),
      ),
    ]);
    for (const row of variants.rows) {
      expect(row.cellsBySeatKey["seat-v"]!.severity).not.toBe("pass");
      expect(row.cellsBySeatKey["seat-v"]!.stance).toBe("raised");
    }
  });

  it("treats clearance prose under severity headings as explicit clearances and never produces HOLD", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "seat-a" },
        [
          "## Verdict",
          "APPROVE",
          "## Blockers",
          "No blockers found in this revision.",
          "## Majors",
          "No major issues found.",
        ].join("\n"),
      ),
      seat(
        { key: "seat-b" },
        [
          "## Verdict",
          "APPROVE",
          "## Blockers",
          "This does not block merge.",
          "## Majors",
          "Nothing blocking.",
        ].join("\n"),
      ),
    ]);

    expect(matrix.blockerCount).toBe(0);
    expect(matrix.roundSummary.outcome).toBe("approve");
    expect(matrix.roundSummary.consensusState).toBe("full_consensus");
    const blockersRow = matrix.rows.find((row) => row.topicKey === "bucket:blockers")!;
    expect(blockersRow.cellsBySeatKey["seat-a"]).toMatchObject({
      severity: "pass",
      stance: "explicit_pass",
      sourceHeadingKey: "blockers",
    });
    expect(blockersRow.cellsBySeatKey["seat-b"]).toMatchObject({
      severity: "pass",
      stance: "explicit_pass",
      sourceHeadingKey: "blockers",
    });
  });

  it("never invents explicit passes on bare approvals in bucket mode and excludes empty buckets from alignment", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "seat-blocker" }, "## Verdict\nBLOCK\n## Blockers\n- Socket leak in retry loop."),
      seat({ key: "seat-ok-1" }, "## Verdict\nAPPROVE\nLGTM."),
      seat({ key: "seat-ok-2" }, "## Verdict\nAPPROVE\nShip it."),
    ]);

    const blockersRow = matrix.rows.find((row) => row.topicKey === "bucket:blockers")!;
    expect(blockersRow.cellsBySeatKey["seat-blocker"]).toMatchObject({
      severity: "blocker",
      stance: "raised",
    });
    expect(blockersRow.cellsBySeatKey["seat-ok-1"]).toMatchObject({
      severity: "na",
      stance: "silent",
      label: "Not raised",
    });
    expect(blockersRow.cellsBySeatKey["seat-ok-2"]).toMatchObject({
      severity: "na",
      stance: "silent",
      label: "Not raised",
    });
    // Only bucket:blockers (1/3) and bucket:summary (2/3) have coverage -> mean 50%, not 83%.
    expect(matrix.alignedPercent).toBe(50);
  });

  it("restricts split detection, blocker counts, and lone-blocker verdicts to ready seats even when a failed seat has partial blocker text", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "seat-ok-1" }, "## Verdict\nAPPROVE\n## Summary\nLooks good."),
      seat({ key: "seat-ok-2" }, "## Verdict\nAPPROVE\n## Summary\nShip it."),
      seat(
        { key: "seat-failed", isFailed: true, status: "failed", phase: "failed" },
        "## Verdict\nBLOCK\n## Blockers\n- Partial crash output mentioning critical blocker",
      ),
    ]);

    expect(matrix.splitVerdict).toBe(false);
    expect(matrix.blockerCount).toBe(0);
    expect(matrix.roundSummary.loneBlockerSeatKeys).toEqual([]);
    expect(matrix.roundSummary.outcome).toBe("mixed");
    expect(matrix.roundSummary.consensusState).toBe("majority");
    expect(matrix.roundSummary.counts).toMatchObject({
      approve: 2,
      block: 0,
      failed: 1,
      ready: 2,
      total: 3,
    });
    const blockersRow = matrix.rows.find((row) => row.topicKey === "bucket:blockers")!;
    expect(blockersRow.cellsBySeatKey["seat-failed"]).toMatchObject({
      severity: "na",
      stance: "silent",
      label: "Seat failed",
    });
  });

  it("includes unresolvedSeatCount in round coverage and disallows FULL CONSENSUS", () => {
    const matrix = buildCouncilMatrix(
      [
        seat({ key: "seat-a" }, "## Verdict\nAPPROVE\n## Auth\nLooks good."),
        seat({ key: "seat-b" }, "## Verdict\nAPPROVE\n## Auth\nVerified."),
      ],
      { unresolvedSeatCount: 1 },
    );

    expect(matrix.roundSummary.counts).toMatchObject({
      approve: 2,
      ready: 2,
      total: 3,
    });
    expect(matrix.roundSummary.consensusState).toBe("majority");
    expect(matrix.roundSummary.outcome).toBe("mixed");
  });

  it("defers marking R1 findings resolved while R2 has pending, failed, missing, or unresolved seats", () => {
    const r1 = buildCouncilMatrix([
      seat({ key: "r1-a" }, "## Verdict\nBLOCK\n## Blockers\n- Socket leak in retry loop."),
      seat({ key: "r1-b" }, "## Verdict\nAPPROVE\n## Blockers\nNone."),
    ]);

    const pendingR2 = buildCouncilMatrix([
      seat({ key: "r2-a", isActive: true, status: "running", phase: "thinking" }, ""),
      seat({ key: "r2-b", isActive: true, status: "running", phase: "thinking" }, ""),
    ]);
    const pendingDelta = computeCouncilRoundDelta(r1, pendingR2)!;
    expect(pendingDelta.resolvedDeferred).toBe(true);
    expect(pendingDelta.resolvedTopics).toEqual([]);
    expect(pendingDelta.counts.resolved).toBe(0);

    const unresolvedR2 = buildCouncilMatrix(
      [seat({ key: "r2-a" }, "## Verdict\nAPPROVE\n## Blockers\nNone.")],
      { unresolvedSeatCount: 1 },
    );
    const unresolvedDelta = computeCouncilRoundDelta(r1, unresolvedR2)!;
    expect(unresolvedDelta.resolvedDeferred).toBe(true);
    expect(unresolvedDelta.resolvedTopics).toEqual([]);
    expect(unresolvedDelta.counts.resolved).toBe(0);
  });

  it("matches individual finding content across R1->R2 buckets so replacing a socket leak with cache corruption marks leak resolved and cache new", () => {
    const r1 = buildCouncilMatrix([
      seat(
        { key: "r1-a" },
        "## Verdict\nBLOCK\n## Blockers\n- Retry loop leaks open sockets when upstream closes early.",
      ),
      seat({ key: "r1-b" }, "## Verdict\nAPPROVE\n## Blockers\nNone."),
    ]);

    const r2Replaced = buildCouncilMatrix([
      seat(
        { key: "r2-a" },
        "## Verdict\nBLOCK\n## Blockers\n- Cache corruption during concurrent LRU eviction.",
      ),
      seat({ key: "r2-b" }, "## Verdict\nAPPROVE\n## Blockers\nNone."),
    ]);
    const replacedDelta = computeCouncilRoundDelta(r1, r2Replaced)!;
    expect(replacedDelta.resolvedDeferred).toBe(false);
    expect(replacedDelta.statusByTopicKey["bucket:blockers"]).toBe("new");
    expect(replacedDelta.counts).toEqual({ resolved: 1, persistent: 0, newCount: 1 });
    expect(replacedDelta.resolvedTopics).toEqual([
      {
        topicKey: "bucket:blockers",
        topicLabel: "Retry loop leaks open sockets when upstream closes early.",
        previousSeverity: "blocker",
      },
    ]);

    const r2Persistent = buildCouncilMatrix([
      seat(
        { key: "r2-a" },
        "## Verdict\nBLOCK\n## Blockers\n- Retry loop still leaks open sockets on early upstream close.",
      ),
      seat({ key: "r2-b" }, "## Verdict\nAPPROVE\n## Blockers\nNone."),
    ]);
    const persistentDelta = computeCouncilRoundDelta(r1, r2Persistent)!;
    expect(persistentDelta.statusByTopicKey["bucket:blockers"]).toBe("persistent");
    expect(persistentDelta.counts).toEqual({ resolved: 0, persistent: 1, newCount: 0 });
    expect(persistentDelta.resolvedTopics).toEqual([]);
  });

  it("stores each cell's actual sourceHeadingKey for bucket and topic sections", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "seat-a" },
        [
          "## Verdict",
          "BLOCK",
          "## Critical",
          "Auth signature verification bypassed.",
          "## Risks",
          "Connection pool can starve under burst traffic.",
        ].join("\n"),
      ),
    ]);

    expect(
      matrix.rows.find((row) => row.topicKey === "bucket:blockers")?.cellsBySeatKey["seat-a"]
        ?.sourceHeadingKey,
    ).toBe("critical");
    expect(
      matrix.rows.find((row) => row.topicKey === "bucket:minor-risks")?.cellsBySeatKey["seat-a"]
        ?.sourceHeadingKey,
    ).toBe("risks");
  });

  it("splits multi-bullet prompt sections into finding rows, clusters via file:line anchors, strips ordinals, and tracks lone high-criticality and unique escalations", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "opus", seatIndex: 0, title: "Opus 5.5" },
        [
          "## 1. Top highest-impact design & UX issues",
          "- **Stacked KPI header bands**: Hero + telemetry repeat active load (NeuralGridView.tsx:597).",
          "- **Doubled Standby labels**: Standby appears twice per card (NeuralGridView.tsx:877).",
          "## 3. Complete Redundancy map",
          "Minor: inspector repeats card metadata.",
        ].join("\n"),
      ),
      seat(
        { key: "neon", seatIndex: 1, title: "Neon xhigh" },
        [
          "## 1. Top highest-impact design & UX issues",
          "- **Duplicate header load strip**: 6 ACTIVE LOAD repeats ACTIVE SEATS 06 in NeuralGridView.tsx:602 (major).",
          "- **Overloaded card badges**: Too many Standby pills on NeuralGridView.tsx:880.",
          "## 3. Redundancy map",
          "Note: lower deck duplicates labels.",
        ].join("\n"),
      ),
      seat(
        { key: "astra", seatIndex: 2, title: "Astra 6.3" },
        [
          "## 1. Top highest-impact design & UX issues",
          "- **Roster warnings masquerade as fleet problems**: Major: CHECK CAPACITY reflects unsaved roster edits (NeuralGridRoster.tsx:513).",
          "- **Header load duplication**: Blocker: active load counter misleads operators at NeuralGridView.tsx:598.",
        ].join("\n"),
      ),
      seat(
        { key: "helper", seatIndex: 3, title: "UI Preview Generator" },
        "Generated preview artifact.",
      ),
    ]);

    // Helper seat with zero substantive findings is flagged for honest silent-seat collapsing.
    expect(matrix.seats.find((s) => s.key === "helper")?.hasSubstantiveFinding).toBe(false);
    expect(matrix.seats.find((s) => s.key === "opus")?.hasSubstantiveFinding).toBe(true);

    // Three seats mentioning NeuralGridView.tsx:~597 cluster into one converging finding with unique blocker escalation.
    const kpiRow = matrix.rows.find((row) => row.fileAnchor === "NeuralGridView.tsx:597")!;
    expect(kpiRow).toBeDefined();
    expect(kpiRow.signalKind).toBe("converging");
    expect(kpiRow.raisedCount).toBe(3);
    expect(kpiRow.highestSeverity).toBe("blocker");
    expect(kpiRow.uniqueEscalationSeatKey).toBe("astra");
    expect(kpiRow.hasSeveritySplit).toBe(true);
    expect(kpiRow.sectionLabel).toBe("Top highest-impact design & UX issues");

    // Astra's lone MAJOR finding is flagged as lone_high with clean ordinal-free label.
    const rosterRow = matrix.rows.find((row) =>
      row.topicLabel.includes("Roster warnings masquerade"),
    )!;
    expect(rosterRow).toBeDefined();
    expect(rosterRow.signalKind).toBe("lone_high");
    expect(rosterRow.isLoneHighCrit).toBe(true);
    expect(rosterRow.raisedCount).toBe(1);
    expect(rosterRow.highestSeverity).toBe("major");

    // "3. Complete Redundancy map" and "3. Redundancy map" merge and strip their ordinal prefix.
    const redundancyRows = matrix.rows.filter((row) =>
      row.topicLabel.toLowerCase().includes("redundancy"),
    );
    expect(redundancyRows).toHaveLength(1);
    expect(redundancyRows[0]!.topicLabel).not.toMatch(/^3\./);
    expect(redundancyRows[0]!.raisedCount).toBe(2);
  });
});

describe("structured and incomplete council reports", () => {
  const finding = (tag: string, title: string, location: string) =>
    [
      `### [${tag}] [BUG] ${title}`,
      `- **Location**: \`${location}\``,
      "- **Evidence**: The guard runs after the write.",
      "- **Impact**: Operators read stale state.",
      "- **Concrete Fix**: Move the guard up.",
    ].join("\n");
  const report = (verdict: string, ...findings: ReadonlyArray<string>) =>
    [`## Verdict\n${verdict}`, ...findings].join("\n\n");
  const preview = (key: string, text: string, overrides: Partial<CouncilMatrixInput> = {}) => ({
    ...seat({ key }, text),
    hasFullReport: false,
    ...overrides,
  });

  it("aligns tagged findings by title and never merges them on their shared tags", () => {
    const matrix = buildCouncilMatrix([
      seat(
        { key: "a" },
        report(
          "CHANGES REQUESTED",
          finding("P1", "Session cache never evicts closed threads", "src/cache.ts:42"),
          finding("P3", "Tooltip copy is ambiguous", "src/tooltip.tsx:7"),
        ),
      ),
      seat(
        { key: "b" },
        report(
          "CHANGES REQUESTED",
          finding("P1", "Closed threads are never evicted from session cache", "src/cache.ts:44"),
        ),
      ),
      seat(
        { key: "c" },
        report(
          "CHANGES REQUESTED",
          finding("P1", "Webhook signature is not verified", "src/hook.ts:9"),
        ),
      ),
    ]);
    expect(
      matrix.rows.map((row) => [row.topicLabel, row.highestSeverity, row.raisedCount]).toSorted(),
    ).toEqual([
      ["Session cache never evicts closed threads", "major", 2],
      ["Tooltip copy is ambiguous", "note", 1],
      ["Webhook signature is not verified", "major", 1],
    ]);
    expect(matrix.seats.map((entry) => entry.verdict.majorsCount)).toEqual([1, 1, 1]);
    expect(matrix.blockerCount).toBe(0);
  });

  it("treats preview-only seats as partial, never as agreement or silence", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "a" }, report("APPROVE")),
      seat({ key: "b" }, report("APPROVE")),
      preview("c", "## Verdict\nAPPROVE\n\nThe change looks good and"),
    ]);
    expect(matrix.seats[2]).toMatchObject({ reportState: "partial", verdict: { kind: "neutral" } });
    expect(matrix.roundSummary.counts).toMatchObject({ approve: 2, ready: 2, total: 3 });
    expect(matrix.roundSummary.outcome).not.toBe("approve");
    expect(matrix.roundSummary.consensusState).not.toBe("full_consensus");
    for (const row of matrix.rows)
      expect(row.cellsBySeatKey["c"]?.stance).not.toBe("explicit_pass");
  });

  it("holds the round on a block stated in a preview", () => {
    const matrix = buildCouncilMatrix([
      seat({ key: "a" }, report("APPROVE")),
      preview("b", "## Verdict\nBLOCK\n\nThe refresh token"),
    ]);
    expect(matrix.roundSummary.outcome).toBe("hold");
    expect(matrix.roundSummary.counts).toMatchObject({ block: 1, ready: 1 });
  });

  it("counts a typed verdict but keeps the round pending while its report loads", () => {
    const structuredVerdict = { verdict: "approve" as const, summary: "Fine", blockersCount: 0 };
    const loading = {
      ...seat({ key: "b", structuredVerdict }, "Fine"),
      hasFullReport: false,
      isLoading: true,
    };
    const matrix = buildCouncilMatrix([
      seat({ key: "a" }, report("APPROVE")),
      loading,
      preview("c", "Cut off", { isLoading: true }),
    ]);
    expect(matrix.seats.map((entry) => entry.reportState)).toEqual(["ready", "partial", "pending"]);
    expect(matrix.roundSummary.counts).toMatchObject({ approve: 2, pending: 2, ready: 1 });
    expect(matrix.roundSummary.outcome).toBe("pending");
  });

  it("never calls a finding resolved, or new, on the strength of a preview", () => {
    const leak = report("BLOCK", finding("P0", "Refresh token is logged", "src/auth.ts:12"));
    const full = buildCouncilMatrix([seat({ key: "a" }, leak)]);
    expect(selectCouncilBlockerTargets(full)[0]?.findingLabel).toBe("Refresh token is logged");
    const cutOff = buildCouncilMatrix([preview("a", "## Verdict\nAPPROVE\n\nThe change")]);
    expect(computeCouncilRoundDelta(full, cutOff)?.counts.resolved ?? 0).toBe(0);
    expect(computeCouncilRoundDelta(cutOff, full)?.counts.newCount ?? 0).toBe(0);
    expect(
      computeCouncilRoundDelta(buildCouncilMatrix([seat({ key: "a" }, report("APPROVE"))]), full),
    ).toMatchObject({ counts: { newCount: 1 } });
  });

  it("returns the same matrix when a rebuild changes nothing visible", () => {
    const build = createCouncilMatrixBuilder();
    const text = report("BLOCK", finding("P0", "Refresh token is logged", "src/auth.ts:12"));
    const first = build([seat({ key: "a" }, text)]);
    expect(build([seat({ key: "a", toolCount: 9, latestSnippet: "tick" }, text)])).toBe(first);
    expect(build([seat({ key: "a" }, report("APPROVE"))])).not.toBe(first);
  });

  it("keeps empty structured sections on a truncated preview partial so prior blockers are not falsely resolved", () => {
    const prior = buildCouncilMatrix([
      seat(
        { key: "a" },
        report("BLOCK", finding("P0", "Refresh token is logged", "src/auth.ts:12")),
      ),
    ]);
    const next = buildCouncilMatrix([
      preview("a", "## Verdict\nAPPROVE\n\nTruncated preview", {
        structuredResult: { status: "accepted", sourceRunId: "run-1", value: { sections: [] } },
      }),
    ]);
    expect(next.seats[0]).toMatchObject({ reportState: "partial", verdict: { kind: "neutral" } });
    expect(next.roundSummary.outcome).not.toBe("approve");
    expect(computeCouncilRoundDelta(prior, next)?.counts.resolved ?? 0).toBe(0);
  });

  it("separates same-basename files in different directories while still aligning suffix-matching paths", () => {
    const separated = buildCouncilMatrix([
      seat(
        { key: "a" },
        report(
          "CHANGES REQUESTED",
          finding("P1", "Upload validation rejects valid mime", "attachment/handlers.ts:40"),
        ),
      ),
      seat(
        { key: "b" },
        report(
          "CHANGES REQUESTED",
          finding("P1", "Workspace deletion leaks lockfile", "project/handlers.ts:52"),
        ),
      ),
    ]);
    expect(separated.rows).toHaveLength(2);
    expect(separated.rows.every((row) => row.raisedCount === 1)).toBe(true);

    const aligned = buildCouncilMatrix([
      seat(
        { key: "a" },
        report("CHANGES REQUESTED", finding("P1", "Stale cache entry kept", "src/a.ts:10")),
      ),
      seat(
        { key: "b" },
        report("CHANGES REQUESTED", finding("P1", "Cache entry never evicted", "a.ts:12")),
      ),
    ]);
    expect(aligned.rows).toHaveLength(1);
    expect(aligned.rows[0]?.raisedCount).toBe(2);
  });
});
