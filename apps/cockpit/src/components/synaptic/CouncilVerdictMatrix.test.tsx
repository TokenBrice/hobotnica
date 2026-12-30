import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import {
  buildCouncilMatrix,
  computeCouncilRoundDelta,
  type CouncilMatrixInput,
} from "../../state/councilMatrix.ts";
import {
  computeReportContentHash,
  computeSeatMetaFingerprint,
  readCouncilScopeMemory,
  resolveCouncilScopeKey,
  subscribeCouncilScopeMemory,
} from "../../state/councilSessionCache.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import { registerVoiceBridge } from "../../state/voiceBridge.ts";
import {
  findButtonByText,
  makeNavThread,
  makeProject,
  makeProjection,
  makeSubagentRecord,
  setNativeValue,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { CouncilLensPicker } from "./CouncilLensPicker.tsx";
import { CouncilHeroHeader } from "./CouncilHandoffParts.tsx";
import { CouncilVerdictMatrix, type CouncilVerdictMatrixProps } from "./CouncilVerdictMatrix.tsx";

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

const SEATS: ReadonlyArray<CouncilMatrixInput> = [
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
      onCompareTopicInRaw: vi.fn(),
    };
    const seats = overrides.seats ?? SEATS;
    const agents = seats.map(({ agent }) => agent);
    const matrix = overrides.matrix ?? buildCouncilMatrix(seats);
    const scope = resolveCouncilScopeKey({
      threadId: overrides.threadId ?? "thread-council",
      candidateEntries: agents,
      allAgents: agents,
    });
    const props: CouncilVerdictMatrixProps = {
      threadId: "thread-council",
      seats,
      matrix,
      viewMode: "observatory",
      scopeKey: scope?.key ?? null,
      seatVersionsByKey: new Map(
        seats.map(({ agent, reportMarkdown, structuredResult }) => [
          agent.key,
          {
            metaFp: computeSeatMetaFingerprint(agent),
            contentHash: computeReportContentHash(reportMarkdown, undefined, structuredResult),
          },
        ]),
      ),
      rounds: [],
      waveRoundByWaveId: new Map(),
      isMixedWave: false,
      allWavesSeatCount: seats.length,
      followUpWave: null,
      roundDelta: null,
      currentRoundNumber: null,
      previousRoundNumber: null,
      workingSetCollisions: [],
      onSelectRound: () => {},
      onSelectAllWaves: () => {},
      onMergeFollowUpWave: () => {},
      onSelectResolvedTopic: () => {},
      ...handlers,
      ...overrides,
    };
    act(() =>
      root.render(
        <>
          <CouncilHeroHeader roundSummary={matrix.roundSummary} />
          <CouncilVerdictMatrix {...props} />
        </>,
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

  it("renders the Two-Zone Signal Board Observatory by default with converging + lone high-criticality lanes and zero draft/pick chrome", () => {
    const settledSeats = SEATS.slice(0, 3);
    render({ seats: settledSeats });

    // Hero verdict header shows HOLD + honest LONE BLOCKER consensus + ratio.
    expect(text("[data-council-hero-verdict]")).toBe("HOLD");
    expect(text("[data-council-consensus-badge]")).toBe("LONE BLOCKER");
    expect(text("[data-council-hero-ratio]")).toContain("2 APPROVE");
    expect(text("[data-council-hero-ratio]")).toContain("1 BLOCK");
    expect(text("[data-council-hero-ratio]")).toContain("3/3 REPORTED");

    // Observatory renders Two-Zone Signal Board with on-demand Reading Desk closed by default.
    const board = container.querySelector('[data-observatory-board="true"]')!;
    expect(board).not.toBeNull();
    expect(container.querySelector('[data-council-reading-desk="true"]')).toBeNull();

    // Seat filter chips show all 3 substantive seats without the retired radial SVG.
    expect(container.querySelectorAll("[data-observatory-seat-chip]")).toHaveLength(3);

    // Lone high-criticality lane surfaces the lone blocker with honest explicit pass + silent counts.
    const loneCard = board.querySelector('[data-observatory-lone-card="auth token handling"]')!;
    expect(loneCard).not.toBeNull();
    expect(loneCard.getAttribute("data-lone-blocker")).toBe("true");
    expect(loneCard.textContent).toContain("LONE BLOCKER");
    expect(loneCard.textContent).toContain("Auth token handling");
    expect(loneCard.textContent).toContain("1 raised · 1 explicit pass · 1 silent");

    // Converging lane surfaces multi-seat Error paths finding.
    const convergingCard = board.querySelector('[data-observatory-card="error paths"]')!;
    expect(convergingCard).not.toBeNull();
    expect(convergingCard.textContent).toContain("Error paths");
    expect(convergingCard.textContent).toContain("SPLIT");

    // Zero retired draft / synthesis / pick chrome anywhere in DOM.
    expect(container.textContent).not.toContain("SYNTHESIS BUFFER");
    expect(container.textContent).not.toContain("Draft remediation wave");
    expect(container.textContent).not.toContain("Insert into owning draft");
    expect(container.textContent).not.toContain("+ Add to Synthesis");
    expect(container.querySelector("[data-draft-handoff-preview]")).toBeNull();
  });

  it("opens the on-demand Multi-Seat Reading Desk on card click and separates Objections, Clearances, and collapsed SILENT ≠ PASS seats", () => {
    const props = render();

    // Clicking the lone blocker card opens the Reading Desk drawer on Auth token handling.
    click(
      container.querySelector('[data-observatory-lone-card="auth token handling"] [role="button"]'),
    );

    const desk = container.querySelector('[data-council-reading-desk="true"]')!;
    expect(desk).not.toBeNull();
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

    // Escape reaches the Reading Desk only once the drawer and voice capture above it are gone.
    const pressEscape = () => {
      const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      act(() => {
        window.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const readingDesk = () => container.querySelector('[data-council-reading-desk="true"]');
    act(() => useCockpitStore.setState({ navOverlayOpen: true }));
    expect(pressEscape()).toBe(false);
    expect(readingDesk()).not.toBeNull();
    act(() => useCockpitStore.setState({ navOverlayOpen: false }));

    const cancelActive = vi.fn(() => true);
    const releaseVoice = registerVoiceBridge({ cancelActive, onRuntimeReset: vi.fn() });
    expect(pressEscape()).toBe(true);
    expect(cancelActive).toHaveBeenCalledTimes(1);
    expect(readingDesk()).not.toBeNull();
    releaseVoice();

    expect(pressEscape()).toBe(true);
    expect(readingDesk()).toBeNull();
  });

  it("flushes scroll offsets only on completion or detach and restores each scope on mount", () => {
    const matrix = () => container.querySelector<HTMLDivElement>(".syn-council-matrix-scroll")!;
    render({ scopeKey: "alpha", viewMode: "matrix" });
    const changed = vi.fn();
    const unsubscribe = subscribeCouncilScopeMemory(changed);
    try {
      const initial = readCouncilScopeMemory("alpha");
      matrix().scrollLeft = 88;
      matrix().scrollTop = 44;
      act(() => {
        matrix().dispatchEvent(new Event("scroll"));
      });
      expect(changed).not.toHaveBeenCalled();
      expect(readCouncilScopeMemory("alpha")).toBe(initial);
      act(() => {
        matrix().dispatchEvent(new Event("scrollend"));
      });
      expect(readCouncilScopeMemory("alpha")?.matrixScrollTop).toBe(44);
      matrix().scrollTop = 55;
      act(() => {
        matrix().dispatchEvent(new Event("scroll"));
      });
      render({ scopeKey: "alpha", viewMode: "observatory" });
      render({ scopeKey: "alpha", viewMode: "matrix" });
      expect([matrix().scrollTop, matrix().scrollLeft]).toEqual([55, 88]);
      render({ scopeKey: "beta", viewMode: "matrix" });
      expect([matrix().scrollTop, matrix().scrollLeft]).toEqual([0, 0]);
      render({ scopeKey: "alpha", viewMode: "matrix" });
      expect([matrix().scrollTop, matrix().scrollLeft]).toEqual([55, 88]);
    } finally {
      unsubscribe();
    }
  });

  it("supports seat filtering and card selection in the Signal Observatory", () => {
    render({ seats: SEATS.slice(0, 3) });

    // Click Error paths converging card -> opens Reading Desk on Error paths focused on Claude (highest severity).
    click(container.querySelector('[data-observatory-card="error paths"] .syn-obs-card-btn'));
    expect(text("[data-desk-topic-key]")).toBe("Error paths");
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-claude"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    // Seat filter chip narrows Observatory cards to findings raised by Codex.
    const codexChip = container.querySelector<HTMLButtonElement>(
      '[data-observatory-seat-chip="seat-codex"]',
    )!;
    click(codexChip);
    expect(codexChip.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-observatory-card="error paths"]')).not.toBeNull();
  });

  it("renders Full-Width Findings Matrix with inline evidence expansion, silent-helper disclosure, and SILENT ≠ PASS titles", () => {
    const helperSeat: CouncilMatrixInput = {
      agent: makeAgent({
        key: "seat-helper",
        subagentId: "seat-helper",
        seatIndex: 4,
        title: "UI Preview Generator",
        role: "general",
      }),
      reportMarkdown: "Rendered preview artifact.",
      structuredResult: null,
    };
    const props = render({ viewMode: "matrix", seats: [...SEATS, helperSeat] });

    const compact = container.querySelector('[data-council-compact-matrix="true"]')!;
    expect(compact).not.toBeNull();

    // All-silent helper seat is auto-collapsed behind the honest SILENT ≠ PASS toggle by default.
    const silentToggle = container.querySelector<HTMLButtonElement>(
      '[data-council-silent-toggle="true"]',
    )!;
    expect(silentToggle.textContent).toContain("1 silent seat hidden (SILENT ≠ PASS)");
    expect(
      compact.querySelector('[data-matrix-cell="auth token handling::seat-helper"]'),
    ).toBeNull();

    // Revealing silent seats exposes the helper column with SILENT ≠ PASS title and hollow glyph.
    click(silentToggle);
    const helperSilentCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="auth token handling::seat-helper"]',
    )!;
    expect(helperSilentCell.dataset.stance).toBe("silent");
    expect(helperSilentCell.title).toContain("SILENT ≠ PASS");
    expect(
      helperSilentCell.querySelector("[data-cell-glyph]")?.getAttribute("data-cell-glyph"),
    ).toBe("silent");

    const silentCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="auth token handling::seat-gemini"]',
    )!;
    expect(silentCell.dataset.stance).toBe("silent");
    expect(silentCell.title).toContain("SILENT ≠ PASS");
    expect(silentCell.querySelector("[data-cell-glyph]")?.getAttribute("data-cell-glyph")).toBe(
      "silent",
    );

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

    // Clicking a specific cell selects both topicKey and seatKey and opens the inline evidence tray.
    const minorCell = compact.querySelector<HTMLButtonElement>(
      '[data-matrix-cell="error paths::seat-codex"]',
    )!;
    click(minorCell);
    expect(minorCell.getAttribute("aria-pressed")).toBe("true");
    expect(compact.querySelector('[data-matrix-inline-evidence="error paths"]')).not.toBeNull();
    expect(
      compact
        .querySelector('[data-evidence-seat-key="seat-codex"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    // Clicking a seat column header inspects that seat directly.
    click(compact.querySelector('[data-seat-key="seat-codex"]'));
    expect(props.onInspectSeat).toHaveBeenCalledWith(CODEX_AGENT);
  });

  it("renders R1 -> R2 progression bar with resolved, persistent, and new delta pills and clickable resolved strip", () => {
    const r1Seats: ReadonlyArray<CouncilMatrixInput> = [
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
    const r2Seats: ReadonlyArray<CouncilMatrixInput> = [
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
      matrix: r2Matrix,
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

    // Clicking the NEW lone blocker opens the Reading Desk with round history note.
    expect(container.querySelector('[data-topic-delta="new"]')?.textContent).toBe("NEW");
    click(
      container.querySelector('[data-observatory-lone-card="auth token handling"] [role="button"]'),
    );
    expect(text('[data-reading-desk-round-note="new"]')).toContain("New in R2");

    // Clicking R1 switches rounds; clicking resolved chip inspects that resolved topic.
    click(bar.querySelector('[data-council-round-pill="wave-1"]'));
    expect(onSelectRound).toHaveBeenCalledWith("wave-1");
    click(container.querySelector('[data-resolved-topic-key="sql injection"]'));
    expect(onSelectResolvedTopic).toHaveBeenCalledWith("sql injection");
  });

  it("distinguishes blocking verdicts, failed runs, and operator approvals with separate exception stats and Serbian localization", async () => {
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

    expect(text('[data-overview-stat="blocking"]')).toContain("1 blocking verdict");
    expect(text('[data-overview-stat="failed"]')).toContain("1 failed run");
    expect(text('[data-overview-stat="approval"]')).toContain("1 awaiting approval");
    expect(container.querySelector('[data-council-blocker-jump="seat-0"]')?.textContent).toContain(
      "Seat 0",
    );

    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(
        container.querySelector('[data-council-blocker-jump="seat-0"]')?.textContent,
      ).toContain("Место 0");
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
    expect(text('[data-overview-stat="approval"]')).toContain("1 awaiting approval");
    expect(container.querySelectorAll(".syn-council-head-seat")).toHaveLength(4);
  });

  it("reaches blockers 22, 31 and 38 directly in a 40-seat fixture, restores coordinate across remounts, and flags changed or missing reports", () => {
    const buildFortySeats = (overrides?: {
      readonly mutate22?: boolean;
      readonly drop22?: boolean;
    }): ReadonlyArray<CouncilMatrixInput> =>
      Array.from({ length: 40 }, (_, index): CouncilMatrixInput | null => {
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
      }).filter((entry): entry is CouncilMatrixInput => entry !== null);

    const seats40 = buildFortySeats();
    render({ viewMode: "observatory", seats: seats40 });
    const chip = container.querySelector('[data-observatory-seat-chip="seat-39"]');
    click(chip);
    expect(chip?.getAttribute("aria-pressed")).toBe("true");
    render({ viewMode: "matrix", seats: seats40 });

    // Capped Matrix columns stay at 16 with direct blocker jump controls for all 3 blockers.
    expect(container.querySelectorAll(".syn-council-head-seat")).toHaveLength(16);
    expect(container.querySelectorAll("[data-council-blocker-jump]")).toHaveLength(3);

    const nextBlockerBtn = () =>
      container.querySelector<HTMLButtonElement>('[data-council-next-blocker="true"]')!;

    // Default focus starts on Seat 22 (Portrait cache), so Next blocker cycles 31 -> 38 -> 22 and expands inline evidence.
    expect(
      container
        .querySelector('[data-matrix-row="portrait cache"]')
        ?.getAttribute("data-selected-row"),
    ).toBe("true");

    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-31"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    expect(container.querySelector('[data-matrix-inline-evidence="importer"]')).not.toBeNull();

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
    expect(
      container
        .querySelector('[data-matrix-row="portrait cache"]')
        ?.getAttribute("data-selected-row"),
    ).toBe("true");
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
    const wave1Seats: ReadonlyArray<CouncilMatrixInput> = [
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
    const wave2Seats: ReadonlyArray<CouncilMatrixInput> = [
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
    expect(
      container.querySelector('[data-matrix-row="error paths"]')?.getAttribute("data-selected-row"),
    ).toBe("true");

    // Wave 2 keeps its own default blocker focus.
    render({ viewMode: "matrix", seats: wave2Seats });
    expect(
      container
        .querySelector('[data-matrix-row="auth token handling"]')
        ?.getAttribute("data-selected-row"),
    ).toBe("true");

    // Returning to Wave 1 restores Error paths + w1-b.
    render({ viewMode: "matrix", seats: wave1Seats });
    expect(
      container.querySelector('[data-matrix-row="error paths"]')?.getAttribute("data-selected-row"),
    ).toBe("true");
    expect(
      container
        .querySelector('[data-matrix-cell="error paths::w1-b"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("surfaces all lone high-criticality topics without capping, collapses single-seat minors into the tail, and differentiates failed vs blocking chips", () => {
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

    // All three lone high-criticality findings (Blocker, Major, Risk) appear in the Lone lane without capping.
    expect(container.querySelectorAll("[data-observatory-lone-card]")).toHaveLength(3);
    expect(
      container.querySelector('[data-observatory-lone-card="topic alpha"]')?.textContent,
    ).toContain("LONE BLOCKER");
    expect(
      container.querySelector('[data-observatory-lone-card="topic beta"]')?.textContent,
    ).toContain("LONE MAJOR");
    expect(
      container.querySelector('[data-observatory-lone-card="topic gamma"]')?.textContent,
    ).toContain("LONE RISK");

    // Low-signal single-seat minors and clearances fold cleanly into the collapsed tail.
    expect(container.querySelector('[data-observatory-tail="true"]')?.textContent).toContain(
      "4 low-signal single-seat notes",
    );

    // The tail toggle works under both filters: closed by default in Signal, open in All.
    const tailToggle = () =>
      container.querySelector('[data-observatory-tail="true"] .syn-obs-tail-toggle');
    const tailRows = () => container.querySelectorAll(".syn-obs-tail-row").length;
    expect([tailToggle()?.getAttribute("aria-expanded"), tailRows()]).toEqual(["false", 0]);
    click(container.querySelector('[data-council-signal-filter="all"]'));
    expect([tailToggle()?.getAttribute("aria-expanded"), tailRows()]).toEqual(["true", 4]);
    click(tailToggle());
    expect([tailToggle()?.getAttribute("aria-expanded"), tailRows()]).toEqual(["false", 0]);
    click(tailToggle());
    expect(tailRows()).toBe(4);

    // Failed seat chip uses '!' glyph while blocking seat chip uses '✕'.
    const failChip = container.querySelector('[data-observatory-seat-chip="seat-fail"]')!;
    const blockChip = container.querySelector('[data-observatory-seat-chip="seat-claude"]')!;
    expect(failChip.querySelector(".syn-obs-seat-chip-glyph")?.textContent).toBe("!");
    expect(blockChip.querySelector(".syn-obs-seat-chip-glyph")?.textContent).toBe("\u2715");
  });

  it("renders pure Serbian Cyrillic round codes (Р1/Р2) without Latin R in R1->R2 progression and Reading Desk", async () => {
    const r1Seats: ReadonlyArray<CouncilMatrixInput> = [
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
    const r2Seats: ReadonlyArray<CouncilMatrixInput> = [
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
      click(container.querySelector('[data-observatory-lone-card="auth leak"] [role="button"]'));
      expect(text('[data-reading-desk-round-note="new"]')).toContain(
        "Ново у Р2 · Није пријављено у Р1",
      );
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("places a converging finding with a single blocker escalator in both Observatory lanes and launches multi-seat Raw Columns", () => {
    const escalatedSeats: ReadonlyArray<CouncilMatrixInput> = [
      {
        agent: makeAgent({ key: "s0", seatIndex: 0, title: "Opus Reviewer" }),
        reportMarkdown:
          "## Verdict\nAPPROVE\n## Quota refresh\nNote: consider smoothing the gauge.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "s1", seatIndex: 1, title: "Neon Reviewer" }),
        reportMarkdown: "## Verdict\nAPPROVE\n## Quota refresh\nMinor: label spacing is tight.",
        structuredResult: null,
      },
      {
        agent: makeAgent({ key: "s2", seatIndex: 2, title: "Astra Reviewer" }),
        reportMarkdown:
          "## Verdict\nBLOCK\n## Quota refresh\nBlocker: failed refresh keeps stale quota.",
        structuredResult: null,
      },
    ];
    const props = render({ seats: escalatedSeats });

    expect(
      container.querySelector('[data-observatory-card="quota refresh"]')?.textContent,
    ).toContain("ONLY S2 BLOCKS");
    expect(
      container.querySelector('[data-observatory-lone-card="quota refresh"]')?.textContent,
    ).toContain("ONLY S2 BLOCKS");

    click(container.querySelector('[data-observatory-card="quota refresh"] .syn-obs-card-btn'));
    click(container.querySelector('[data-open-raw-columns="true"]'));
    expect(props.onCompareTopicInRaw).toHaveBeenCalledWith("quota refresh", ["s2", "s1", "s0"]);
  });
});

describe("CouncilLensPicker review wave builder", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => {
    ({ container, root } = view);
  });

  it("lists completed missions loaded only in a background pane", () => {
    const onOpenThread = vi.fn();
    const loadRoots = (roots: ReadonlyArray<string>) =>
      act(() =>
        useCockpitStore.setState({
          rootThreadsById: Object.fromEntries(
            roots.map((id) => [
              id,
              {
                ...createInitialActiveThreadState(),
                threadId: id,
                synchronized: true,
                projection: makeProjection(id, {
                  subagents: ["seat-1", "seat-2"].map((seat) =>
                    makeSubagentRecord({ id: seat, threadId: id, status: "completed" }),
                  ),
                }),
              },
            ]),
          ),
        }),
      );
    const candidates = () =>
      [...container.querySelectorAll<HTMLButtonElement>("[data-council-candidate]")].map((card) => [
        card.dataset.councilCandidate,
        card.textContent,
      ]);
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          done: makeNavThread("done", "alpha", { title: "Finished review" }),
          live: makeNavThread("live", "alpha", { title: "Live review", activeSubagentCount: 3 }),
        },
      },
    }));
    act(() => root.render(<CouncilLensPicker onOpenThread={onOpenThread} onOpenLens={vi.fn()} />));
    expect(candidates()).toEqual([["live", "Live review3 seats"]]);

    loadRoots(["done"]);
    expect(candidates()).toContainEqual(["done", "Finished review2 seats"]);
    expect(candidates()).toHaveLength(2);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-council-candidate="done"]')!.click(),
    );
    expect(onOpenThread).toHaveBeenCalledWith("done");

    loadRoots([]);
    expect(candidates()).toEqual([["live", "Live review3 seats"]]);
  });

  it("only opens a repo roster draft with a keyword that uniquely selects it", () => {
    const selectThread = vi.fn();
    const seed = (keywords: string[]) =>
      useCockpitStore.setState((state) => ({
        selectThread,
        settings: {
          ...state.settings,
          teamRosters: [
            { id: "local", name: "Local", keywords: ["shared"], seats: [{ id: "s1" }] },
          ],
        } as never,
        shell: {
          ...state.shell,
          projectsById: {
            alpha: makeProject({
              id: "alpha",
              title: "Alpha",
              workspaceRoot: "/alpha",
              repoTeamRosters: [{ id: "repo", name: "Repo", keywords, seats: [{ id: "s2" }] }],
            }),
          },
        },
      }));
    seed(["shared"]);
    act(() => root.render(<CouncilLensPicker onOpenThread={vi.fn()} onOpenLens={vi.fn()} />));
    const draft = () =>
      container.querySelector<HTMLButtonElement>("[data-review-wave-draft]")!.click();
    act(draft);
    expect(selectThread).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    act(() => seed(["shared", "repo-only"]));
    const suppress = (suppressedRosterIds: string[]) =>
      act(() =>
        useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
          ...current,
          suppressedRosterIds,
        })),
      );
    suppress(["repo"]);
    act(draft);
    expect(selectThread).not.toHaveBeenCalled();
    suppress([]);
    act(draft);
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toMatch(
      /^repo-only: /,
    );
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
