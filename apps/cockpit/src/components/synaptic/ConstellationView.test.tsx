import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ProjectedTurnItem,
  WireOrchestrationV2ThreadShell,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { selectConstellationSystems } from "../../state/constellationSelectors.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { runSessionTeardown } from "../../state/store/sessionTeardown.ts";
import { checkpoint } from "../../state/threadReading.ts";
import { createInitialActiveThreadState } from "../../state/threadSync.ts";
import {
  T0,
  T0_MS,
  makeClaudeProvider,
  makeNavThread,
  makeProject,
  makeProjection,
  makeProvider,
  makeSubagentSummary,
  makeTelemetryEntry,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { buildConstellationScene } from "./constellation/constellationScene.ts";
import { ConstellationView, type ConstellationViewProps } from "./ConstellationView.tsx";

const LATER = "2026-11-28T08:00:00.000Z";
const VIEW_STORAGE_KEY = "hobotnica.cockpit.v1.constellationView";

const CONSTELLATION_CSS_FILES = [
  NodePath.join(import.meta.dirname, "../../styles/synaptic-constellation.css"),
  NodePath.join(import.meta.dirname, "../../styles/synaptic-constellation-field.css"),
];

function editing(path: string) {
  return [{ path, op: "edit" as const, at: T0_MS, source: "push" as const }];
}

let seedSessionEpoch = 0;

function seedFleet(options?: {
  readonly extraThreads?: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly seats?: ReadonlyArray<WireSubagentTelemetryEntry>;
  readonly settled?: boolean;
  readonly hasOlderCursor?: boolean;
}) {
  seedSessionEpoch += 1;
  localStorage.removeItem(VIEW_STORAGE_KEY);
  const alphaRun = makeNavThread("alpha-run", "proj-a", {
    title: "Refactor auth middleware",
    status: "running",
    activeRunId: "run-a",
    branch: "feat/auth-v2",
    worktreePath: "/wt/alpha-run",
    updatedAt: LATER,
  });
  const alphaSecond = makeNavThread("alpha-wal", "proj-a", {
    title: "Fix SQLite WAL lock",
    status: "running",
    activeRunId: "run-a2",
    createdAt: "2026-11-28T01:00:00.000Z",
    updatedAt: LATER,
  });
  const betaAsk = makeNavThread("beta-ask", "proj-b", {
    title: "Beta approval",
    pendingOperatorActionCount: 1,
    pendingOperatorActions: [
      { kind: "approval", id: "req-1", summary: "Approve deploy", createdAt: T0 },
    ],
  });
  const betaSettled = makeNavThread("beta-done", "proj-b", {
    title: "Beta shipped",
    settledAt: LATER,
  });

  const threads = [
    ...(options?.settled === true ? [betaSettled] : [alphaRun, alphaSecond, betaAsk, betaSettled]),
    ...(options?.extraThreads ?? []),
  ];

  const defaultSeats: ReadonlyArray<WireSubagentTelemetryEntry> = [
    makeTelemetryEntry({
      key: "seat-claude",
      subagentId: "seat-claude",
      owningThreadId: "alpha-run",
      childThreadId: null,
      title: "auth-impl",
      role: "implementer",
      phase: "tool_running",
      providerDriver: "claudeAgent",
      providerInstanceId: "claudeAgent",
      cwd: "/wt/alpha-run",
      workingSet: editing("src/auth.ts"),
      tokenUsage: { totalTokens: 1_200 },
    }),
    makeTelemetryEntry({
      key: "seat-codex",
      subagentId: "seat-codex",
      owningThreadId: "alpha-run",
      childThreadId: null,
      title: "test-suite",
      role: "tester",
      phase: "thinking",
      providerDriver: "codex",
      providerInstanceId: "codex",
      cwd: "/wt/alpha-run",
      workingSet: editing("src/auth.ts"),
      tokenUsage: { totalTokens: 800 },
    }),
  ];

  const seats = options?.seats ?? defaultSeats;

  useCockpitStore.setState({
    session: { authenticated: true, mode: "local", environmentId: `env-${seedSessionEpoch}` },
    activeLens: "constellation",
    activeThreadId: "alpha-run",
    selectedProjectFilterId: null,
    providers: [makeClaudeProvider(), makeProvider()],
    shell: {
      ...createInitialShellState(),
      synchronized: true,
      projectsById: {
        "proj-a": makeProject({ id: "proj-a", title: "fire-sharker" }),
        "proj-b": makeProject({ id: "proj-b", title: "hobotnica" }),
      },
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      olderSettledCursor: options?.hasOlderCursor ? { settledAt: T0 } : null,
    },
    activeThread: createInitialActiveThreadState(),
    subagentTelemetryByKey: Object.fromEntries(seats.map((seat) => [seat.key, seat])),
    threadSubagentsByThreadId: {
      "alpha-run": {
        entries: [
          makeSubagentSummary({
            key: "alpha-run:done-1",
            subagentId: "done-1",
            threadId: "alpha-run",
            waveId: "run-a:wave-0",
            title: "Completed reviewer",
            status: "completed",
            phase: "completed",
          }),
        ],
        nextCursor: null,
        loading: false,
        loaded: true,
      },
    },
  });
}

describe("ConstellationView", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), { windowWidth: 1440 });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderView(
    onStartDraft = vi.fn(),
    props: Omit<ConstellationViewProps, "onStartDraft"> = {},
  ) {
    act(() => {
      root.render(<ConstellationView onStartDraft={onStartDraft} {...props} />);
    });
    return onStartDraft;
  }

  it("renders a full-screen star-chart with no project bar, no permanent sidebar, and no provider quotas", () => {
    seedFleet();
    renderView();

    // Zero project filter bar, zero permanent right HUD rail, zero provider quota dials.
    expect(container.querySelector('[data-slot="constellation-project-filter"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-hud"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-provider-ring"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();

    // Full-bleed star-chart renders orchestrators as star nodes + orbiting satellites + same-repo link.
    expect(container.querySelector('[data-slot="constellation-field"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="thread:alpha-run"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="thread:alpha-wal"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="thread:beta-ask"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="seat:alpha-run/seat-claude"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="path:alpha-run:src/auth.ts"]')).not.toBeNull();
  });

  it("opens the floating inspector on selection and dismisses via close button or Escape ref", () => {
    seedFleet();
    const dismissRef = createRef<(() => boolean) | null>();
    renderView(vi.fn(), { dismissInspectorRef: dismissRef });

    // Nothing selected initially → Escape hook returns false.
    expect(dismissRef.current?.()).toBe(false);

    // Click an orchestrator star → floating inspector opens.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:alpha-run"]')!.click();
    });
    const inspector = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector"]',
    )!;
    expect(inspector).not.toBeNull();
    expect(inspector.dataset.selection).toBe("thread:alpha-run");
    expect(inspector.textContent).toContain("Refactor auth middleware");
    expect(inspector.textContent).toContain("fire-sharker");

    // Escape hook dismisses the floating card and returns true.
    let handled = false;
    act(() => {
      handled = dismissRef.current?.() ?? false;
    });
    expect(handled).toBe(true);
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();

    // Select an orbiting satellite and dismiss with the close button.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-star-id="seat:alpha-run/seat-claude"]')!
        .click();
    });
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("seat:alpha-run/seat-claude");

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-inspector-close"]')!
        .click();
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
  });

  it("switches Live / All / Settled scopes and loads older settled threads", () => {
    seedFleet({ hasOlderCursor: true });
    const loadOlder = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ loadOlderSettledThreads: loadOlder });
    renderView();

    const scopeBar = container.querySelector('[data-slot="constellation-scope"]')!;
    const settledBtn = Array.from(scopeBar.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Settled",
    )!;
    act(() => settledBtn.click());

    expect(container.querySelector('[data-star-id="thread:beta-done"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="thread:alpha-run"]')).toBeNull();

    const loadOlderBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Load older threads",
    )!;
    expect(loadOlderBtn).toBeDefined();
    act(() => loadOlderBtn.click());
    expect(loadOlder).toHaveBeenCalledWith(undefined);
  });

  it("orders command cards by tier and keeps launch origins, counts and selection connected to the map", async () => {
    seedFleet({
      extraThreads: [
        makeNavThread("head", "proj-b", { title: "Control", chiefOfStaffScope: "global" }),
        makeNavThread("project", "proj-a", {
          title: "Project lead",
          chiefOfStaffScope: "project",
          launchedByThreadId: "head",
        }),
        makeNavThread("launch", "proj-a", { title: "Docs", launchedByThreadId: "project" }),
      ],
    });
    renderView();
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:project"]')!.click(),
    );
    act(() => container.querySelector<HTMLButtonElement>('button[data-mode="cards"]')!.click());
    const cards = container.querySelectorAll<HTMLElement>(
      '[data-slot="constellation-system-card"]',
    );
    expect(cards[0]!.dataset.threadId).toBe("head");
    expect(cards[0]!.textContent).toContain("Global Chief of Staff");
    expect(cards[1]!.dataset.threadId).toBe("project");
    expect(cards[1]!.textContent).toContain("Launched by Control");
    expect(cards[1]!.textContent).toContain("Launched · 1");
    const launchCard = Array.from(cards).find((card) => card.dataset.threadId === "launch")!;
    launchCard.scrollIntoView = vi.fn();
    cards[1]!.scrollIntoView = vi.fn();
    const roster = container.querySelector('[data-slot="constellation-launches"]')!;
    act(() => roster.querySelector<HTMLButtonElement>('[data-thread-id="launch"] button')!.click());
    expect(launchCard.scrollIntoView).toHaveBeenCalledOnce();
    expect(
      container
        .querySelector('[data-slot="constellation-inspector"]')
        ?.getAttribute("data-selection"),
    ).toBe("thread:launch");
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(cards[0]!.textContent).toContain("Глобални шеф кабинета");
      expect(cards[1]!.textContent).toContain("Шеф кабинета пројекта");
      expect(
        container.querySelector('[data-slot="constellation-launcher"]')?.textContent,
      ).toContain("Покренуто из нити Project lead");
      act(() =>
        container.querySelector<HTMLButtonElement>('[data-slot="constellation-launcher"]')!.click(),
      );
      expect(cards[1]!.scrollIntoView).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("tracks a regular thread's watches across Cards, inspector navigation and delivery", async () => {
    const watcher = makeNavThread("watcher", "proj-b", { title: "Coordinator" });
    seedFleet({
      extraThreads: [
        {
          ...watcher,
          activeThreadWatches: [
            { watchId: "1", targetThreadId: "alpha-run", wakeGroup: "release" },
            { watchId: "2", targetThreadId: "alpha-run" },
          ],
        },
      ],
    });
    renderView();
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:watcher"]')!.click(),
    );
    act(() => container.querySelector<HTMLButtonElement>('button[data-mode="cards"]')!.click());
    const card = (id: string) =>
      container.querySelector<HTMLElement>(
        `[data-slot="constellation-system-card"][data-thread-id="${id}"]`,
      )!;
    expect(card("watcher").textContent).toContain("Watching · 2");
    const target = card("alpha-run");
    target.scrollIntoView = vi.fn();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-watch-target"]')!
        .click(),
    );
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    const origin = () => container.querySelector('[data-slot="constellation-watcher"]');
    expect(origin()?.textContent).toContain("Watched by Coordinator");
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(card("watcher").textContent).toContain("Прати · 2");
      expect(origin()?.textContent).toContain("Прати нит Coordinator");
      expect(origin()?.textContent).toContain("release");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
    act(() => {
      const { shell } = useCockpitStore.getState();
      useCockpitStore.setState({
        shell: { ...shell, threadsById: { ...shell.threadsById, watcher } },
      });
    });
    expect(origin()).toBeNull();
    expect(card("watcher").querySelector(".syn-const-command-head")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('button[data-mode="holo"]')!.click());
    expect(
      container.querySelector('[data-slot="constellation-legend"]')!.textContent,
    ).not.toContain("Active watch");
  });

  it("reveals offscreen launches and launchers without moving the map on Shift+click", () => {
    seedFleet({
      extraThreads: [
        makeNavThread("head", "proj-b", { chiefOfStaffScope: "global" }),
        makeNavThread("launch", "proj-a", { launchedByThreadId: "head" }),
      ],
    });
    const onOpenBeside = vi.fn();
    renderView(vi.fn(), { onOpenBeside });
    const star = (id: string) =>
      container.querySelector<HTMLButtonElement>(`[data-star-id="thread:${id}"]`)!;
    const field = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    const panAway = () =>
      act(() => {
        for (const type of ["pointerdown", "pointermove", "pointerup"]) {
          field.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              button: 0,
              pointerId: 1,
              clientX: type === "pointerdown" ? 10 : -5000,
              clientY: 10,
            }),
          );
        }
      });
    act(() => star("head").click());
    panAway();
    const child = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-launches"] [data-thread-id="launch"] button',
    )!;
    act(() => {
      child.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(onOpenBeside).toHaveBeenCalledWith("launch");
    expect(star("head").getAttribute("aria-pressed")).toBe("true");
    expect(parseFloat(star("launch").style.left)).toBeLessThan(0);
    act(() => child.click());
    expect(star("launch").getAttribute("aria-pressed")).toBe("true");
    expect(parseFloat(star("launch").style.left)).toBeGreaterThan(0);
    panAway();
    expect(parseFloat(star("head").style.left)).toBeLessThan(0);
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-slot="constellation-launcher"]')!.click(),
    );
    expect(star("head").getAttribute("aria-pressed")).toBe("true");
    expect(parseFloat(star("head").style.left)).toBeGreaterThan(0);
  });

  it("switches to orchestrator-first Cards view, persists choice, and migrates legacy flat/index storage", () => {
    for (const stored of ["flat", "index"]) {
      act(() => {
        seedFleet();
        localStorage.setItem(VIEW_STORAGE_KEY, stored);
        root.render(<ConstellationView key={stored} onStartDraft={vi.fn()} />);
      });
      expect(localStorage.getItem(VIEW_STORAGE_KEY)).toBe("holo");
      expect(container.querySelector('[data-slot="constellation-field"]')).not.toBeNull();
    }

    const cardsBtn = container.querySelector<HTMLButtonElement>('[data-mode="cards"]')!;
    act(() => cardsBtn.click());
    expect(localStorage.getItem(VIEW_STORAGE_KEY)).toBe("cards");
    expect(container.querySelectorAll('[data-slot="constellation-system-card"]')).toHaveLength(3);

    // Clicking a card core opens the same floating inspector card and reuses the sidebar card layout.
    const alphaCore = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-core"][data-thread-id="alpha-run"]',
    )!;
    expect(alphaCore.classList.contains("nav-thread")).toBe(true);
    expect(alphaCore.querySelector('[data-thread-project="true"]')?.textContent).toBe(
      "fire-sharker",
    );
    expect(alphaCore.querySelector('[data-thread-branch="true"]')?.textContent).toContain(
      "feat/auth-v2",
    );
    act(() => {
      alphaCore.click();
    });
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("thread:alpha-run");
  });

  it("retains shared edits only between live members of the located wave", () => {
    seedFleet({
      seats: ["a", "b", "c"].map((key) =>
        makeTelemetryEntry({
          key,
          subagentId: key,
          owningThreadId: "alpha-run",
          childThreadId: null,
          waveId: key === "c" ? "other" : "current",
          phase: "tool_running",
          workingSet: [...editing("shared.ts"), ...(key === "b" ? [] : editing("outside.ts"))],
        }),
      ),
    });
    renderView(vi.fn(), { locateWave: { threadId: "alpha-run", waveId: "current" } });
    expect(container.querySelector('[data-star-id="path:alpha-run:shared.ts"]')).not.toBeNull();
    expect(container.querySelector('[data-star-id="path:alpha-run:outside.ts"]')).toBeNull();
  });

  it("supports wave review handoff via locateWave and Leave review", () => {
    seedFleet();
    renderView(vi.fn(), { locateWave: { threadId: "alpha-run", waveId: "run-a:wave-0" } });

    const reviewBanner = container.querySelector('[data-slot="constellation-review"]')!;
    expect(reviewBanner).not.toBeNull();
    expect(reviewBanner.textContent).toContain("Wave 2 · 1 of 1 done");
    expect(container.querySelector('[data-star-id="seat:alpha-run/done-1"]')).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-leave-review"]')!
        .click();
    });
    expect(container.querySelector('[data-slot="constellation-review"]')).toBeNull();
  });

  it("surfaces unowned seats via the bottom-left pill without guessing an owner", () => {
    seedFleet({
      seats: [
        makeTelemetryEntry({
          key: "orphan-seat",
          subagentId: "orphan-seat",
          owningThreadId: "missing-thread",
          childThreadId: null,
          title: "Lost worker",
          phase: "tool_running",
        }),
      ],
    });
    renderView();

    const unownedPill = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-unowned-pill"]',
    )!;
    expect(unownedPill).not.toBeNull();
    act(() => unownedPill.click());
    const inspector = container.querySelector('[data-slot="constellation-inspector"]')!;
    expect(inspector.textContent).toContain("Ownership unresolved");
    expect(inspector.textContent).toContain("Lost worker");
  });

  it("shows empty state with Show all shortcut when live scope has no active orchestrators", () => {
    seedFleet({ settled: true, seats: [] });
    renderView();

    expect(container.querySelector('[data-slot="constellation-empty"]')).not.toBeNull();
    const showAll = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Show all threads",
    )!;
    act(() => showAll.click());
    expect(container.querySelector('[data-star-id="thread:beta-done"]')).not.toBeNull();
  });

  it("localizes controls and legend into Serbian Cyrillic cleanly", async () => {
    seedFleet();
    renderView();
    try {
      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      const legend = container.querySelector('[data-slot="constellation-legend"]')!;
      expect(legend.textContent).toContain("Оркестратор");
      expect(legend.textContent).toContain("Активан (у орбити)");
    } finally {
      await act(async () => {
        await setLanguage("en");
      });
    }
  });

  it("keeps dimmed links distinct in forced colors and avoids backdrop filters and looping animations", () => {
    for (const filePath of CONSTELLATION_CSS_FILES) {
      const css = NodeFS.readFileSync(filePath, "utf8");
      expect(css).not.toMatch(/backdrop-filter|@keyframes|animation[^;]*infinite/iu);
    }
    const forcedColors = NodeFS.readFileSync(CONSTELLATION_CSS_FILES[1]!, "utf8").split(
      "@media (forced-colors: active)",
    )[1];
    expect(forcedColors).toMatch(
      /\.syn-star-svg-command\[data-dimmed="true"\]\s*\{[^}]*stroke:\s*GrayText;[^}]*stroke-width:\s*1;/s,
    );
  });

  it("re-binds inspector port measurement across selection switches and ResizeObserver updates", () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly targets = new Set<Element>();
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
          observers.push(this);
        }
        observe(target: Element) {
          this.targets.add(target);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
        }
        disconnect() {
          this.targets.clear();
        }
      },
    );

    seedFleet();
    renderView();

    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-view"]')!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 1200,
      height: 720,
      right: 1300,
      bottom: 770,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    // Select star A, then switch to star B (keyed section remounts port span).
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:alpha-run"]')!.click();
    });
    const portA = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector-port"]',
    )!;
    const cardA = portA.parentElement!;

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:beta-ask"]')!.click();
    });
    const portB = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector-port"]',
    )!;
    const cardB = portB.parentElement!;
    expect(cardB).not.toBe(cardA);
    expect(portB.isConnected).toBe(true);
    expect(portA.isConnected).toBe(false);

    // Every active ResizeObserver watching inspector cards must observe cardB, never detached cardA.
    const observedCards = observers.flatMap((obs) => [...obs.targets]);
    expect(observedCards).toContain(cardB);
    expect(observedCards).not.toContain(cardA);

    const rectSpy = vi.spyOn(portB, "getBoundingClientRect").mockReturnValue({
      left: 940,
      top: 120,
      width: 6,
      height: 6,
      right: 946,
      bottom: 126,
      x: 940,
      y: 120,
      toJSON: () => ({}),
    });
    act(() => {
      for (const obs of observers) {
        if (obs.targets.has(cardB)) obs.callback([], obs as unknown as ResizeObserver);
      }
    });
    expect(rectSpy).toHaveBeenCalled();
  });

  it("shows unowned pill in Star map with zero live roots and excludes archived-project orphans and dead Show all", () => {
    seedFleet({
      settled: true,
      extraThreads: [
        makeNavThread("archived-proj-thread", "proj-archived", {
          title: "Archived project thread",
          settledAt: LATER,
        }),
      ],
      seats: [
        makeTelemetryEntry({
          key: "orphan-live",
          subagentId: "orphan-live",
          owningThreadId: "missing-live-owner",
          childThreadId: null,
          title: "Active orphan",
          phase: "tool_running",
        }),
        makeTelemetryEntry({
          key: "orphan-archived",
          subagentId: "orphan-archived",
          owningThreadId: "missing-archived-owner",
          childThreadId: "archived-orphan-child",
          title: "Archived orphan",
          phase: "tool_running",
        }),
      ],
    });
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        projectsById: {
          "proj-archived": makeProject({
            id: "proj-archived",
            title: "Archived repo",
            archivedAt: LATER,
          }),
        },
        threadsById: {
          "archived-proj-thread": state.shell.threadsById["archived-proj-thread"]!,
          "archived-orphan-child": makeNavThread("archived-orphan-child", "proj-archived", {
            title: "Archived child",
            status: "running",
          }),
        },
      },
    }));

    renderView();
    // Only the non-archived orphan drives the Star-map unowned pill even with 0 live roots.
    const pill = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-unowned-pill"]',
    )!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("Ownership unresolved · 1");
    // Archived-project threads do not trigger a dead "Show all threads" CTA.
    const showAll = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Show all threads",
    );
    expect(showAll).toBeUndefined();

    act(() => pill.click());
    const inspector = container.querySelector('[data-slot="constellation-inspector"]')!;
    expect(inspector.textContent).toContain("Active orphan");
    expect(inspector.textContent).not.toContain("Archived orphan");
  });

  it("restores focus to the star trigger after closing the inspector with × and hides the map +N hint in Cards mode", () => {
    seedFleet({
      seats: Array.from({ length: 8 }, (_, i) =>
        makeTelemetryEntry({
          key: `seat-${i}`,
          subagentId: `seat-${i}`,
          owningThreadId: "alpha-run",
          childThreadId: null,
          title: `Worker ${i}`,
          phase: "tool_running",
        }),
      ),
    });
    renderView();

    const star = container.querySelector<HTMLButtonElement>('[data-star-id="thread:alpha-run"]')!;
    act(() => star.click());
    const closeBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-inspector-close"]',
    )!;
    act(() => closeBtn.focus());
    expect(document.activeElement).toBe(closeBtn);

    act(() => closeBtn.click());
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
    expect(document.activeElement).toBe(star);

    // Switch to Cards mode and open +N seats selection -> no star-map "+N mark" hint copy.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-mode="cards"]')!.click();
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-slot="constellation-more-seats"]')!.click();
    });
    const inspector = container.querySelector('[data-slot="constellation-inspector"]')!;
    expect(inspector).not.toBeNull();
    expect(inspector.textContent).not.toContain("The map counts some seats in a +N mark");
  });

  it("supports canvas hit-test double-click open, empty-sky dismiss of unowned card, and auth-session memory reset", () => {
    let nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
    const mockCtx = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "butt",
      globalAlpha: 1,
      font: "",
      textBaseline: "alphabetic",
      save: vi.fn(),
      restore: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      setTransform: vi.fn(),
      setLineDash: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 40 })),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    };
    vi.stubGlobal("CanvasRenderingContext2D", function () {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);

    seedFleet({
      seats: [
        makeTelemetryEntry({
          key: "orphan-1",
          subagentId: "orphan-1",
          owningThreadId: "missing-root",
          childThreadId: null,
          title: "Orphan worker",
          phase: "tool_running",
        }),
      ],
    });
    const selectThreadSpy = vi.spyOn(useCockpitStore.getState(), "selectThread");
    renderView();

    const field = container.querySelector<HTMLElement>('[data-slot="constellation-field"]')!;
    vi.spyOn(field, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1200,
      height: 720,
      right: 1200,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Open unowned inspector and verify empty-sky canvas click dismisses it.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-unowned-pill"]')!
        .click();
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).not.toBeNull();
    act(() => {
      field.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 12,
          clientY: 12,
        }),
      );
      field.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 12,
          clientY: 12,
        }),
      );
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();

    // Locate star screen coordinates from its a11y button and double-click on canvas within 360ms.
    const starBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="thread:alpha-run"]',
    )!;
    const sx = Number.parseFloat(starBtn.style.left);
    const sy = Number.parseFloat(starBtn.style.top);
    act(() => {
      field.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 2,
          clientX: sx,
          clientY: sy,
        }),
      );
    });
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("thread:alpha-run");

    nowMs += 180;
    act(() => {
      field.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 3,
          clientX: sx,
          clientY: sy,
        }),
      );
    });
    expect(selectThreadSpy).toHaveBeenCalledWith("alpha-run");

    // Session teardown resets remembered selection & scope on remount.
    act(() => {
      runSessionTeardown();
      root.render(<ConstellationView key="after-auth-reset" onStartDraft={vi.fn()} />);
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
  });

  it("explains when a selected seat completes and lets the user reveal its owning orchestrator", () => {
    seedFleet();
    renderView();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-star-id="seat:alpha-run/seat-claude"]')!
        .click();
    });
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("seat:alpha-run/seat-claude");

    // Seat finishes and leaves live totals -> missing-selection card explains and offers Reveal owner.
    act(() => {
      useCockpitStore.setState((state) => ({
        subagentTelemetryByKey: {
          ...state.subagentTelemetryByKey,
          "seat-claude": {
            ...state.subagentTelemetryByKey["seat-claude"]!,
            phase: "completed",
            completedAtMs: T0_MS + 5_000,
          },
        },
      }));
    });
    const inspector = container.querySelector('[data-slot="constellation-inspector"]')!;
    expect(inspector.textContent).toContain("Seat completed");
    const revealOwner = Array.from(inspector.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Reveal owner",
    )!;
    expect(revealOwner).toBeDefined();

    act(() => revealOwner.click());
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("thread:alpha-run");
  });

  it("aligns Cards activity strips in tabular mono and displays unknown token marker instead of 0 when unreported", () => {
    seedFleet({
      seats: [
        makeTelemetryEntry({
          key: "seat-reported",
          subagentId: "seat-reported",
          owningThreadId: "alpha-run",
          childThreadId: null,
          title: "Reported tokens",
          phase: "tool_running",
          tokenUsage: { totalTokens: 1_200 },
        }),
        makeTelemetryEntry({
          key: "seat-missing",
          subagentId: "seat-missing",
          owningThreadId: "alpha-run",
          childThreadId: null,
          title: "Missing tokens",
          phase: "thinking",
          tokenUsage: null,
        }),
      ],
    });
    renderView();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-mode="cards"]')!.click();
    });

    const reportedCard = container.querySelector<HTMLButtonElement>(
      '[data-seat-key="seat-reported"]',
    )!;
    const missingCard = container.querySelector<HTMLButtonElement>(
      '[data-seat-key="seat-missing"]',
    )!;
    const reportedTok = reportedCard.querySelector<HTMLElement>(
      '[data-slot="constellation-sat-tokens"]',
    )!;
    const missingTok = missingCard.querySelector<HTMLElement>(
      '[data-slot="constellation-sat-tokens"]',
    )!;

    expect(reportedTok.dataset.telemetry).toBe("reported");
    expect(reportedTok.textContent).toBe("1.2k tok");
    expect(missingTok.dataset.telemetry).toBe("unknown");
    expect(missingTok.textContent).toBe("-- tok");
    expect(missingTok.textContent).not.toContain("0");
    expect(missingTok.textContent).not.toContain("—");
    expect(missingTok.getAttribute("title")).toBe("Tokens not reported");

    const constellationCss = NodeFS.readFileSync(CONSTELLATION_CSS_FILES[0]!, "utf8");
    const fieldCss = NodeFS.readFileSync(CONSTELLATION_CSS_FILES[1]!, "utf8");
    expect(constellationCss).toContain("font-variant-numeric: tabular-nums;");
    // Blueprint SVG ring stroke hierarchy: core (2.2) > inner active orbit (1.45) > outer orbit (0.9).
    expect(fieldCss).toMatch(/\.syn-star-svg-core\s*\{[^}]*stroke-width:\s*2\.2;/s);
    expect(fieldCss).toMatch(
      /\.syn-star-svg-orbit\[data-ring-tier="inner"\]\s*\{[^}]*stroke-width:\s*1\.45;/s,
    );
    expect(fieldCss).toMatch(
      /\.syn-star-svg-orbit\[data-ring-tier="outer"\]\s*\{[^}]*stroke-width:\s*0\.9;/s,
    );
  });

  it("unifies the 720px viewport breakpoint across Inspector port, tether routing, and bottom-sheet measurement", () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly targets = new Set<Element>();
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
          observers.push(this);
        }
        observe(target: Element) {
          this.targets.add(target);
        }
        unobserve(target: Element) {
          this.targets.delete(target);
        }
        disconnect() {
          this.targets.clear();
        }
      },
    );

    // 1. Narrow 680px stage inside a wide 1440px window stays left-docked everywhere (no top-edge mismatch).
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(680);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);
    seedFleet();
    renderView();
    const stage = container.querySelector<HTMLElement>('[data-slot="constellation-view"]')!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 680,
      height: 720,
      right: 680,
      bottom: 720,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-star-id="thread:alpha-run"]')!.click();
    });

    const card = container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')!;
    const portSpan = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector-port"]',
    )!;
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      left: 360,
      top: 56,
      width: 304,
      height: 288,
      right: 664,
      bottom: 344,
      x: 360,
      y: 56,
      toJSON: () => ({}),
    });
    vi.spyOn(portSpan, "getBoundingClientRect").mockReturnValue({
      left: 357,
      top: 79,
      width: 6,
      height: 6,
      right: 363,
      bottom: 85,
      x: 357,
      y: 79,
      toJSON: () => ({}),
    });
    act(() => {
      for (const obs of observers) {
        if (obs.targets.has(card)) obs.callback([], obs as unknown as ResizeObserver);
      }
    });

    expect(portSpan.dataset.portEdge).toBe("left");
    const desktopTether = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-tether"]',
    )!;
    expect(desktopTether).not.toBeNull();
    expect(desktopTether.dataset.anchorEdge).toBe("left");
    const desktopPortDot = desktopTether.querySelector(".syn-star-svg-tether-port")!;
    expect(desktopPortDot.getAttribute("cx")).toBe("360");
    expect(desktopPortDot.getAttribute("cy")).toBe("82");

    // 2. Resizing the viewport to <=720px switches Inspector port, card measurement, and tether together to top edge.
    vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
      left: 12,
      top: 420,
      width: 616,
      height: 288,
      right: 628,
      bottom: 708,
      x: 12,
      y: 420,
      toJSON: () => ({}),
    });
    Object.defineProperty(window, "innerWidth", { value: 640, configurable: true, writable: true });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });

    expect(portSpan.dataset.portEdge).toBe("top");
    const mobileTether = container.querySelector<SVGGElement>(
      '[data-slot="constellation-svg-tether"]',
    )!;
    expect(mobileTether).not.toBeNull();
    expect(mobileTether.dataset.anchorEdge).toBe("top");
    const mobilePortDot = mobileTether.querySelector(".syn-star-svg-tether-port")!;
    expect(mobilePortDot.getAttribute("cx")).toBe("320");
    expect(mobilePortDot.getAttribute("cy")).toBe("420");
  });

  it("opens all overflow collision paths from the core overflow badge and drills into each hidden path", () => {
    // 14 subagents on alpha-run: exceeds the 10-seat cap so overflow writers collide on multiple hidden paths.
    const seats: WireSubagentTelemetryEntry[] = Array.from({ length: 14 }, (_, i) =>
      makeTelemetryEntry({
        key: `w-${String(i).padStart(2, "0")}`,
        subagentId: `w-${String(i).padStart(2, "0")}`,
        owningThreadId: "alpha-run",
        childThreadId: null,
        title: `Worker ${i}`,
        phase: "tool_running",
        workingSet:
          i < 11
            ? editing("src/shared-visible.ts")
            : [
                ...editing("src/shared-visible.ts"),
                ...editing("src/hidden-alpha.ts"),
                ...editing("src/hidden-beta.ts"),
              ],
      }),
    );
    seedFleet({ seats });
    renderView(vi.fn(), { seatBudgetPerSystem: 10 });

    // Both the visible shared-edit chord AND the core overflow collision badge exist as distinct interactive buttons.
    expect(
      container.querySelector('[data-star-id="path:alpha-run:src/shared-visible.ts"]'),
    ).not.toBeNull();
    const overflowBadgeBtn = container.querySelector<HTMLButtonElement>(
      '[data-star-id="overflow-collisions:alpha-run"]',
    )!;
    expect(overflowBadgeBtn).not.toBeNull();

    act(() => overflowBadgeBtn.click());
    const inspector = container.querySelector<HTMLElement>(
      '[data-slot="constellation-inspector"]',
    )!;
    expect(inspector.dataset.selection).toBe("overflow-collisions:alpha-run");
    const overflowList = inspector.querySelector(
      '[data-slot="constellation-overflow-collisions"]',
    )!;
    expect(overflowList).not.toBeNull();
    const paths = Array.from(
      overflowList.querySelectorAll<HTMLButtonElement>("[data-overflow-collision-path]"),
    ).map((btn) => btn.dataset.overflowCollisionPath);
    expect(paths).toContain("src/shared-visible.ts");
    expect(paths).toContain("src/hidden-alpha.ts");
    expect(paths).toContain("src/hidden-beta.ts");

    // Clicking a hidden-only path drills into its PathDetailBody with its hidden editors.
    const hiddenBetaBtn = overflowList.querySelector<HTMLButtonElement>(
      '[data-overflow-collision-path="src/hidden-beta.ts"]',
    )!;
    act(() => hiddenBetaBtn.click());
    expect(
      container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')?.dataset
        .selection,
    ).toBe("path:alpha-run:src/hidden-beta.ts");
    expect(container.textContent).toContain("src/hidden-beta.ts");
    expect(container.textContent).toContain("Worker 11");
    expect(container.textContent).toContain("Worker 12");
  });

  it("omits away reply and update counters from constellation thread cards", () => {
    seedFleet();
    const baseRow = {
      position: 0,
      sourceThreadId: "alpha-run",
      sourceItemId: "item-base",
      visibility: "local" as const,
      item: {
        id: "item-base",
        type: "assistant_message" as const,
        ordinal: 1,
        status: "completed" as const,
        streaming: false,
        text: "Ready",
        createdAt: T0,
        updatedAt: T0,
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    const failedCmdRow = {
      position: 1,
      sourceThreadId: "alpha-run",
      sourceItemId: "item-fail",
      visibility: "local" as const,
      item: {
        id: "item-fail",
        type: "command_execution" as const,
        ordinal: 2,
        status: "failed" as const,
        command: "false",
        exitCode: 1,
        outputIndicatesFailure: true,
        createdAt: LATER,
        updatedAt: LATER,
      },
    } as unknown as WireOrchestrationV2ProjectedTurnItem;
    useCockpitStore.setState((state) => ({
      rootThreadsById: {
        ...state.rootThreadsById,
        "alpha-run": {
          ...createInitialActiveThreadState(),
          threadId: "alpha-run",
          synchronized: true,
          projection: makeProjection("alpha-run", {
            visibleTurnItems: [baseRow, failedCmdRow],
          }),
        },
      },
      readingByThreadId: {
        "alpha-run": { away: checkpoint([baseRow], T0_MS) },
      },
    }));

    renderView();

    const plate = container.querySelector<HTMLElement>(
      '[data-constellation-plate="true"][data-thread-id="alpha-run"]',
    )!;
    expect(plate.querySelector("[data-thread-changes]")).toBeNull();
    expect(plate.textContent).not.toMatch(/new repl|update|failure/i);
  });

  it("forgets the previous session's star placement when the session ends", () => {
    seedFleet();
    const systems = selectConstellationSystems(useCockpitStore.getState());
    const placement = () =>
      buildConstellationScene([...systems], { width: 1200, height: 720 }).repoLinks;
    const first = placement();
    expect(first.length).toBeGreaterThan(0);
    expect(placement()).toBe(first);

    act(runSessionTeardown);
    expect(placement()).not.toBe(first);
  });

  it("clears remembered scope, unowned selection, and cards scroll on session teardown", () => {
    const unownedSeat = makeTelemetryEntry({
      key: "seat-unowned",
      subagentId: "seat-unowned",
      owningThreadId: "missing-owner",
      childThreadId: null,
      title: "orphan-seat",
      role: "reviewer",
      phase: "thinking",
      providerDriver: "codex",
      providerInstanceId: "codex",
    });
    seedFleet({ seats: [unownedSeat] });
    renderView();

    const scopeButton = (label: string) =>
      Array.from(
        container.querySelector('[data-slot="constellation-scope"]')!.querySelectorAll("button"),
      ).find((btn) => btn.textContent?.trim() === label)!;

    // Switch scope to "All" and select the unowned seat.
    act(() => {
      scopeButton("All").click();
    });
    expect(scopeButton("All").getAttribute("aria-pressed")).toBe("true");
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-unowned-pill"]')!
        .click();
    });
    expect(container.querySelector('[data-slot="constellation-inspector"]')).not.toBeNull();

    // Remount within the same session preserves both scope and unowned inspector selection.
    act(() => {
      root.render(<ConstellationView key="same-session" onStartDraft={vi.fn()} />);
    });
    expect(scopeButton("All").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-slot="constellation-inspector"]')).not.toBeNull();

    // Session teardown clears remembered scope and unowned selection on next mount.
    act(() => {
      runSessionTeardown();
      root.render(<ConstellationView key="next-session" onStartDraft={vi.fn()} />);
    });
    expect(scopeButton("Live").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[data-slot="constellation-inspector"]')).toBeNull();
  });
});
