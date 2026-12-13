import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { COUNCIL_PICKS_TOUCHED_KEY } from "../../state/councilMatrix.ts";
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

const CLAUDE_AGENT = makeAgent({
  key: "seat-claude",
  title: "Claude seat",
  providerDriver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  model: "claude-opus-5-5",
});
const CODEX_AGENT = makeAgent({ key: "seat-codex", title: "Codex seat" });
const RUNNING_AGENT = makeAgent({
  key: "seat-glm",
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
  { agent: RUNNING_AGENT, reportMarkdown: "", structuredResult: null },
];

describe("CouncilVerdictMatrix", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => {
    ({ container, root } = view);
  });

  function render(overrides: Partial<CouncilVerdictMatrixProps> = {}) {
    const handlers = {
      onInspectSeat: vi.fn<(agent: FleetAgentEntry) => void>(),
      onInsertDigest: vi.fn<(markdown: string) => void>(),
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
    act(() => (element as HTMLElement).click());
  }

  function text(selector: string): string {
    return container.querySelector(selector)?.textContent ?? "";
  }

  function matrixRow(label: string): HTMLButtonElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.syn-council-matrix-row"),
    ).find((row) => row.textContent?.includes(label));
  }

  it("renders the consensus arc and provider-rimmed seat verdict cards", () => {
    const props = render();

    expect(container.querySelector('svg[aria-label="Consensus 50% aligned"]')).not.toBeNull();
    expect(text(".syn-council-gauge-copy")).toContain("50% ALIGNED · 1 BLOCKER DIVERGENCE");
    expect(text(".syn-council-gauge-copy")).toContain("SPLIT VERDICT");

    const cards = Array.from(container.querySelectorAll<HTMLElement>(".syn-council-seat-card"));
    expect(cards.map((card) => card.querySelector(".syn-council-verdict")?.textContent)).toEqual([
      "BLOCK (1)",
      "APPROVE",
      "WORKING",
    ]);
    expect(cards[0]!.style.getPropertyValue("--syn-seat-color")).toBe("var(--provider-claude)");
    expect(cards[0]!.dataset.provider).toBe("claude");

    click(cards[1]);
    expect(props.onInspectSeat).toHaveBeenCalledWith(CODEX_AGENT);
  });

  it("draws a 160x86 consensus arc radar with ordered seat arcs, LEDs and divergence spikes", () => {
    render();

    const radar = container.querySelector<SVGSVGElement>("svg[data-consensus-radar]")!;
    expect(radar.getAttribute("width")).toBe("160");
    expect(radar.getAttribute("height")).toBe("86");
    const arcs = Array.from(radar.querySelectorAll<SVGGElement>("[data-radar-arc]"));
    expect(arcs.map((arc) => [arc.dataset.radarArc, arc.dataset.band])).toEqual([
      ["seat-codex", "approve"],
      ["seat-claude", "block"],
      ["seat-glm", "pending"],
    ]);
    expect(arcs[1]!.querySelector("path")?.getAttribute("style")).toContain(
      "var(--provider-claude)",
    );
    const leds = radar.querySelector<SVGGElement>("[data-radar-leds]")!;
    expect(leds.querySelectorAll("path")).toHaveLength(20);
    expect(leds.dataset.radarLeds).toBe("10");
    expect(leds.querySelectorAll('[data-lit="true"]')).toHaveLength(10);
    expect(
      Array.from(radar.querySelectorAll<SVGElement>("[data-radar-spike]")).map(
        (spike) => spike.dataset.radarSpike,
      ),
    ).toEqual(["blocker", "minor"]);
  });

  it("stamps chamfered severity pills with pips and hazard-stripes divergent blocker rows", () => {
    render();

    const auth = matrixRow("Auth token handling")!;
    expect(auth.dataset.severity).toBe("blocker");
    const pills = Array.from(auth.querySelectorAll<HTMLElement>(".syn-sev"));
    expect(pills.map((pill) => [pill.dataset.sev, pill.dataset.pips])).toEqual([
      ["blocker", "3"],
      ["pass", "0"],
      ["na", "0"],
    ]);
    expect(pills[0]!.querySelectorAll(".syn-sev-pips i")).toHaveLength(3);
    expect(matrixRow("Error paths")?.dataset.severity).toBe("major");
  });

  it("selects the highest-severity divergent row and shows its evidence drawer", () => {
    render();

    const auth = matrixRow("Auth token handling");
    expect(auth?.getAttribute("aria-pressed")).toBe("true");
    expect(auth?.dataset.divergent).toBe("true");
    const pills = Array.from(auth!.querySelectorAll(".syn-sev")).map((pill) => pill.textContent);
    expect(pills).toEqual(["BLOCKER", "PASS", "N/A"]);

    const drawer = container.querySelector('section[aria-label="Evidence and divergence"]')!;
    expect(drawer.textContent).toContain("The refresh token is written to logs in plain text.");
    expect(drawer.textContent).toContain("Looks good, tokens are redacted before logging.");
    expect(drawer.querySelector("pre.syn-council-code")?.textContent).toBe(
      "const leaked = logger.info({ token });",
    );
    expect(drawer.querySelector("pre .syn-tok-k")?.textContent).toBe("const");

    click(matrixRow("Error paths"));
    expect(matrixRow("Error paths")?.getAttribute("aria-pressed")).toBe("true");
    expect(matrixRow("Auth token handling")?.getAttribute("aria-pressed")).toBe("false");
    expect(drawer.textContent).toContain("retries swallow the original error.");
    expect(drawer.textContent).toContain("Minor: the retry message could be clearer.");
  });

  it("toggles picks between the evidence drawer and the synthesis buffer", () => {
    render();

    const header = () => text(".syn-council-buffer-head");
    const preview = () => text("pre.syn-council-preview");
    expect(header()).toBe("SYNTHESIS BUFFER · 2 PICKED FINDINGS");
    expect(text(".syn-council-auto")).toContain("Auto-picked top blockers and majors");

    click(findButtonByText(container, "Clear"));
    expect(header()).toBe("SYNTHESIS BUFFER · 0 PICKED FINDINGS");
    expect(preview()).toContain("_No findings picked._");

    click(matrixRow("Error paths"));
    const codexEvidence = container.querySelector(
      'article[aria-label="Codex seat on Error paths"]',
    );
    const addButton = codexEvidence?.querySelector<HTMLButtonElement>("button.syn-council-add");
    expect(addButton?.textContent).toBe("+ Add to Synthesis");
    click(addButton);

    expect(header()).toBe("SYNTHESIS BUFFER · 1 PICKED FINDING");
    expect(addButton?.textContent).toBe("Added");
    expect(addButton?.getAttribute("aria-pressed")).toBe("true");
    expect(preview()).toContain(
      "- **Error paths** · Codex seat: Minor: the retry message could be clearer.",
    );

    click(container.querySelector('button[aria-label="Remove Error paths from Codex seat"]'));
    expect(header()).toBe("SYNTHESIS BUFFER · 0 PICKED FINDINGS");
    expect(addButton?.textContent).toBe("+ Add to Synthesis");
  });

  it("previews destination and source before inserting a digest or remediation directive and switches to raw columns", () => {
    useCockpitStore.setState((state) => ({
      draftsByThreadId: {
        ...state.draftsByThreadId,
        "thread-council": { text: "Check both aliases", attachments: [], updatedAtMs: T0_MS },
      },
    }));
    const props = render({ sourceLabel: "Wave 2 · 3 seats" });

    click(findButtonByText(container, "Insert into owning draft"));
    expect(props.onInsertDigest).not.toHaveBeenCalled();
    const digestPreview = container.querySelector('[data-draft-handoff-preview="digest"]')!;
    expect(digestPreview).not.toBeNull();
    expect(digestPreview.querySelector("[data-handoff-destination]")?.textContent).toContain(
      "Harden auth refresh draft",
    );
    expect(digestPreview.querySelector("[data-handoff-source]")?.textContent).toBe(
      "Wave 2 · 3 seats",
    );
    expect(digestPreview.querySelector("[data-draft-handoff-existing]")?.textContent).toContain(
      "Check both aliases",
    );

    expect(document.activeElement).toBe(digestPreview.querySelector("[data-draft-handoff-cancel]"));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(props.onInsertDigest).not.toHaveBeenCalled();
    expect(container.querySelector("[data-draft-handoff-preview]")).toBeNull();

    click(findButtonByText(container, "Insert into owning draft"));
    click(container.querySelector('[data-draft-handoff-confirm="true"]'));
    const digest = props.onInsertDigest.mock.calls[0]![0];
    expect(digest.startsWith("## Council Synthesis")).toBe(true);
    expect(digest).toBe(text("pre.syn-council-preview"));

    click(findButtonByText(container, "Draft remediation wave"));
    expect(props.onInsertDigest).toHaveBeenCalledTimes(1);
    const remediationPreview = container.querySelector(
      '[data-draft-handoff-preview="remediation"]',
    )!;
    expect(remediationPreview.querySelector("[data-handoff-source]")?.textContent).toBe(
      "Wave 2 · 3 seats",
    );
    expect(remediationPreview.querySelector("[data-draft-handoff-payload]")?.textContent).toContain(
      "## Remediation wave",
    );
    click(remediationPreview.querySelector('[data-draft-handoff-confirm="true"]'));
    const directive = props.onInsertDigest.mock.calls[1]![0];
    expect(directive).toContain('for "Harden auth refresh"');
    expect(directive).toContain(
      "1. [BLOCKER] Auth token handling: The refresh token is written to logs in plain text.",
    );

    click(findButtonByText(container, "Raw Columns"));
    expect(props.onSwitchToRawColumns).toHaveBeenCalledTimes(1);

    click(findButtonByText(container, "Clear"));
    expect(findButtonByText(container, "Draft remediation wave")?.disabled).toBe(true);
    expect(findButtonByText(container, "Insert into owning draft")?.disabled).toBe(true);
  });

  it("feeds the synthesis funnel one fiber per picked seat", () => {
    render();

    const funnel = () => container.querySelector<SVGSVGElement>("svg[data-funnel-seats]")!;
    // Both auto picks come from the Claude seat.
    expect(funnel().dataset.funnelSeats).toBe("1");
    expect(
      Array.from(funnel().querySelectorAll<SVGPathElement>("[data-funnel-fiber]")).map(
        (fiber) => fiber.dataset.funnelFiber,
      ),
    ).toEqual(["seat-claude"]);

    click(matrixRow("Error paths"));
    click(
      container
        .querySelector('article[aria-label="Codex seat on Error paths"]')
        ?.querySelector("button.syn-council-add"),
    );
    expect(funnel().dataset.funnelSeats).toBe("2");

    click(findButtonByText(container, "Clear"));
    expect(funnel().dataset.funnelSeats).toBe("0");
    expect(funnel().querySelector("[data-funnel-fiber]")).toBeNull();
  });

  it("persists the selected topic and picks per thread across remounts", () => {
    render();

    click(matrixRow("Error paths"));
    expect(useCockpitStore.getState().councilTopicKeyByThreadId["thread-council"]).toBe(
      "error paths",
    );
    click(findButtonByText(container, "Clear"));
    expect(useCockpitStore.getState().councilPicksByThreadId["thread-council"]).toEqual({
      [COUNCIL_PICKS_TOUCHED_KEY]: "1",
    });
    click(
      container
        .querySelector('article[aria-label="Codex seat on Error paths"]')
        ?.querySelector("button.syn-council-add"),
    );
    expect(useCockpitStore.getState().councilPicksByThreadId["thread-council"]).toEqual({
      [COUNCIL_PICKS_TOUCHED_KEY]: "1",
      "seat-codex::error paths": "seat-codex",
    });

    act(() => root.render(<div />));
    render();
    expect(matrixRow("Error paths")?.getAttribute("aria-pressed")).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 1 PICKED FINDING");
    expect(text(".syn-council-auto")).not.toContain("Auto-picked");

    // Another thread keeps its own auto picks.
    act(() => root.render(<div />));
    render({ threadId: "thread-other" });
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 2 PICKED FINDINGS");
    expect(matrixRow("Auth token handling")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("states seat scope, missing reports, evidence sources and the digest destination", () => {
    const silentAgent = makeAgent({ key: "seat-silent", title: "Silent seat" });
    const props = render({
      seats: [...SEATS, { agent: silentAgent, reportMarkdown: "  ", structuredResult: null }],
    });

    const scope = container.querySelector('[aria-label="Seat scope"]')!;
    expect(scope.querySelector(".syn-council-scope-thread")?.textContent).toBe(
      "Harden auth refresh",
    );
    expect(
      Array.from(scope.querySelectorAll<HTMLElement>("[data-scope-fact]")).map((fact) => [
        fact.dataset.scopeFact,
        fact.textContent,
      ]),
    ).toEqual([
      ["seats", "4 seats"],
      ["reported", "2 reported"],
      ["working", "1 working"],
      ["missing", "1 no report"],
      ["divergent", "2 unresolved topics"],
    ]);
    const silentCard = container.querySelector<HTMLElement>('[data-seat-key="seat-silent"]');
    expect(silentCard?.dataset.report).toBe("missing");
    expect(silentCard?.textContent).toContain("No report yet");
    expect(container.querySelector('[data-seat-key="seat-glm"]')?.getAttribute("data-report")).toBe(
      "working",
    );

    const drawer = container.querySelector('section[aria-label="Evidence and divergence"]')!;
    const claude = drawer.querySelector('article[aria-label="Claude seat on Auth token handling"]');
    expect(claude?.querySelector(".syn-council-evidence-source")?.textContent).toContain(
      "Source · ",
    );
    click(claude?.querySelector('button[aria-label="Open Claude seat report"]'));
    expect(props.onInspectSeat).toHaveBeenCalledWith(CLAUDE_AGENT);
    expect(
      drawer.querySelector('article[aria-label="Silent seat on Auth token handling"]')?.textContent,
    ).toContain("No report");

    expect(text("[data-digest-destination]")).toBe("Lands inHarden auth refresh draft");
  });

  it("omits the raw columns toggle when no handler is provided", () => {
    render({ onSwitchToRawColumns: undefined });

    expect(findButtonByText(container, "Raw Columns")).toBeUndefined();
  });

  it("switches matrix copy live to Serbian Cyrillic and back without altering digests or directives", async () => {
    const props = render();

    try {
      await act(async () => setLanguage("sr-Cyrl"));

      expect(container.querySelector('section[aria-label="Матрица одлука већа"]')).not.toBeNull();
      expect(text(".syn-council-gauge-copy")).toContain("50% УСКЛАЂЕНО · 1 БЛОКИРАЈУЋЕ РАЗИЛАЖЕЊЕ");
      expect(text(".syn-council-gauge-copy")).toContain("ПОДЕЉЕНА ОДЛУКА");
      expect(
        Array.from(container.querySelectorAll(".syn-council-verdict"), (el) => el.textContent),
      ).toEqual(["БЛОКИРАЈ (1)", "ОДОБРИ", "РАДИ"]);
      expect(
        Array.from(container.querySelectorAll<HTMLElement>("[data-scope-fact]"), (el) => [
          el.dataset.scopeFact,
          el.textContent,
        ]),
      ).toEqual([
        ["seats", "3 места"],
        ["reported", "2 извештаја"],
        ["working", "1 ради"],
        ["divergent", "2 нерешене теме"],
      ]);

      const auth = matrixRow("Auth token handling")!;
      expect(Array.from(auth.querySelectorAll(".syn-sev"), (el) => el.textContent)).toEqual([
        "БЛОКЕР",
        "ПРОЛАЗИ",
        "Н/П",
      ]);
      const drawer = container.querySelector('section[aria-label="Докази и разилажења"]')!;
      expect(drawer.textContent).toContain("The refresh token is written to logs in plain text.");
      expect(drawer.textContent).toContain("Још ради");
      expect(text(".syn-council-buffer-head")).toBe("БАФЕР СИНТЕЗЕ · 2 ИЗАБРАНА НАЛАЗА");
      expect(text("[data-digest-destination]")).toBe("ОдредиштеНацрт · Harden auth refresh");

      click(findButtonByText(container, "Убаци у нацрт матичне нити"));
      expect(
        container.querySelector('[data-draft-handoff-preview="digest"]')?.textContent,
      ).toContain("Преглед нацрта налаза");
      click(container.querySelector('[data-draft-handoff-confirm="true"]'));
      const digest = props.onInsertDigest.mock.calls[0]![0];
      expect(digest.startsWith("## Council Synthesis")).toBe(true);
      expect(digest).toContain("**Picked:** 2 findings");

      click(findButtonByText(container, "Нацрт таласа исправки"));
      expect(
        container.querySelector('[data-draft-handoff-preview="remediation"]')?.textContent,
      ).toContain("Преглед нацрта таласа исправки");
      click(container.querySelector('[data-draft-handoff-confirm="true"]'));
      const directive = props.onInsertDigest.mock.calls[1]![0];
      expect(directive).toContain(
        'Spawn a remediation wave to fix the council findings below for "Harden auth refresh".',
      );
      expect(directive).toContain("1. [BLOCKER] Auth token handling:");

      await act(async () => setLanguage("en"));
      expect(
        container.querySelector('section[aria-label="Council verdict matrix"]'),
      ).not.toBeNull();
      expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 2 PICKED FINDINGS");
      expect(text(".syn-council-gauge-copy")).toContain("50% ALIGNED · 1 BLOCKER DIVERGENCE");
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
    render({ seats: waiting });
    expect(
      Array.from(container.querySelectorAll(".syn-council-verdict"), (el) =>
        el.textContent?.toLowerCase(),
      ),
    ).toEqual(["paused", "needs input", "needs secret", "needs approval"]);
    expect(text('[data-overview-stat="approval"]')).toContain("1 awaiting approval");
  });
  it("distinguishes blocking verdicts, failed runs, and operator approvals with separate labels and shapes", async () => {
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

    // Seat 0 renders verbatim as Seat 0 (never shifted to 1).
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
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("reaches blockers 22, 31 and 38 directly in a 40-seat fixture, restores passage across remounts, and flags changed or missing reports", () => {
    const buildFortySeats = (overrides?: {
      readonly mutate22?: boolean;
      readonly drop22?: boolean;
    }): ReadonlyArray<CouncilVerdictMatrixSeatInput> =>
      Array.from({ length: 40 }, (_, index): CouncilVerdictMatrixSeatInput | null => {
        const num = index + 1;
        const isPending = num === 40;
        if (overrides?.drop22 && num === 22) {
          return null;
        }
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
    render({ seats: seats40, sourceLabel: "Wave 08 · 40 seats" });

    // Overview marks render 40 non-interactive marks with chevrons for 22/31/38, hollow for 40, ticks for completed.
    const marksBar = container.querySelector('[data-council-seat-marks="true"]')!;
    expect(marksBar.getAttribute("aria-hidden")).toBe("true");
    expect(marksBar.querySelectorAll("[data-mark-kind]")).toHaveLength(40);
    expect(marksBar.querySelectorAll('[data-mark-kind="blocking"]')).toHaveLength(3);
    expect(
      marksBar.querySelector('[data-mark-seat-key="seat-40"]')?.getAttribute("data-mark-kind"),
    ).toBe("pending");
    expect(
      marksBar.querySelector('[data-mark-seat-key="seat-1"]')?.getAttribute("data-mark-kind"),
    ).toBe("completed");

    expect(container.querySelectorAll("[data-evidence-seat-key]").length).toBeLessThanOrEqual(12);
    // Seat strip is capped to 16 cards yet still includes blockers 22, 31, and 38 with verbatim numbers.
    expect(container.querySelectorAll(".syn-council-seat-card")).toHaveLength(16);
    expect(
      container.querySelector('[data-seat-key="seat-22"]')?.getAttribute("data-seat-index"),
    ).toBe("22");
    expect(
      container.querySelector('[data-seat-key="seat-31"]')?.getAttribute("data-seat-index"),
    ).toBe("31");
    expect(
      container.querySelector('[data-seat-key="seat-38"]')?.getAttribute("data-seat-index"),
    ).toBe("38");

    // Next blocker cycles 22 -> 31 -> 38 -> 22 directly.
    const nextBlockerBtn = () =>
      container.querySelector<HTMLButtonElement>('[data-council-next-blocker="true"]')!;
    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    expect(matrixRow("Portrait cache")?.getAttribute("aria-pressed")).toBe("true");

    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-31"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    expect(matrixRow("Importer")?.getAttribute("aria-pressed")).toBe("true");

    click(nextBlockerBtn());
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-38"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");

    // Jump back directly to Seat 22 via named blocker button and pick its finding.
    click(container.querySelector('[data-council-blocker-jump="seat-22"]'));
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    click(findButtonByText(container, "Clear"));
    click(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.querySelector("button.syn-council-add"),
    );
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 1 PICKED FINDING");

    // Unmount and remount unchanged (simulating Inspect -> Triage -> Ctrl+Shift+S return).
    act(() => root.render(<div />));
    render({ seats: seats40, sourceLabel: "Wave 08 · 40 seats" });
    expect(matrixRow("Portrait cache")?.getAttribute("aria-pressed")).toBe("true");
    expect(
      container
        .querySelector('[data-evidence-seat-key="seat-22"]')
        ?.getAttribute("data-focused-passage"),
    ).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 1 PICKED FINDING");
    expect(container.querySelector("[data-council-change-notice]")).toBeNull();

    // Remount with a changed Seat 22 report: identifies change and discards stale pick.
    act(() => root.render(<div />));
    render({ seats: buildFortySeats({ mutate22: true }), sourceLabel: "Wave 08 · 40 seats" });
    expect(
      container.querySelector('[data-council-change-notice="changed"]')?.textContent,
    ).toContain("Seat 22");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 0 PICKED FINDINGS");

    // Remount with Seat 22 missing from the wave: identifies missing report.
    act(() => root.render(<div />));
    render({ seats: buildFortySeats({ drop22: true }), sourceLabel: "Wave 08 · 39 seats" });
    expect(
      container.querySelector('[data-council-change-notice="missing"]')?.textContent,
    ).toContain("Seat 22");
  });

  it("keeps per-wave and explicit cross-wave topic and pick continuity isolated on the same thread", () => {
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
    const crossWaveSeats = [wave1Seats[0]!, wave2Seats[1]!];

    // Select Error paths on Wave 1 and clear its picks.
    render({ seats: wave1Seats });
    click(matrixRow("Error paths"));
    click(findButtonByText(container, "Clear"));
    expect(matrixRow("Error paths")?.getAttribute("aria-pressed")).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 0 PICKED FINDINGS");

    // Wave 2 on the SAME thread keeps its own default topic and auto picks.
    render({ seats: wave2Seats });
    expect(matrixRow("Auth token handling")?.getAttribute("aria-pressed")).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 2 PICKED FINDINGS");

    // Cross-wave pinned set {w1-a, w2-b} keeps its own independent state.
    render({ seats: crossWaveSeats });
    click(matrixRow("Error paths"));
    expect(matrixRow("Error paths")?.getAttribute("aria-pressed")).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 2 PICKED FINDINGS");

    // Returning to Wave 1 restores Wave 1's cleared buffer and selected topic.
    render({ seats: wave1Seats });
    expect(matrixRow("Error paths")?.getAttribute("aria-pressed")).toBe("true");
    expect(text(".syn-council-buffer-head")).toBe("SYNTHESIS BUFFER · 0 PICKED FINDINGS");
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
