import type {
  WireOrchestrationV2Subagent,
  WireOrchestrationV2SubagentTurnItem,
  WireOrchestrationV2ThreadProjection,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { runSessionTeardown } from "../state/store/sessionTeardown.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  findButtonByText,
  flushMarkdownRender,
  makeCodexProjection,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";

const T0 = "2026-11-27T10:00:00.000Z";
const T0_MS = Date.parse(T0);
const THREAD_ID = "thread-round";

beforeAll(async () => {
  await import("./synaptic/CouncilVerdictMatrix.tsx");
});

function seatTitle(id: string): string {
  return `Round ${id}`;
}

function makeSubagent(id: string, result: string | null): WireOrchestrationV2Subagent {
  return {
    id,
    threadId: THREAD_ID,
    runId: "run-2",
    parentNodeId: "node-root",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: "codex",
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    title: seatTitle(id),
    model: "gpt-6.2-astra",
    modelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    status: "completed",
    prompt: "Review the patch",
    result,
    startedAt: T0,
    updatedAt: T0,
    completedAt: T0,
  };
}

function makeTurnItem(subagent: WireOrchestrationV2Subagent): WireOrchestrationV2SubagentTurnItem {
  return {
    id: "report-item",
    type: "subagent",
    threadId: THREAD_ID,
    runId: subagent.runId,
    nodeId: subagent.parentNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: subagent.title,
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
    subagentId: subagent.id,
    origin: subagent.origin,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    childThreadId: null,
    prompt: subagent.prompt,
    result: "",
  };
}

function makeRoundProjection(
  subagents: ReadonlyArray<WireOrchestrationV2Subagent>,
): WireOrchestrationV2ThreadProjection {
  return makeCodexProjection(
    THREAD_ID,
    { subagents: [...subagents] },
    {
      title: "Round thread",
    },
  );
}

describe("CouncilCompare cache, continuity, 40-seat blockers, and draft handoff preview", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });

  it("reuses unchanged reports across remounts, retires superseded results, and invalidates on auth reset", async () => {
    const id = "seat-cache-1";
    const subagentV1 = { ...makeSubagent(id, null), resultOmitted: true as const };
    const itemV1 = {
      ...makeTurnItem(subagentV1),
      id: "cache-item-1",
      status: "completed" as const,
      resultOmitted: true as const,
    };
    let reportBody = "## Verdict\nAPPROVE\n## Summary\nFirst cached report.";
    const { resultOmitted: _omitted, ...resolvedItemBase } = itemV1;
    const getTurnItem = vi.fn(() =>
      Promise.resolve({
        item: { ...resolvedItemBase, result: reportBody },
      }),
    );

    useCockpitStore.setState({
      authStatus: "authenticated",
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection([subagentV1]), turnItems: [itemV1] },
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First cached report.");

    // Unmount and remount unchanged -> cache hit, 0 extra getTurnItem calls.
    act(() => root.render(<div />));
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First cached report.");

    // Superseded result (updated completedAt) -> old cache retired, fresh report fetched.
    reportBody = "## Verdict\nBLOCK\n## Blockers\n- Superseded blocker.";
    const subagentV2 = {
      ...subagentV1,
      completedAt: "2026-11-27T10:05:00.000Z",
      updatedAt: "2026-11-27T10:05:00.000Z",
    };
    const itemV2 = {
      ...itemV1,
      completedAt: "2026-11-27T10:05:00.000Z",
      updatedAt: "2026-11-27T10:05:00.000Z",
    };
    await act(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: { ...makeRoundProjection([subagentV2]), turnItems: [itemV2] },
        },
      }));
    });
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Superseded blocker.");

    // Auth reset clears cache via session teardown and forces fresh fetch after re-auth.
    act(() => root.render(<div />));
    act(() => {
      runSessionTeardown();
      useCockpitStore.setState({ authStatus: "unauthenticated" });
    });
    act(() => useCockpitStore.setState({ authStatus: "authenticated" }));
    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    expect(getTurnItem).toHaveBeenCalledTimes(3);
  });

  it("never lets a late report from a retired run replace more recent evidence in the cache", async () => {
    const id = "superseded";
    const projection = (updatedAt: string) => {
      const agent = {
        ...makeSubagent(id, null),
        resultOmitted: true as const,
        completedAt: updatedAt,
        updatedAt,
      };
      return {
        ...makeRoundProjection([agent]),
        turnItems: [
          {
            ...makeTurnItem(agent),
            status: "completed" as const,
            completedAt: updatedAt,
            updatedAt,
            resultOmitted: true as const,
          },
        ],
      };
    };
    const old = projection(T0);
    const fresh = projection(new Date(T0_MS + 25_000).toISOString());
    const oldRequest = Promise.withResolvers<{ item: WireOrchestrationV2SubagentTurnItem }>();
    const getTurnItem = vi
      .fn()
      .mockImplementationOnce(() => oldRequest.promise)
      .mockResolvedValueOnce({
        item: { ...fresh.turnItems[0], resultOmitted: false, result: "Current report" },
      })
      .mockResolvedValue({ item: null });
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      authStatus: "authenticated",
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: [id] },
      activeThread: { ...createInitialActiveThreadState(), threadId: THREAD_ID, projection: old },
    });
    const review = <CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />;
    await act(async () => root.render(review));
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    await act(async () =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, projection: fresh },
      })),
    );
    expect(container.textContent).toContain("Current report");
    const { resultOmitted: _, ...oldItem } = old.turnItems[0]!;
    await act(async () =>
      oldRequest.resolve({ item: { ...oldItem, result: "Late obsolete report" } }),
    );
    expect(container.textContent).not.toContain("Late obsolete report");
    act(() => root.render(<div />));
    await act(async () => root.render(review));
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Current report");
  });

  it("defaults to Observatory, shares { seatKey, topicKey } across Observatory, Matrix, and Raw Columns heading jumps, and omits all draft/pick chrome", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    const claudeReport = [
      "## Verdict",
      "BLOCK",
      "## Blockers",
      "### Auth token leak",
      "Refresh token is serialized into error logs.",
      "## Majors",
      "### Retry backoff",
      "Retries drop the root error.",
    ].join("\n");
    const codexReport = [
      "## Verdict",
      "APPROVE",
      "## Auth token leak",
      "Looks good, tokens are redacted.",
      "## Retry backoff",
      "Minor: add jitter to backoff.",
    ].join("\n");
    const subagents = [
      { ...makeSubagent("seat-claude", claudeReport), seatIndex: 0 },
      { ...makeSubagent("seat-codex", codexReport), seatIndex: 1 },
    ];
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeLens: "council",
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-claude", "seat-codex"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { "Retry backoff": 420 } });
    try {
      await act(async () => {
        root.render(<CouncilCompare threadId={THREAD_ID} />);
      });
      await act(async () => {
        await vi.dynamicImportSettled();
      });

      // Default mode is Observatory with zero Insert Digest / Synthesis / Draft Remediation chrome.
      expect(findButtonByText(container, "Observatory")?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector('[data-council-observatory="true"]')).not.toBeNull();
      expect(container.textContent).not.toContain("Insert Digest");
      expect(container.textContent).not.toContain("SYNTHESIS BUFFER");
      expect(container.textContent).not.toContain("Draft remediation wave");
      expect(container.querySelector("[data-draft-handoff-preview]")).toBeNull();

      // Default focus is the lone blocker topic (Auth token leak), highlighted in Lone High-Criticality with Desk closed by default.
      expect(container.querySelector('[data-observatory-board="true"]')).not.toBeNull();
      expect(
        container.querySelector('[data-observatory-lone-card="auth token leak"]'),
      ).not.toBeNull();
      expect(container.querySelector('[data-council-reading-desk="true"]')).toBeNull();
      expect(container.querySelector("[data-council-hero-verdict]")?.textContent).toBe("HOLD");
      expect(container.querySelector("[data-council-consensus-badge]")?.textContent).toBe(
        "LONE BLOCKER",
      );

      // Click Retry backoff card in Observatory -> opens Reading Desk drawer and updates shared coordinate.
      const retryCardBtn = container.querySelector<HTMLButtonElement>(
        '[data-observatory-card="retry backoff"] .syn-obs-card-btn',
      )!;
      act(() => {
        retryCardBtn.click();
      });
      expect(container.querySelector("[data-desk-topic-key]")?.textContent).toBe("Retry backoff");

      // Switch to Matrix -> same topicKey ("retry backoff") remains selected!
      await act(async () => findButtonByText(container, "Matrix")!.click());
      expect(container.querySelector('[data-council-compact-matrix="true"]')).not.toBeNull();
      expect(
        container
          .querySelector('[data-matrix-row="retry backoff"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");

      // Select Codex cell on Retry backoff in Matrix, then switch to Raw Columns -> jumps straight to Retry backoff heading!
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-matrix-cell="retry backoff::seat-codex"]')!
          .click();
      });
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      expect(findButtonByText(container, "Raw Columns")?.getAttribute("aria-pressed")).toBe("true");
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-codex"]')
          ?.scrollTop,
      ).toBe(420);
      expect(findButtonByText(container, "Insert Digest")).toBeUndefined();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("renders R1 -> R2 progression bar across multiple waves, computes resolved/persistent/new deltas, and jumps to prior resolved topics", async () => {
    const r1A = {
      ...makeSubagent(
        "r1-a",
        "## Verdict\nBLOCK\n## Blockers\n### SQL injection\nInterpolated SQL.\n## Majors\n### Retry backoff\nSwallows error.",
      ),
      runId: "run-1",
      startedAt: new Date(T0_MS).toISOString(),
      completedAt: new Date(T0_MS + 1_000).toISOString(),
    };
    const r1B = {
      ...makeSubagent(
        "r1-b",
        "## Verdict\nAPPROVE\n## SQL injection\nLooks good.\n## Retry backoff\nLooks good.",
      ),
      runId: "run-1",
      startedAt: new Date(T0_MS + 100).toISOString(),
      completedAt: new Date(T0_MS + 1_100).toISOString(),
    };
    const r2A = {
      ...makeSubagent(
        "r2-a",
        "## Verdict\nBLOCK\n## Blockers\n### Auth token leak\nPlaintext token.\n## Majors\n### Retry backoff\nStill swallows error.",
      ),
      runId: "run-2",
      startedAt: new Date(T0_MS + 60_000).toISOString(),
      completedAt: new Date(T0_MS + 61_000).toISOString(),
    };
    const r2B = {
      ...makeSubagent(
        "r2-b",
        "## Verdict\nAPPROVE\n## Auth token leak\nLooks good.\n## Retry backoff\nLooks good.",
      ),
      runId: "run-2",
      startedAt: new Date(T0_MS + 60_100).toISOString(),
      completedAt: new Date(T0_MS + 61_100).toISOString(),
    };

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      activeLens: "council",
      compareOpen: true,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection([r1A, r1B, r2A, r2B]),
      },
    });
    useCockpitStore.getState().openCompareWithKeys(THREAD_ID, ["r2-a", "r2-b"]);

    await act(async () => {
      root.render(<CouncilCompare threadId={THREAD_ID} />);
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // R2 is active with R1 -> R2 progression bar and 1 RESOLVED / 1 PERSISTENT / 1 NEW.
    const bar = container.querySelector('[data-council-rounds-bar="true"]')!;
    expect(bar).not.toBeNull();
    expect(bar.querySelector('[data-round-number="2"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-delta-kind="resolved"]')?.textContent).toBe("1 RESOLVED");
    expect(container.querySelector('[data-delta-kind="persistent"]')?.textContent).toBe(
      "1 PERSISTENT",
    );
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("1 NEW");

    // Clicking the resolved topic chip switches to R1 and focuses "SQL injection".
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-resolved-topic-key="sql injection"]')!
        .click();
    });
    expect(container.querySelector('[data-round-number="1"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(container.querySelector('[data-observatory-lone-card="sql injection"]')).not.toBeNull();
  });

  function spyColumnRects(offsets: {
    readonly headings?: Readonly<Record<string, number>> | undefined;
    readonly blockerFinding?: number | undefined;
  }) {
    const makeRect = (top: number, height: number, width = 400): DOMRect =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: width,
        width,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-compare-scroll-key")) {
        return makeRect(100, 400);
      }
      const scrollTop = this.closest<HTMLElement>("[data-compare-scroll-key]")?.scrollTop ?? 0;
      if (
        offsets.blockerFinding !== undefined &&
        this.getAttribute("data-finding-priority") === "blocker"
      ) {
        return makeRect(100 + offsets.blockerFinding - scrollTop, 36);
      }
      if (/^H[1-4]$/u.test(this.tagName)) {
        const offset = offsets.headings?.[(this.textContent ?? "").trim()];
        if (offset !== undefined) {
          return makeRect(100 + offset - scrollTop, 24);
        }
      }
      return makeRect(0, 0, 0);
    });
  }

  it("reaches blockers 22, 31, and 38 directly via Next blocker in a 40-seat Raw Columns view and remembers columns/view across remounts", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const longIntro = Array.from({ length: 12 }, (_, idx) => `Context paragraph ${idx + 1}.`).join(
      "\n\n",
    );
    const subagents = Array.from({ length: 40 }, (_, index) => {
      const num = index + 1;
      const isBlocker = num === 22 || num === 31 || num === 38;
      return {
        ...makeSubagent(
          `seat-${num}`,
          isBlocker
            ? `## Verdict\nBLOCK\n\n## Background\n${longIntro}\n\n## Blockers\n- Blocker at seat ${num}`
            : "## Verdict\nAPPROVE\n## Summary\nClean.",
        ),
        seatIndex: num,
        title: `Seat ${num} review`,
      };
    });
    const keys = subagents.map((s) => s.id);
    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: keys },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { Blockers: 540 } });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      const marks = container.querySelector('[data-council-seat-marks="true"]')!;
      expect(marks.querySelectorAll("[data-mark-kind]")).toHaveLength(40);
      expect(marks.querySelectorAll('[data-mark-kind="blocking"]')).toHaveLength(3);

      const nextBlocker = container.querySelector<HTMLButtonElement>(
        '[data-council-next-blocker="true"]',
      )!;
      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-22"]')?.scrollTop,
      ).toBe(540);

      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-31"]')?.scrollTop,
      ).toBe(540);

      act(() => nextBlocker.click());
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-38"]')?.scrollTop,
      ).toBe(540);

      // Unmount and remount -> remembers open column seat-38, its scrolled position, and Raw Columns view mode.
      act(() => root.render(<div />));
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-38"]')?.scrollTop,
      ).toBe(540);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("queues blocker jumps over stale saved offsets and targets hydrated structured findings when present", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const subagents = [
      makeSubagent("seat-1", "## Verdict\nAPPROVE\n## Summary\nClean 1."),
      makeSubagent("seat-2", "## Verdict\nAPPROVE\n## Summary\nClean 2."),
      makeSubagent(
        "seat-md",
        "## Verdict\nBLOCK\n\n## Intro\nLong narrative before blockers.\n\n## Blockers\n- Prose blocker finding",
      ),
      makeSubagent(
        "seat-struct",
        "## Verdict\nBLOCK\n\n## Intro\nLong narrative before prose blockers.\n\n## Blockers\n- Prose fallback",
      ),
    ];
    const structItem = {
      ...makeTurnItem(subagents[3]!),
      id: "item-struct",
      status: "completed" as const,
      completedAt: T0,
      result: subagents[3]!.result,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Structured blocker",
        blockersCount: 1,
        majorsCount: 1,
        minorsCount: 0,
      },
    };
    const structDeferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
      readonly structuredResult: {
        readonly status: "accepted";
        readonly sourceRunId: string;
        readonly value: unknown;
      };
    }>();
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      if (itemId === "item-struct") return structDeferred.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-1", "seat-2", "seat-md", "seat-struct"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: [structItem] },
      },
    });

    const rectSpy = spyColumnRects({ headings: { Blockers: 560 }, blockerFinding: 85 });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();

      // Open seat-md, record a stale saved scroll offset (75), then replace open columns with seat-1 and seat-2.
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-2"]')!.click(),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-md"]')!.click(),
      );
      await flushMarkdownRender();
      const mdScrollBefore = container.querySelector<HTMLDivElement>(
        '[data-compare-scroll-key="seat-md"]',
      )!;
      act(() => {
        mdScrollBefore.scrollTop = 75;
        mdScrollBefore.dispatchEvent(new Event("scroll"));
      });
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-1"]')!.click(),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-verdict-seat-key="seat-2"]')!.click(),
      );
      expect(container.querySelector('[data-compare-column-key="seat-md"]')).toBeNull();
      expect(container.querySelector('[data-compare-column-key="seat-struct"]')).toBeNull();

      // Explicit blocker jump opens seat-md and scrolls to ## Blockers (560), overriding stale offset 75.
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-md"]')!
          .click(),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-md"]')?.scrollTop,
      ).toBe(560);

      // Now jump to seat-struct while its detailed structured findings are still hydrating.
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-struct"]')!
          .click(),
      );
      expect(getTurnItem).toHaveBeenCalledWith(THREAD_ID, "item-struct");
      // While structured findings are pending, it does not jump prematurely to the prose heading.
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-struct"]')
          ?.scrollTop,
      ).toBe(0);

      await act(async () => {
        structDeferred.resolve({
          item: structItem,
          structuredResult: {
            status: "accepted",
            sourceRunId: "run-struct",
            value: {
              ...structItem.structuredVerdict,
              findings: [
                { priority: "major", issue: "Minor style drift" },
                {
                  priority: "blocker",
                  issue: "Token check skipped",
                  file: "auth.ts",
                  line: 18,
                  fix: "Verify signature before decode.",
                },
              ],
            },
          },
        });
        await Promise.resolve();
      });
      await flushMarkdownRender();

      // Once structured findings commit, the queued jump targets the structured blocker finding (85), not prose (560).
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-struct"]')
          ?.scrollTop,
      ).toBe(85);
      // Initial hydration completing must not emit a spurious report-changed notice.
      expect(container.querySelector('[data-council-change-notice="changed"]')).toBeNull();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("keeps default open columns stable when a late projected blocking verdict arrives while reading", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const getTurnItem = vi.fn().mockResolvedValue({ item: null });
    const initialSubagents = [
      makeSubagent("seat-1", "## Verdict\nAPPROVE\n\n## Details\nSeat 1 prose."),
      makeSubagent("seat-2", "## Verdict\nAPPROVE\n\n## Details\nSeat 2 prose."),
      makeSubagent("seat-3", "## Verdict\nAPPROVE\n\n## Details\nSeat 3 prose."),
      {
        ...makeSubagent("seat-4", null),
        status: "running" as const,
        completedAt: null,
      },
    ];
    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-1", "seat-2", "seat-3", "seat-4"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(initialSubagents),
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
    );
    await flushMarkdownRender();

    const openColumns = () =>
      Array.from(container.querySelectorAll("article[data-compare-column-key]")).map((el) =>
        el.getAttribute("data-compare-column-key"),
      );
    expect(openColumns()).toEqual(["seat-1", "seat-2"]);

    // Read without toggling any seats: a late projected blocking verdict arrives for seat-4 (no getTurnItem fetch).
    const lateBlocker = {
      ...makeSubagent("seat-4", "## Verdict\nBLOCK\n\n## Blockers\n- Late projected auth bypass"),
      updatedAt: new Date(T0_MS + 15_000).toISOString(),
      completedAt: new Date(T0_MS + 15_000).toISOString(),
    };
    const lateBlockerItem = {
      ...makeTurnItem(lateBlocker),
      id: "item-seat-4",
      status: "completed" as const,
      completedAt: lateBlocker.completedAt,
      updatedAt: lateBlocker.updatedAt,
      result: lateBlocker.result,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Late projected auth bypass",
        blockersCount: 1,
        majorsCount: 0,
        minorsCount: 0,
      },
    };
    await act(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...makeRoundProjection([...initialSubagents.slice(0, 3), lateBlocker]),
            turnItems: [lateBlockerItem],
          },
        },
      }));
    });

    // Default columns stay open instead of evicting seat-2, while overview surfaces seat-4.
    expect(openColumns()).toEqual(["seat-1", "seat-2"]);
    expect(getTurnItem).not.toHaveBeenCalled();
    expect(container.querySelector('[data-overview-stat="blocking"]')?.textContent).toContain("1");
    const jumpBtn = container.querySelector<HTMLButtonElement>(
      '[data-council-blocker-jump="seat-4"]',
    );
    expect(jumpBtn).not.toBeNull();

    // Explicit jump changes columns to open seat-4.
    await act(async () => jumpBtn!.click());
    expect(openColumns()).toEqual(["seat-2", "seat-4"]);
  });

  it("restores focused real headings on remount and drops queued jumps on scope change", async () => {
    Object.defineProperty(window, "innerWidth", {
      value: 1000,
      configurable: true,
      writable: true,
    });
    const deferredBlocker = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
    }>();
    const subagents = [
      makeSubagent(
        "seat-a",
        "## Verdict\nAPPROVE\n\n## Intro\nLong intro.\n\n## Recommendations\n- Keep invariant",
      ),
      makeSubagent("seat-b", "## Verdict\nAPPROVE\n## Summary\nClean."),
      {
        ...makeSubagent("seat-c", null),
        resultOmitted: true as const,
      },
    ];
    const blockerItem = {
      ...makeTurnItem(subagents[2]!),
      id: "item-seat-c",
      status: "completed" as const,
      completedAt: T0,
      result: null,
      resultOmitted: true as const,
      structuredVerdict: {
        verdict: "block" as const,
        summary: "Deferred blocker",
        blockersCount: 1,
      },
    };
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      if (itemId === "item-seat-c") return deferredBlocker.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: { ...makeRoundProjection(subagents), turnItems: [blockerItem] },
      },
    });

    const rectSpy = spyColumnRects({ headings: { Recommendations: 390, Blockers: 520 } });

    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();

      // Select an outline heading in seat-a without firing a manual scroll event.
      const seatACol = container.querySelector('article[data-compare-column-key="seat-a"]')!;
      act(() => findButtonByText(seatACol, "Outline (")!.click());
      const recBtn = Array.from(
        seatACol.querySelectorAll<HTMLButtonElement>("[data-compare-column-outline] button"),
      ).find((btn) => (btn.textContent ?? "").trim() === "Recommendations")!;
      act(() => recBtn.click());
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')?.scrollTop,
      ).toBe(390);

      // Unmount and remount -> restores the focused heading offset (390).
      act(() => root.render(<div />));
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="columns" />),
      );
      await flushMarkdownRender();
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-a"]')?.scrollTop,
      ).toBe(390);

      // Switch to 3-seat scope, queue a blocker jump for seat-c while its report is pending,
      // then switch scope before hydration resolves -> queued jump is dropped and never scrolls another scope.
      await act(async () => {
        useCockpitStore.setState({
          compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b", "seat-c"] },
        });
      });
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-c"]')!.click(),
      );
      await act(async () => {
        useCockpitStore.setState({
          compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-c"] },
        });
      });
      const { resultOmitted: _omitted, ...resolvedBlockerItem } = blockerItem;
      await act(async () => {
        deferredBlocker.resolve({
          item: {
            ...resolvedBlockerItem,
            result: "## Verdict\nBLOCK\n\n## Intro\nLong.\n\n## Blockers\n- Deferred finding",
          },
        });
        await Promise.resolve();
      });
      await flushMarkdownRender();
      // In the new scope ["seat-a", "seat-c"], seat-c was NOT explicitly jumped in this scope, so it remains at 0.
      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-c"]')?.scrollTop,
      ).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("jumps from bucket:minor-risks to the seat's actual ## Risks heading using sourceHeadingKey", async () => {
    const subagents = [
      makeSubagent(
        "seat-risk",
        "## Verdict\nWARNING\n\n## Intro\nContext.\n\n## Risks\nConnection pool can starve under burst traffic.",
      ),
      makeSubagent("seat-ok", "## Verdict\nAPPROVE\n\n## Summary\nLooks good."),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-risk", "seat-ok"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({ headings: { Risks: 420 } });
    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await flushMarkdownRender();

      // Click the Minor & Risks cell for seat-risk, then jump to Raw report.
      const riskCell = container.querySelector<HTMLButtonElement>(
        '[data-matrix-cell="bucket:minor-risks::seat-risk"]',
      )!;
      expect(riskCell).not.toBeNull();
      await act(async () => riskCell.click());

      const rawReportBtn = container.querySelector<HTMLButtonElement>(
        '[data-raw-report-seat="seat-risk"]',
      )!;
      expect(rawReportBtn).not.toBeNull();
      await act(async () => rawReportBtn.click());
      await flushMarkdownRender();

      expect(
        container.querySelector<HTMLDivElement>('[data-compare-scroll-key="seat-risk"]')?.scrollTop,
      ).toBe(420);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("counts unresolved comparison keys in coverage (2/3 REPORTED) and disallows FULL CONSENSUS", async () => {
    const subagents = [
      makeSubagent("seat-a", "## Verdict\nAPPROVE\n## Auth\nLooks good."),
      makeSubagent("seat-b", "## Verdict\nAPPROVE\n## Auth\nVerified."),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b", "seat-missing"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="observatory" />),
    );
    await flushMarkdownRender();

    expect(container.querySelector('[data-council-hero-ratio="true"]')?.textContent).toContain(
      "2/3 REPORTED",
    );
    expect(container.querySelector("[data-council-consensus-badge]")?.textContent).not.toBe(
      "FULL CONSENSUS",
    );
    expect(container.querySelector("[data-council-consensus-badge]")?.textContent).toBe("MAJORITY");
  });

  it("hydrates previous-round structured-only reports when opening R2 cold without starving R2 and recomputes roundDelta", async () => {
    const r1Sub = {
      ...makeSubagent("r1-a", null),
      runId: "run-1",
      title: "R1 Reviewer",
      startedAt: "2026-11-27T09:00:00.000Z",
      updatedAt: "2026-11-27T09:01:00.000Z",
      completedAt: "2026-11-27T09:01:00.000Z",
      resultOmitted: true as const,
    };
    const r1SubOk = {
      ...makeSubagent("r1-b", "## Verdict\nAPPROVE\n## Auth token\nLooks good."),
      runId: "run-1",
      title: "R1 Approver",
      startedAt: "2026-11-27T09:00:01.000Z",
      updatedAt: "2026-11-27T09:01:01.000Z",
      completedAt: "2026-11-27T09:01:01.000Z",
    };
    const r2Sub = {
      ...makeSubagent("r2-a", null),
      runId: "run-2",
      title: "R2 Reviewer",
      startedAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:01:00.000Z",
      completedAt: "2026-11-27T10:01:00.000Z",
      resultOmitted: true as const,
    };
    const r2SubOk = {
      ...makeSubagent("r2-b", "## Verdict\nAPPROVE\n## Auth token\nLooks good."),
      runId: "run-2",
      title: "R2 Approver",
      startedAt: "2026-11-27T10:00:01.000Z",
      updatedAt: "2026-11-27T10:01:01.000Z",
      completedAt: "2026-11-27T10:01:01.000Z",
    };

    const r1Item: WireOrchestrationV2SubagentTurnItem = {
      ...makeTurnItem(r1Sub),
      id: "item-r1-a",
      status: "completed",
      completedAt: r1Sub.completedAt,
      result: null,
      resultOmitted: true,
    };
    const r2Item: WireOrchestrationV2SubagentTurnItem = {
      ...makeTurnItem(r2Sub),
      id: "item-r2-a",
      status: "completed",
      completedAt: r2Sub.completedAt,
      result: null,
      resultOmitted: true,
    };

    const r1Deferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
      readonly structuredResult: {
        readonly status: "accepted";
        readonly sourceRunId: string;
        readonly value: unknown;
      };
    }>();
    const r2Deferred = Promise.withResolvers<{
      readonly item: WireOrchestrationV2SubagentTurnItem;
    }>();

    const calledIds: string[] = [];
    const getTurnItem = vi.fn().mockImplementation((_threadId: string, itemId: string) => {
      calledIds.push(itemId);
      if (itemId === "item-r2-a") return r2Deferred.promise;
      if (itemId === "item-r1-a") return r1Deferred.promise;
      return Promise.resolve({ item: null });
    });

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["r2-a", "r2-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: {
          ...makeRoundProjection([r1Sub, r1SubOk, r2Sub, r2SubOk]),
          turnItems: [r1Item, r2Item],
        },
      },
    });

    await act(async () =>
      root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="observatory" />),
    );
    await flushMarkdownRender();

    // Current-round seat item-r2-a is queued BEFORE previous-round seat item-r1-a.
    expect(calledIds[0]).toBe("item-r2-a");
    expect(calledIds).toContain("item-r1-a");

    // Resolve R2 first -> while R1 is still loading, nothing can be called NEW yet.
    const { resultOmitted: _r2Omitted, ...r2Base } = r2Item;
    await act(async () => {
      r2Deferred.resolve({
        item: {
          ...r2Base,
          result: "## Verdict\nBLOCK\n## Blockers\n### Auth token\nRefresh token leaked in logs.",
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("0 NEW");

    // Resolve R1 structured-only finding -> roundDelta recomputes and reclassifies as 1 PERSISTENT, 0 NEW!
    const { resultOmitted: _r1Omitted, ...r1Base } = r1Item;
    await act(async () => {
      r1Deferred.resolve({
        item: { ...r1Base, result: null },
        structuredResult: {
          status: "accepted",
          sourceRunId: "run-1",
          value: {
            verdict: "block",
            summary: "Token leak in R1",
            findings: [
              {
                priority: "blocker",
                topic: "Auth token",
                issue: "Refresh token leaked in logs.",
              },
            ],
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-delta-kind="persistent"]')?.textContent).toBe(
      "1 PERSISTENT",
    );
    expect(container.querySelector('[data-delta-kind="new"]')?.textContent).toBe("0 NEW");
  });

  it("syncs both seatKey and topicKey when jumping via Columns outline or blocker controls before switching back to Matrix", async () => {
    const subagents = [
      makeSubagent(
        "seat-a",
        [
          "## Verdict",
          "BLOCK",
          "## Blockers",
          "### Auth token",
          "Token leaked in logs.",
          "## Error paths",
          "Looks good.",
        ].join("\n"),
      ),
      makeSubagent(
        "seat-b",
        [
          "## Verdict",
          "BLOCK",
          "## Auth token",
          "Looks good.",
          "## Blockers",
          "### Error paths",
          "Retries swallow root cause.",
        ].join("\n"),
      ),
    ];

    useCockpitStore.setState({
      activeThreadId: THREAD_ID,
      compareOpen: true,
      compareSeatKeysByThreadId: { [THREAD_ID]: ["seat-a", "seat-b"] },
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: THREAD_ID,
        projection: makeRoundProjection(subagents),
      },
    });

    const rectSpy = spyColumnRects({
      headings: { "Error paths": 310, Blockers: 450, "Auth token": 120 },
    });
    try {
      await act(async () =>
        root.render(<CouncilCompare threadId={THREAD_ID} defaultViewMode="matrix" />),
      );
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      await flushMarkdownRender();

      // Initially focused on Auth token + seat-a.
      expect(
        container
          .querySelector('[data-matrix-row="auth token"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="auth token::seat-a"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");

      // Switch to Raw Columns, open seat-b's outline, and click "Error paths".
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();

      const seatBCol = container.querySelector('article[data-compare-column-key="seat-b"]')!;
      act(() => findButtonByText(seatBCol, "Outline (")!.click());
      const errorPathsBtn = Array.from(
        seatBCol.querySelectorAll<HTMLButtonElement>("[data-compare-column-outline] button"),
      ).find((btn) => (btn.textContent ?? "").trim() === "Error paths")!;
      act(() => errorPathsBtn.click());

      // Switch back to Matrix -> BOTH seatKey (seat-b) and topicKey (error paths) are synced!
      await act(async () => findButtonByText(container, "Matrix")!.click());
      expect(
        container
          .querySelector('[data-matrix-row="error paths"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="error paths::seat-b"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");

      // Switch to Raw Columns and click seat-a's blocker jump chip -> switching back restores seat-a + Auth token.
      await act(async () => findButtonByText(container, "Raw Columns")!.click());
      await flushMarkdownRender();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-council-blocker-jump="seat-a"]')!.click(),
      );
      await act(async () => findButtonByText(container, "Matrix")!.click());
      expect(
        container
          .querySelector('[data-matrix-row="auth token"]')
          ?.getAttribute("data-selected-row"),
      ).toBe("true");
      expect(
        container
          .querySelector('[data-matrix-cell="auth token::seat-a"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
    } finally {
      rectSpy.mockRestore();
    }
  });
});
