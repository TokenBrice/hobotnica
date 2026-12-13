import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import { findButtonByText, useCockpitTestRoot } from "../../testUtils/cockpitFixtures.ts";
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

  it("inserts the digest or a remediation directive and switches to raw columns", () => {
    const props = render();

    click(findButtonByText(container, "Insert into Parent Composer"));
    const digest = props.onInsertDigest.mock.calls[0]![0];
    expect(digest.startsWith("## Council Synthesis")).toBe(true);
    expect(digest).toBe(text("pre.syn-council-preview"));

    click(findButtonByText(container, "Spawn Remediation Wave"));
    const directive = props.onInsertDigest.mock.calls[1]![0];
    expect(directive).toContain('for "Harden auth refresh"');
    expect(directive).toContain(
      "1. [BLOCKER] Auth token handling: The refresh token is written to logs in plain text.",
    );

    click(findButtonByText(container, "Raw Columns"));
    expect(props.onSwitchToRawColumns).toHaveBeenCalledTimes(1);

    click(findButtonByText(container, "Clear"));
    expect(findButtonByText(container, "Spawn Remediation Wave")?.disabled).toBe(true);
    expect(findButtonByText(container, "Insert into Parent Composer")?.disabled).toBe(true);
  });

  it("omits the raw columns toggle when no handler is provided", () => {
    render({ onSwitchToRawColumns: undefined });

    expect(findButtonByText(container, "Raw Columns")).toBeUndefined();
  });
});
