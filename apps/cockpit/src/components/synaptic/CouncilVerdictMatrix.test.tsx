import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { buildCouncilMatrix, computeCouncilRoundDelta } from "../../state/councilMatrix.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  findButtonByText,
  makeNavThread,
  makeProject,
  setNativeValue,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { CouncilLensPicker } from "./CouncilLensPicker.tsx";
import {
  CouncilVerdictMatrix,
  type CouncilVerdictMatrixProps,
  type CouncilVerdictMatrixSeatInput,
} from "./CouncilVerdictMatrix.tsx";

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

const CLAUDE_REPORT = [
  "## Verdict",
  "BLOCK",
  "## Blockers",
  "### Auth token handling",
  "The refresh token is written to logs in plain text.",
  "```ts",
  "const leaked = logger.info({ token });",
  "```",
  "## Majors",
  "- **Error paths**: retries swallow the original error.",
].join("\n");

const CODEX_REPORT = [
  "## Verdict",
  "APPROVE",
  "## Auth token handling",
  "Looks good, tokens are redacted before logging.",
  "## Error paths",
  "Minor: the retry message could be clearer.",
].join("\n");

const GEMINI_SILENT_ON_AUTH_REPORT = [
  "## Verdict",
  "APPROVE",
  "## Error paths",
  "Looks good, retries preserve root cause.",
].join("\n");

const CLAUDE_AGENT = makeAgent({
  key: "seat-claude",
  seatIndex: 1,
  title: "Claude seat",
  providerDriver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  model: "claude-opus-5-5",
});
const CODEX_AGENT = makeAgent({ key: "seat-codex", seatIndex: 2, title: "Codex seat" });
const GEMINI_AGENT = makeAgent({
  key: "seat-gemini",
  seatIndex: 3,
  title: "Gemini seat",
  providerDriver: "gemini",
  providerInstanceId: "gemini",
  model: "gemini-3.5-pro",
});
const RUNNING_AGENT = makeAgent({
  key: "seat-glm",
  seatIndex: 4,
  title: "GLM seat",
  providerDriver: "glm",
  providerInstanceId: "glm",
  isActive: true,
  status: "running",
  phase: "thinking",
});

const SEATS: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
  { agent: CLAUDE_AGENT, reportMarkdown: CLAUDE_REPORT, structuredResult: null },
  { agent: CODEX_AGENT, reportMarkdown: CODEX_REPORT, structuredResult: null },
  { agent: GEMINI_AGENT, reportMarkdown: GEMINI_SILENT_ON_AUTH_REPORT, structuredResult: null },
  { agent: RUNNING_AGENT, reportMarkdown: "", structuredResult: null },
];

describe("CouncilVerdictMatrix (View-Only V2 Observatory & Compact Matrix)", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => {
    ({ container, root } = view);
  });

  function render(overrides: Partial<CouncilVerdictMatrixProps> = {}) {
    const handlers = {
      onInspectSeat: vi.fn<(agent: FleetAgentEntry) => void>(),
      onOpenRawReport: vi.fn(),
      onSwitchToRawColumns: vi.fn<() => void>(),
    };
    act(() =>
      root.render(
        <CouncilVerdictMatrix
          threadId="thread-council"
          threadTitle="Harden auth refresh"
          seats={SEATS}
          {...handlers}
          {...overrides}
        />,
      ),
    );
    return handlers;
  }

  function click(element: Element | null | undefined) {
    expect(element).toBeTruthy();
    act(() => {
      if (element instanceof HTMLElement) {
        element.click();
      } else {
        element!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
    });
  }

  function text(selector: string): string {
    return container.querySelector(selector)?.textContent ?? "";
  }

  it("renders the Spatial Argument Observatory by default with pods, clusters, lone-blocker fault-lines, and zero draft/pick chrome", () => {
    const settledSeats = SEATS.slice(0, 3);
    render({ seats: settledSeats });

    // Hero verdict header shows HOLD + honest LONE BLOCKER consensus + ratio.
    expect(text("[data-council-hero-verdict]")).toBe("HOLD");
    expect(text("[data-council-consensus-badge]")).toBe("LONE BLOCKER");
    expect(text("[data-council-hero-ratio]")).toContain("2 APPROVE");
    expect(text("[data-council-hero-ratio]")).toContain("1 BLOCK");
    expect(text("[data-council-hero-ratio]")).toContain("3/3 REPORTED");

    // Observatory renders pods, cluster nodes, center ring, and rose lone-blocker fault-line.
    const svg = container.querySelector<SVGSVGElement>('[data-observatory-svg="true"]');
    expect(svg).not.toBeNull();
    expect(svg!.querySelectorAll("[data-observatory-pod]")).toHaveLength(3);
    expect(svg!.querySelectorAll("[data-observatory-cluster]")).toHaveLength(2);
    expect(svg!.querySelector('[data-observatory-center="true"]')?.textContent).toContain("HOLD");

    const authCluster = svg!.querySelector('[data-observatory-cluster="auth token handling"]')!;
    expect(authCluster.getAttribute("data-selected")).toBe("true");
    expect(authCluster.getAttribute("data-lone-blocker")).toBe("true");
    expect(authCluster.textContent).toContain("LONE BLOCKER");

    const faultChord = svg!.querySelector(
      '[data-observatory-chord="auth token handling::seat-claude"]',
    )!;
    expect(faultChord.getAttribute("data-fault-line")).toBe("true");
    expect(faultChord.getAttribute("data-chord-stance")).toBe("raised");

    // Explicit pass chord exists for Codex, while silent Gemini has NO chord!
    expect(
      svg!
        .querySelector('[data-observatory-chord="auth token handling::seat-codex"]')
        ?.getAttribute("data-chord-stance"),
    ).toBe("explicit_pass");
    expect(
      svg!.querySelector('[data-observatory-chord="auth token handling::seat-gemini"]'),
    ).toBeNull();

    // Zero retired draft / synthesis / pick chrome anywhere in DOM.
    expect(container.textContent).not.toContain("SYNTHESIS BUFFER");
    expect(container.textContent).not.toContain("Draft remediation wave");
    expect(container.textContent).not.toContain("Insert into owning draft");
    expect(container.textContent).not.toContain("+ Add to Synthesis");
    expect(container.querySelector("[data-draft-handoff-preview]")).toBeNull();
  });

  it("separates Objections, Explicit Clearances, and collapsed-by-default SILENT ≠ PASS seats in the Multi-Seat Reading Desk", () => {
    const props = render();

    const desk = container.querySelector('[data-council-reading-desk="true"]')!;
    expect(desk.querySelector("[data-desk-topic-key]")?.textContent).toBe("Auth token handling");

    // Section 1: Objections / raised findings (Claude blocker with highlighted snippet).
    const raised = desk.querySelector('[data-reading-desk-section="raised"]')!;
    expect(raised.textContent).toContain("Claude seat");
    expect(raised.textContent).toContain("The refresh token is written to logs in plain text.");
    expect(raised.querySelector("pre.syn-council-code")?.textContent).toBe(
      "const leaked = logger.info({ token });",
    );
    expect(raised.querySelector("pre .syn-tok-k")?.textContent).toBe("const");
    expect(raised.querySelector("[data-lone-blocker-chip]")).not.toBeNull();

    // Section 2: Explicit clearances (Codex explicit pass).
    const cleared = desk.querySelector('[data-reading-desk-section="explicit_pass"]')!;
    expect(cleared.textContent).toContain("Codex seat");
    expect(cleared.textContent).toContain("Looks good, tokens are redacted before logging.");

    // Section 3: Silent seats (ready seat Gemini unraised) collapsed by default with SILENT ≠ PASS.
    const silent = desk.querySelector('[data-reading-desk-section="silent"]')!;
    const disclosure = silent.querySelector<HTMLButtonElement>('[data-silent-disclosure="true"]')!;
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure.textContent).toContain("1 seat did not raise this topic (SILENT ≠ PASS)");
    expect(silent.querySelector('[data-silent-seats-list="true"]')).toBeNull();

    // Expanding disclosure reveals Gemini (Not raised) and NOT running GLM.
    click(disclosure);
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    const list = silent.querySelector('[data-silent-seats-list="true"]')!;
    expect(list.textContent).toContain("Gemini seat");
    expect(list.textContent).toContain("Not raised");
    expect(list.textContent).not.toContain("GLM seat");

    // Section 4: Unavailable seats (GLM still running) appear in their own "Not reported" section.
    const unavailable = desk.querySelector('[data-reading-desk-section="unavailable"]')!;
    expect(unavailable.textContent).toContain("Not reported");
    expect(unavailable.textContent).toContain("GLM seat");
    expect(unavailable.textContent).toContain("Still running");

    // Native keyboard select button in each testimony card heading selects that seat directly.
    const codexSelectBtn = cleared.querySelector<HTMLButtonElement>(
      'button[data-select-seat="seat-codex"]',
    )!;
    expect(codexSelectBtn.type).toBe("button");
    expect(codexSelectBtn.getAttribute("aria-pressed")).toBe("false");
    click(codexSelectBtn);
    expect(
      cleared
        .querySelector<HTMLButtonElement>('button[data-select-seat="seat-codex"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Inspect seat & Raw report callbacks work cleanly.
    click(raised.querySelector('[data-report-seat="seat-claude"]'));
    expect(props.onInspectSeat).toHaveBeenCalledWith(CLAUDE_AGENT);
    click(raised.querySelector('[data-raw-report-seat="seat-claude"]'));
    expect(props.onOpenRawReport).toHaveBeenCalledWith(
      expect.objectContaining({ key: "seat-claude" }),
      "auth token handling",
    );
  });

  it("supports keyboard and click selection on Observatory pods and clusters", () => {
    render({ seats: SEATS.slice(0, 3) });

    const errorCluster = container.querySelector<SVGGElement>(
      '[data-observatory-cluster="error paths"]',
    )!;
    act(() => {
      errorCluster.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(text("[data-desk-topic-key]")).toBe("Error paths");
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-claude"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    const codexPod = container.querySelector<SVGGElement>('[data-observatory-pod="seat-codex"]')!;
    click(codexPod);
    expect(codexPod.getAttribute("data-selected")).toBe("true");
  });

  it("renders Read-Only Compact Matrix with cell-level (topicKey, seatKey) selection and SILENT ≠ PASS titles", () => {
    const props = render({ viewMode: "matrix" });

    const compact = container.querySelector('[data-council-compact-matrix="true"]')!;
    expect(compact).not.toBeNull();

    // Check geometric glyphs per stance/severity.
    const blockerCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="auth token handling::seat-claude"]',
    )!;
    expect(blockerCell.dataset.stance).toBe("raised");
    expect(blockerCell.dataset.severity).toBe("blocker");
    expect(blockerCell.querySelector("[data-cell-glyph]")?.getAttribute("data-cell-glyph")).toBe(
      "blocker",
    );

    const passCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="auth token handling::seat-codex"]',
    )!;
    expect(passCell.dataset.stance).toBe("explicit_pass");
    expect(passCell.querySelector("[data-cell-glyph]")?.getAttribute("data-cell-glyph")).toBe(
      "pass",
    );

    const silentCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="auth token handling::seat-gemini"]',
    )!;
    expect(silentCell.dataset.stance).toBe("silent");
    expect(silentCell.title).toContain("SILENT ≠ PASS");
    expect(silentCell.querySelector("[data-cell-glyph]")?.getAttribute("data-cell-glyph")).toBe(
      "silent",
    );

    // Clicking a specific cell selects both topicKey and seatKey directly.
    const minorCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="error paths::seat-codex"]',
    )!;
    click(minorCell);
    expect(minorCell.getAttribute("aria-pressed")).toBe("true");
    expect(text("[data-desk-topic-key]")).toBe("Error paths");
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-codex"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    // Seat verdict cards still inspect on click and show Raw Columns switcher when provided.
    click(container.querySelector('[data-seat-key="seat-codex"]'));
    expect(props.onInspectSeat).toHaveBeenCalledWith(CODEX_AGENT);
    click(findButtonByText(container, "Raw Columns"));
    expect(props.onSwitchToRawColumns).toHaveBeenCalledTimes(1);
  });

  it("renders R1 -> R2 progression bar with resolved, persistent, and new delta pills and clickable resolved strip", () => {
    const r1Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "r1-a", waveId: "wave-1", title: "R1 Claude" }),
        reportMarkdown:
          "## Verdict\nBLOCK\n## Blockers\n### SQL injection\nRaw query interpolation.\n## Majors\n### Error paths\nRetries swallow error.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "r1-b", waveId: "wave-1", title: "R1 Codex" }),
        reportMarkdown:
          "## Verdict\nAPPROVE\n## SQL injection\nLooks good.\n## Error paths\nLooks good.",
        structuredResult: null,
      },
    ];
    const r2Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "r2-a", waveId: "wave-2", title: "R2 Claude" }),
        reportMarkdown:
          "## Verdict\nBLOCK\n## Blockers\n### Auth token handling\nToken leaked.\n## Majors\n### Error paths\nRetries still swallow error.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "r2-b", waveId: "wave-2", title: "R2 Codex" }),
        reportMarkdown:
          "## Verdict\nAPPROVE\n## Auth token handling\nLooks good.\n## Error paths\nLooks good.",
        structuredResult: null,
      },
    ];
    const r1Matrix = buildCouncilMatrix(r1Seats);
    const r2Matrix = buildCouncilMatrix(r2Seats);
    const delta = computeCouncilRoundDelta(r1Matrix, r2Matrix);
    const onSelectRound = vi.fn();
    const onSelectResolvedTopic = vi.fn();

    render({
      seats: r2Seats,
      precomputedMatrix: r2Matrix,
      rounds: [
        { waveId: "wave-1", roundNumber: 1, label: "Wave 1", seatCount: 2, active: false },
        { waveId: "wave-2", roundNumber: 2, label: "Wave 2", seatCount: 2, active: true },
      ],
      roundDelta: delta,
      currentRoundNumber: 2,
      previousRoundNumber: 1,
      onSelectRound,
      onSelectResolvedTopic,
    });

    const bar = container.querySelector('[data-council-rounds-bar="true"]')!;
    expect(bar).not.toBeNull();
    expect(
      bar.querySelector('[data-council-round-pill="wave-1"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      bar.querySelector('[data-council-round-pill="wave-2"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(text('[data-delta-kind="resolved"]')).toBe("1 RESOLVED");
    expect(text('[data-delta-kind="persistent"]')).toBe("1 PERSISTENT");
    expect(text('[data-delta-kind="new"]')).toBe("1 NEW");

    // Reading desk shows NEW badge and round history note for Auth token handling.
    expect(container.querySelector('[data-topic-delta="new"]')?.textContent).toBe("NEW");
    expect(text('[data-reading-desk-round-note="new"]')).toContain("New in R2");

    // Clicking R1 switches rounds; clicking resolved chip inspects that resolved topic.
    click(bar.querySelector('[data-council-round-pill="wave-1"]'));
    expect(onSelectRound).toHaveBeenCalledWith("wave-1");
    click(bar.querySelector('[data-resolved-topic-key="sql injection"]'));
    expect(onSelectResolvedTopic).toHaveBeenCalledWith("sql injection");
  });

  it("distinguishes blocking verdicts, failed runs, and operator approvals with separate labels and shapes in Matrix view", async () => {
    const blockingSeat = makeAgent({
      key: "seat-0",
      subagentId: "task-0",
      seatIndex: 0,
      title: "Zero reviewer",
    });
    const failedSeat = makeAgent({
      key: "seat-fail",
      subagentId: "task-fail",
      seatIndex: 1,
      title: "Crash reviewer",
      isFailed: true,
      status: "failed",
      phase: "failed",
    });
    const approvalSeat = makeAgent({
      key: "seat-approve",
      subagentId: "task-approve",
      seatIndex: 2,
      title: "Gated reviewer",
      isActive: true,
      status: "waiting",
      phase: "awaiting_approval",
      operatorPendingActionCount: 1,
    });
    render({
      viewMode: "matrix",
      seats: [
        { agent: blockingSeat, reportMarkdown: CLAUDE_REPORT, structuredResult: null },
        { agent: failedSeat, reportMarkdown: "", structuredResult: null },
        {
          agent: approvalSeat,
          reportMarkdown: "",
          structuredResult: null,
          needsOperatorAttention: true,
        },
      ],
    });

    expect(container.querySelector('[data-seat-index-badge="0"]')?.textContent).toBe("Seat 0");
    const blockCard = container.querySelector('[data-seat-key="seat-0"]')!;
    const failCard = container.querySelector('[data-seat-key="seat-fail"]')!;
    const approvalCard = container.querySelector('[data-seat-key="seat-approve"]')!;

    expect(blockCard.querySelector(".syn-council-verdict")?.textContent).toBe("BLOCK (1)");
    expect(blockCard.querySelector("[data-state-shape]")?.getAttribute("data-state-shape")).toBe(
      "chevron",
    );
    expect(failCard.querySelector(".syn-council-verdict")?.textContent).toBe("FAILED RUN");
    expect(failCard.querySelector("[data-state-shape]")?.getAttribute("data-state-shape")).toBe(
      "cross",
    );
    expect(approvalCard.querySelector(".syn-council-verdict")?.textContent).toBe("NEEDS APPROVAL");
    expect(approvalCard.querySelector("[data-state-shape]")?.getAttribute("data-state-shape")).toBe(
      "diamond",
    );

    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(container.querySelector('[data-seat-index-badge="0"]')?.textContent).toBe("Место 0");
      expect(failCard.querySelector(".syn-council-verdict")?.textContent).toBe("ПАД ИЗВРШЕЊА");
      expect(approvalCard.querySelector(".syn-council-verdict")?.textContent).toBe(
        "ПОТРЕБНО ОДОБРЕЊЕ",
      );
      expect(text("[data-council-hero-verdict]")).toBe("ЗАДРЖИ");
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("keeps paused, input and secret seats out of the approval count", () => {
    const waiting = ["PAUSED", "NEEDS_INPUT", "NEEDS_SECRET", "NEEDS_APPROVAL"].map(
      (statusCode, index) => ({
        agent: makeAgent({
          key: "task" + index,
          title: "Review " + index,
          isActive: true,
          status: "waiting",
          operatorPendingActionCount: 1,
        }),
        reportMarkdown: "",
        structuredResult: null,
        needsOperatorAttention: true,
        statusCode,
      }),
    );
    render({ viewMode: "matrix", seats: waiting });
    expect(
      Array.from(container.querySelectorAll(".syn-council-verdict"), (el) =>
        el.textContent?.toLowerCase(),
      ),
    ).toEqual(["paused", "needs input", "needs secret", "needs approval"]);
    expect(text('[data-overview-stat="approval"]')).toContain("1 awaiting approval");
  });

  it("reaches blockers 22, 31 and 38 directly in a 40-seat fixture, restores coordinate across remounts, and flags changed or missing reports", () => {
    const buildFortySeats = (overrides?: {
      readonly mutate22?: boolean;
      readonly drop22?: boolean;
    }): ReadonlyArray<CouncilVerdictMatrixSeatInput> =>
      Array.from({ length: 40 }, (_, index): CouncilVerdictMatrixSeatInput | null => {
        const num = index + 1;
        const isPending = num === 40;
        if (overrides?.drop22 && num === 22) return null;
        const report =
          num === 22 && overrides?.mutate22
            ? "## Verdict\nAPPROVE\n## Portrait cache\nBoth aliases now resolve to the newest file."
            : num === 22
              ? "## Verdict\nBLOCK\n## Blockers\n### Portrait cache\nBoth aliases match. The first match wins."
              : num === 31
                ? "## Verdict\nBLOCK\n## Blockers\n### Importer\nMissing metadata in archive."
                : num === 38
                  ? "## Verdict\nBLOCK\n## Blockers\n### Release archive\nChecksum mismatch on tarball."
                  : isPending
                    ? ""
                    : "## Verdict\nAPPROVE\n## Portrait cache\nLooks good.";
        return {
          agent: makeAgent({
            key: `seat-${num}`,
            subagentId: `task-${num}`,
            waveId: "wave-08",
            seatIndex: num,
            title:
              num === 22
                ? "Portrait cache"
                : num === 31
                  ? "Importer"
                  : num === 38
                    ? "Release archive"
                    : `Reviewer ${num}`,
            isActive: isPending,
            status: isPending ? "running" : "completed",
            phase: isPending ? "thinking" : "completed",
            resultPreview: num === 22 && overrides?.mutate22 ? "Updated preview" : `Preview ${num}`,
          }),
          reportMarkdown: report,
          structuredResult: null,
        };
      }).filter((entry): entry is CouncilVerdictMatrixSeatInput => entry !== null);

    const seats40 = buildFortySeats();
    render({ viewMode: "matrix", seats: seats40 });

    const marksBar = container.querySelector('[data-council-seat-marks="true"]')!;
    expect(marksBar.querySelectorAll("[data-mark-kind]")).toHaveLength(40);
    expect(marksBar.querySelectorAll('[data-mark-kind="blocking"]')).toHaveLength(3);
    expect(container.querySelectorAll(".syn-council-seat-card")).toHaveLength(16);

    const nextBlockerBtn = () =>
      container.querySelector<HTMLButtonElement>('[data-council-next-blocker="true"]')!;
    // Default focus starts on Seat 22 (Portrait cache), so Next blocker cycles 31 -> 38 -> 22.
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-31"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    expect(text("[data-desk-topic-key]")).toBe("Importer");

    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-38"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    click(container.querySelector('[data-council-blocker-jump="seat-22"]'));
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    // Remount unchanged restores seat-22 / Portrait cache coordinate with zero notices.
    act(() => root.render(<div />));
    render({ viewMode: "matrix", seats: seats40 });
    expect(text("[data-desk-topic-key]")).toBe("Portrait cache");
    expect(container.querySelector("[data-council-change-notice]")).toBeNull();

    // Remount with changed Seat 22 report shows change notice.
    act(() => root.render(<div />));
    render({ viewMode: "matrix", seats: buildFortySeats({ mutate22: true }) });
    expect(
      container.querySelector('[data-council-change-notice="changed"]')?.textContent,
    ).toContain("Seat 22");

    // Remount with missing Seat 22 shows missing notice.
    act(() => root.render(<div />));
    render({ viewMode: "matrix", seats: buildFortySeats({ drop22: true }) });
    expect(
      container.querySelector('[data-council-change-notice="missing"]')?.textContent,
    ).toContain("Seat 22");
  });

  it("isolates per-wave and cross-wave coordinates on the same thread", () => {
    const wave1Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "w1-a", subagentId: "w1-a", waveId: "wave-1", title: "W1 A" }),
        reportMarkdown: CLAUDE_REPORT,
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "w1-b", subagentId: "w1-b", waveId: "wave-1", title: "W1 B" }),
        reportMarkdown: CODEX_REPORT,
        structuredResult: null,
      },
    ];
    const wave2Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "w2-a", subagentId: "w2-a", waveId: "wave-2", title: "W2 A" }),
        reportMarkdown: CLAUDE_REPORT,
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "w2-b", subagentId: "w2-b", waveId: "wave-2", title: "W2 B" }),
        reportMarkdown: CODEX_REPORT,
        structuredResult: null,
      },
    ];

    render({ viewMode: "matrix", seats: wave1Seats });
    click(container.querySelector('[data-matrix-cell="error paths::w1-b"]'));
    expect(text("[data-desk-topic-key]")).toBe("Error paths");

    // Wave 2 keeps its own default blocker focus.
    render({ viewMode: "matrix", seats: wave2Seats });
    expect(text("[data-desk-topic-key]")).toBe("Auth token handling");

    // Returning to Wave 1 restores Error paths + w1-b.
    render({ viewMode: "matrix", seats: wave1Seats });
    expect(text("[data-desk-topic-key]")).toBe("Error paths");
    expect(
      container
        .querySelector('[data-matrix-cell="error paths::w1-b"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("sizes lone-blocker Observatory cluster boxes >= 50px even with 6+ topics, differentiates failed pods/ring segments, and drops duplicate settled counter", () => {
    const manyTopicsReportA = [
      "## Verdict",
      "BLOCK",
      "## Topic Alpha",
      "Blocker: critical auth leak.",
      "## Topic Beta",
      "Major: retry drops error.",
      "## Topic Gamma",
      "Risk: stale cache window.",
      "## Topic Delta",
      "Minor: rename helper.",
      "## Topic Epsilon",
      "Minor: tighten type.",
      "## Topic Zeta",
      "Minor: formatting nit.",
      "## Topic Eta",
      "Looks good.",
    ].join("\n");
    const manyTopicsReportB = [
      "## Verdict",
      "APPROVE",
      "## Topic Alpha",
      "Looks good.",
      "## Topic Beta",
      "Looks good.",
      "## Topic Gamma",
      "Looks good.",
      "## Topic Delta",
      "Looks good.",
      "## Topic Epsilon",
      "Looks good.",
      "## Topic Zeta",
      "Looks good.",
      "## Topic Eta",
      "Looks good.",
    ].join("\n");
    const failedAgent = makeAgent({
      key: "seat-fail",
      seatIndex: 3,
      title: "Failed seat",
      isFailed: true,
      status: "failed",
      phase: "failed",
    });

    render({
      seats: [
        { agent: CLAUDE_AGENT, reportMarkdown: manyTopicsReportA, structuredResult: null },
        { agent: CODEX_AGENT, reportMarkdown: manyTopicsReportB, structuredResult: null },
        { agent: failedAgent, reportMarkdown: "", structuredResult: null },
        { agent: RUNNING_AGENT, reportMarkdown: "", structuredResult: null },
      ],
    });

    const svg = container.querySelector<SVGSVGElement>('[data-observatory-svg="true"]')!;
    expect(svg.querySelectorAll("[data-observatory-cluster]").length).toBeGreaterThanOrEqual(6);

    // Lone-blocker box height accommodates the LONE BLOCKER badge strictly inside the rect.
    const loneCluster = svg.querySelector('[data-observatory-cluster="topic alpha"]')!;
    const loneRect = loneCluster.querySelector("rect.syn-obs-cluster-box")!;
    const loneText = loneCluster.querySelector("text.syn-obs-cluster-lone")!;
    const rectY = Number(loneRect.getAttribute("y"));
    const rectH = Number(loneRect.getAttribute("height"));
    const textY = Number(loneText.getAttribute("y"));
    expect(rectH).toBeGreaterThanOrEqual(50);
    expect(textY).toBeLessThan(rectY + rectH);

    // Failed pod uses distinct '!' glyph + dashed box class, separate from blocking '✕'.
    const failPod = svg.querySelector('[data-observatory-pod="seat-fail"]')!;
    const blockPod = svg.querySelector('[data-observatory-pod="seat-claude"]')!;
    expect(failPod.querySelector(".syn-obs-pod-glyph")?.textContent).toBe("!");
    expect(
      failPod.querySelector(".syn-obs-pod-box")?.classList.contains("syn-obs-pod-box-failed"),
    ).toBe(true);
    expect(blockPod.querySelector(".syn-obs-pod-glyph")?.textContent).toBe("\u2715");
    expect(
      blockPod.querySelector(".syn-obs-pod-box")?.classList.contains("syn-obs-pod-box-failed"),
    ).toBe(false);

    // Coverage ring separates failed from pending, shows accessible ✓ / △ / ✕ legend, and omits duplicate settled text.
    const center = svg.querySelector('[data-observatory-center="true"]')!;
    expect(center.querySelector('[data-ring-tone="failed"]')).not.toBeNull();
    expect(center.querySelector('[data-ring-tone="pending"]')).not.toBeNull();
    expect(center.querySelector('[data-observatory-ratio-legend="true"]')?.textContent).toBe(
      "\u2713 / \u25B3 / \u2715",
    );
    expect(center.querySelector(".syn-obs-center-ratio")?.getAttribute("aria-label")).toContain(
      "1 approve, 0 changes, 1 block",
    );
    expect(center.textContent).not.toContain("settled");
  });

  it("renders pure Serbian Cyrillic round codes (Р1/Р2) without Latin R in R1->R2 progression and Reading Desk", async () => {
    const r1Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "r1-a", waveId: "wave-1", title: "R1 A" }),
        reportMarkdown: "## Verdict\nBLOCK\n## Blockers\n### SQL injection\nRaw query.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "r1-b", waveId: "wave-1", title: "R1 B" }),
        reportMarkdown: "## Verdict\nAPPROVE\n## SQL injection\nLooks good.",
        structuredResult: null,
      },
    ];
    const r2Seats: ReadonlyArray<CouncilVerdictMatrixSeatInput> = [
      {
        agent: makeAgent({ key: "r2-a", waveId: "wave-2", title: "R2 A" }),
        reportMarkdown: "## Verdict\nBLOCK\n## Blockers\n### Auth leak\nToken logged.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "r2-b", waveId: "wave-2", title: "R2 B" }),
        reportMarkdown: "## Verdict\nAPPROVE\n## Auth leak\nLooks good.",
        structuredResult: null,
      },
    ];
    const delta = computeCouncilRoundDelta(
      buildCouncilMatrix(r1Seats),
      buildCouncilMatrix(r2Seats),
    );

    try {
      await act(async () => setLanguage("sr-Cyrl"));
      render({
        seats: r2Seats,
        rounds: [
          { waveId: "wave-1", roundNumber: 1, label: "Wave 1", seatCount: 2, active: false },
          { waveId: "wave-2", roundNumber: 2, label: "Wave 2", seatCount: 2, active: true },
        ],
        roundDelta: delta,
        currentRoundNumber: 2,
        previousRoundNumber: 1,
        onSelectRound: vi.fn(),
        onSelectResolvedTopic: vi.fn(),
      });

      expect(text('[data-council-round-pill="wave-1"] .syn-council-round-code')).toBe("Р1");
      expect(text('[data-council-round-pill="wave-2"] .syn-council-round-code')).toBe("Р2");
      expect(text(".syn-council-resolved-label")).toBe("Решено од Р1:");
      expect(text('[data-reading-desk-round-note="new"]')).toContain(
        "Ново у Р2 · Није пријављено у Р1",
      );
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});

describe("CouncilLensPicker review wave builder", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => {
    ({ container, root } = view);
  });

  it("prefills project, branch, roster and seat count into a one-click review-wave draft", () => {
    const selectThread = vi.fn();
    useCockpitStore.setState((state) => ({
      selectThread,
      activeThreadId: "alpha-run",
      settings: {
        ...state.settings,
        teamRosters: [
          {
            id: "review-council",
            name: "Review Council",
            keywords: ["review council"],
            seats: [{ id: "s1", count: 2 }, { id: "s2" }],
          },
        ],
      } as never,
      shell: {
        ...state.shell,
        projectsById: {
          "proj-a": makeProject({ id: "proj-a", title: "Alpha", workspaceRoot: "/repo/alpha" }),
        },
        threadsById: {
          "alpha-run": makeNavThread("alpha-run", "proj-a", {
            title: "Ship alpha",
            status: "running",
            branch: "feat/review",
          }),
        },
      },
    }));
    act(() => root.render(<CouncilLensPicker onOpenThread={vi.fn()} onOpenLens={vi.fn()} />));

    const builder = container.querySelector<HTMLFormElement>("[data-review-wave-builder]")!;
    expect(builder.classList.contains("hud-chamfer")).toBe(true);
    expect(builder.querySelector<HTMLElement>("[data-review-branch]")?.dataset.reviewBranch).toBe(
      "feat/review",
    );
    const cta = builder.querySelector<HTMLButtonElement>("[data-review-wave-draft]")!;
    expect(cta.textContent).toBe("Draft 3-seat review wave");

    const seats = builder.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => setNativeValue(seats, "12"));
    expect(cta.textContent).toBe("Draft 8-seat review wave");
    act(() => setNativeValue(seats, "4"));
    expect(cta.textContent).toBe("Draft 4-seat review wave");

    act(() => cta.click());
    const draft = useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text ?? "";
    expect(draft.split("\n")[0]).toBe(
      "review council: Run a council review wave on branch `feat/review` in Alpha with 4 parallel review seats from the Review Council roster.",
    );
    expect(draft).toContain("Do not edit files");
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-a");
    expect(selectThread).toHaveBeenCalledWith(null);
  });

  it("localizes CouncilLensPicker live to Serbian Cyrillic while preserving English review wave directives", async () => {
    useCockpitStore.setState((state) => ({
      activeThreadId: "alpha-run",
      settings: {
        ...state.settings,
        teamRosters: [
          {
            id: "review-council",
            name: "Review Council",
            keywords: ["review council"],
            seats: [{ id: "s1", count: 2 }, { id: "s2" }],
          },
        ],
      } as never,
      shell: {
        ...state.shell,
        projectsById: {
          "proj-a": makeProject({ id: "proj-a", title: "Alpha", workspaceRoot: "/repo/alpha" }),
        },
        threadsById: {
          "alpha-run": makeNavThread("alpha-run", "proj-a", {
            title: "Ship alpha",
            status: "running",
            branch: "feat/review",
            activeSubagentCount: 3,
          }),
        },
      },
    }));

    try {
      act(() => root.render(<CouncilLensPicker onOpenThread={vi.fn()} onOpenLens={vi.fn()} />));
      await act(async () => setLanguage("sr-Cyrl"));

      expect(container.querySelector("h1")?.textContent).toBe(
        "Изаберите мисију са више места за поређење",
      );
      expect(
        container.querySelector('[data-council-candidate="alpha-run"]')?.textContent,
      ).toContain("Ship alpha");
      expect(
        container.querySelector('[data-council-candidate="alpha-run"]')?.textContent,
      ).toContain("3 места");
      expect(container.querySelector("[data-review-wave-draft]")?.textContent).toBe(
        "Нацрт таласа прегледа са 3 места",
      );
      expect(findButtonByText(container, "Отвори Сазвежђе")).toBeDefined();
      expect(findButtonByText(container, "Назад у Синапсу")).toBeDefined();

      act(() => container.querySelector<HTMLButtonElement>("[data-review-wave-draft]")!.click());
      const draft = useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text ?? "";
      expect(draft.split("\n")[0]).toBe(
        "review council: Run a council review wave on branch `feat/review` in Alpha with 3 parallel review seats from the Review Council roster.",
      );

      await act(async () => setLanguage("en"));
      expect(container.querySelector("h1")?.textContent).toBe(
        "Select a multi-seat mission to compare",
      );
      expect(container.querySelector("[data-review-wave-draft]")?.textContent).toBe(
        "Draft 3-seat review wave",
      );
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});
