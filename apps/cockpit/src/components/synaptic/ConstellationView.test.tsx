// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
  WireSubagentTelemetryEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  T0,
  T0_MS,
  findButtonByText,
  flushMicrotasks,
  makeClaudeProvider,
  makeNavThread,
  makeProject,
  makeProjection,
  makeSubagentRecord,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
  refsResult,
  setNativeValue,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { ConstellationView, type ConstellationViewProps } from "./ConstellationView.tsx";

const LATER = "2026-11-28T08:00:00.000Z";

const CONSTELLATION_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-constellation.css"),
  "utf8",
);
const ORBIT_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-orbit.css"),
  "utf8",
);

const ALPHA = makeProject({
  id: "proj-a",
  title: "Alpha",
  workspaceRoot: "/repo/alpha",
  projectIcon: { kind: "emoji", emoji: "A" },
  defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
});
const BETA = makeProject({
  id: "proj-b",
  title: "Beta",
  workspaceRoot: "/repo/beta",
  projectIcon: { kind: "emoji", emoji: "B" },
  defaultModelSelection: null,
});

const alphaRun = makeNavThread("alpha-run", "proj-a", {
  title: "Ship the alpha mission",
  status: "running",
  activityRunStatus: "running",
  activeRunId: "run-a",
  providerInstanceId: "claudeAgent",
  branch: "feat/alpha",
  worktreePath: "/wt/alpha-run",
  pullRequests: [
    {
      number: 42,
      host: "github.com",
      repository: "acme/alpha",
      url: "https://github.com/acme/alpha/pull/42",
      snapshot: null,
      stack: null,
      source: "created",
      linkedAt: T0,
    },
  ],
});
const alphaSide = makeNavThread("alpha-side", "proj-a", { title: "Alpha follow-up" });
const betaAsk = makeNavThread("beta-ask", "proj-b", {
  title: "Beta needs approval",
  pendingOperatorActionCount: 1,
  pendingOperatorActions: [
    { kind: "approval", id: "req-1", summary: "Approve deploy", createdAt: T0 },
  ],
});
const betaDone = makeNavThread("beta-done", "proj-b", {
  title: "Beta shipped",
  settledAt: LATER,
});

function editing(path: string) {
  return [{ path, op: "edit" as const, at: T0_MS, source: "push" as const }];
}

const seatClaude = makeTelemetryEntry({
  key: "seat-claude",
  subagentId: "seat-claude",
  owningThreadId: "alpha-run",
  role: "implementer",
  title: "Implementer",
  providerDriver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  cwd: "/wt/alpha-run",
  workingSet: editing("src/app.ts"),
  tokenUsage: { totalTokens: 1_200 },
});
const seatCodex = makeTelemetryEntry({
  key: "seat-codex",
  subagentId: "seat-codex",
  owningThreadId: "alpha-run",
  role: "refactorer",
  title: "Refactorer",
  cwd: "/wt/seat-codex",
  workingSet: editing("src/app.ts"),
  tokenUsage: { totalTokens: 800 },
});

const CLAUDE = makeClaudeProvider({
  usageLimits: {
    checkedAt: T0,
    windows: [{ kind: "session", id: "5h", label: "5 hour", usedPercent: 92 }],
  },
});
const CODEX = makeProvider();

interface SeedOptions {
  readonly threads?: ReadonlyArray<WireOrchestrationV2ThreadShell>;
  readonly telemetry?: ReadonlyArray<WireSubagentTelemetryEntry>;
  readonly providers?: ReadonlyArray<WireProviderStatus>;
  readonly rosters?: ReadonlyArray<WireTeamRoster>;
  readonly projects?: boolean;
}

function seed({
  threads = [alphaRun, alphaSide, betaAsk, betaDone],
  telemetry = [seatClaude, seatCodex],
  providers = [CLAUDE, CODEX],
  rosters = [],
  projects = true,
}: SeedOptions = {}) {
  useCockpitStore.setState({
    shell: {
      ...createInitialShellState(),
      projectsById: projects ? { "proj-a": ALPHA, "proj-b": BETA } : {},
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    },
    subagentTelemetryByKey: Object.fromEntries(telemetry.map((entry) => [entry.key, entry])),
    providers,
    settings: {
      defaultRuntimeMode: "auto",
      teamRosters: rosters,
    } as unknown as WireServerSettings,
  });
}

function spyStore() {
  const spies = {
    selectThread: vi.fn(),
    setFleetRailOpen: vi.fn(),
    inspectSubagent: vi.fn(),
    setActiveLens: vi.fn(),
    jumpToAttention: vi.fn(),
    togglePinForCompare: vi.fn(),
    openAddProjectModal: vi.fn(),
    launchThread: vi.fn(async () => ({}) as never),
    listVcsRefs: vi.fn(async () =>
      refsResult({
        refs: [
          { name: "main", isDefault: true, current: true, worktreePath: null },
          {
            name: "origin/main",
            isDefault: true,
            current: false,
            worktreePath: null,
            isRemote: true,
          },
        ],
      }),
    ),
  };
  useCockpitStore.setState(spies);
  return spies;
}

/** Stroke colours of the lit segments on one dial track. */
function litTrackStrokes(dial: Element, track: "primary" | "secondary"): ReadonlyArray<string> {
  return Array.from(dial.querySelectorAll(`[data-track="${track}"] path`))
    .filter((segment) => segment.getAttribute("stroke-opacity") === "1")
    .map((segment) => segment.getAttribute("stroke") ?? "");
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("ConstellationView", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  // Selection, scope and the visit baseline last one auth session; start each case in a new one.
  beforeEach(() => {
    useCockpitStore.setState({ authStatus: "authenticated" });
    useCockpitStore.setState({ authStatus: "unknown" });
  });

  function render(
    onStartDraft = vi.fn(),
    props: Omit<ConstellationViewProps, "onStartDraft"> = {},
  ) {
    act(() => root.render(<ConstellationView onStartDraft={onStartDraft} {...props} />));
    return onStartDraft;
  }

  function chooseMode(label: "HOLO" | "CARDS") {
    const mode = container.querySelector<HTMLElement>('[data-slot="constellation-mode"]')!;
    act(() => findButtonByText(mode, label)!.click());
  }

  function renderCards(onStartDraft = vi.fn()) {
    render(onStartDraft);
    chooseMode("CARDS");
    return onStartDraft;
  }

  const mark = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-orbit-id="${id}"]`)!;
  const inspector = () =>
    container.querySelector<HTMLElement>('[data-slot="constellation-inspector"]')!;
  const exactButton = (scope: ParentNode, text: string) =>
    Array.from(scope.querySelectorAll("button")).find(
      (button) => (button.textContent ?? "").trim() === text,
    );

  const clusterFor = (projectId: string) =>
    container.querySelector<HTMLElement>(
      `[data-slot="constellation-cluster"][data-project-id="${projectId}"]`,
    )!;

  it("renders one cluster per project with its featured mission, worktree, and PR", () => {
    seed();
    renderCards();

    const clusters = container.querySelectorAll('[data-slot="constellation-cluster"]');
    expect(clusters).toHaveLength(2);
    const alpha = clusterFor("proj-a");
    const core = alpha.querySelector('[data-slot="constellation-core"]')!;
    expect(core.textContent).toContain("Alpha");
    expect(core.textContent).toContain("Ship the alpha mission");
    expect(core.textContent).toContain("2 missions");
    expect(core.textContent).toContain("feat/alpha");
    expect(alpha.querySelector('[data-slot="constellation-pr"]')?.textContent).toContain("#42");
    // The settled Beta mission stays hidden in the Active scope.
    expect(container.textContent).not.toContain("Beta shipped");
  });

  it("draws one provider-colored tentacle per active seat", () => {
    seed();
    renderCards();

    const alpha = clusterFor("proj-a");
    const svg = alpha.querySelector('svg[data-slot="constellation-tentacles"]');
    expect(svg).not.toBeNull();
    const tentacles = [...alpha.querySelectorAll<SVGPathElement>("path[data-tentacle-seat]")];
    expect(
      tentacles.map((path) => [path.dataset.tentacleSeat, path.dataset.providerColor]),
    ).toEqual([
      ["seat-claude", "var(--provider-claude)"],
      ["seat-codex", "var(--provider-codex)"],
    ]);
    expect(tentacles.every((path) => path.getAttribute("d")?.startsWith("M 0 "))).toBe(true);
    expect(clusterFor("proj-b").querySelector("path[data-tentacle-seat]")).toBeNull();
  });

  it("caps satellites, keeps the overflow slot in the geometry and expands the cluster inline", () => {
    const seats = Array.from({ length: 7 }, (_, index) =>
      makeTelemetryEntry({
        key: `seat-${index}`,
        subagentId: `seat-${index}`,
        owningThreadId: "alpha-run",
        startedAtMs: T0_MS + index,
      }),
    );
    seed({ telemetry: seats });
    const spies = spyStore();
    renderCards();

    const alpha = clusterFor("proj-a");
    expect(alpha.querySelectorAll("path[data-tentacle-seat]")).toHaveLength(6);
    // Seven 64px slots with 10px gaps: six seats plus the overflow slot.
    expect(
      alpha.querySelector('svg[data-slot="constellation-tentacles"]')?.getAttribute("height"),
    ).toBe(String(7 * 74 - 10));
    const more = alpha.querySelector<HTMLButtonElement>('[data-slot="constellation-more-seats"]')!;
    expect(more.textContent).toBe("+1 more seats");
    expect(more.getAttribute("aria-expanded")).toBe("false");

    act(() => more.click());
    expect(spies.inspectSubagent).not.toHaveBeenCalled();
    expect(alpha.querySelectorAll("path[data-tentacle-seat]")).toHaveLength(7);
    expect(alpha.querySelector('[data-seat-key="seat-6"]')).not.toBeNull();
    expect(more.textContent).toBe("Show fewer seats");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(
      alpha.querySelector('svg[data-slot="constellation-tentacles"]')?.getAttribute("height"),
    ).toBe(String(8 * 74 - 10));

    act(() => more.click());
    expect(alpha.querySelectorAll("path[data-tentacle-seat]")).toHaveLength(6);
  });

  it("encodes tokens, phases and collisions on the tentacle fibers", () => {
    seed({
      telemetry: [
        { ...seatClaude, phase: "tool_running", toolCallCount: 3 },
        { ...seatCodex, phase: "awaiting_approval" },
      ],
    });
    renderCards();

    const alpha = clusterFor("proj-a");
    const fiber = (key: string) =>
      alpha.querySelector<SVGPathElement>(`path[data-tentacle-seat="${key}"]`)!;
    // 1,200 tokens is the cluster max (3.2px); 800 tokens scales linearly toward 1.3px.
    expect(fiber("seat-claude").dataset.strokeWidth).toBe("3.2");
    expect(fiber("seat-codex").dataset.strokeWidth).toBe("2.57");
    const claudeGroup = fiber("seat-claude").parentElement!;
    expect(claudeGroup.dataset.phase).toBe("tool");
    expect(claudeGroup.style.getPropertyValue("--syn-fiber-w")).toBe("3.2px");
    expect(claudeGroup.querySelectorAll("[data-fiber-packets] polygon")).toHaveLength(3);
    const codexGroup = fiber("seat-codex").parentElement!;
    expect(codexGroup.dataset.phase).toBe("gate");
    expect(codexGroup.querySelector("[data-fiber-gate]")).not.toBeNull();

    const chord = alpha.querySelector('[data-slot="collision-arc"]')!;
    expect(chord.querySelector(".syn-const-chord-outer")).not.toBeNull();
    expect(chord.querySelector(".syn-const-chord-inner")).not.toBeNull();
  });

  it("opens Synapse on the mission when a core card or satellite is clicked", () => {
    seed();
    const spies = spyStore();
    renderCards();

    act(() => {
      clusterFor("proj-a")
        .querySelector<HTMLButtonElement>('[data-slot="constellation-core"]')!
        .click();
    });
    expect(spies.selectThread).toHaveBeenLastCalledWith("alpha-run");

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-seat-key="seat-codex"]')!.click();
    });
    expect(spies.selectThread).toHaveBeenLastCalledWith("alpha-run");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("alpha-run", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith({
      key: "seat-codex",
      owningThreadId: "alpha-run",
      subagentId: "seat-codex",
      childThreadId: "seat-codex",
      origin: "app_owned",
    });
  });

  it("bridges colliding seats and routes the collision banner to the first colliding seat", () => {
    seed();
    const spies = spyStore();
    renderCards();

    const alpha = clusterFor("proj-a");
    expect(alpha.dataset.collision).toBe("true");
    expect(alpha.querySelectorAll('[data-slot="collision-arc"]')).toHaveLength(1);
    expect(
      [...alpha.querySelectorAll<HTMLElement>('[data-colliding="true"]')].map(
        (el) => el.dataset.seatKey,
      ),
    ).toEqual(["seat-claude", "seat-codex"]);
    const banner = alpha.querySelector<HTMLButtonElement>('[data-slot="constellation-collision"]')!;
    expect(banner.textContent).toContain("SHARED EDIT PATH · src/app.ts");
    expect(banner.textContent).toContain("Implementer ⇄ Refactorer");

    act(() => banner.click());
    expect(spies.selectThread).toHaveBeenCalledWith("alpha-run");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("alpha-run", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "seat-claude", owningThreadId: "alpha-run" }),
    );
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("synapse");
  });

  it("streams pending attention with working Review and Triage actions", () => {
    seed();
    const spies = spyStore();
    render();

    const stream = container.querySelector<HTMLElement>('[data-slot="constellation-attention"]')!;
    expect(stream.textContent).toContain("Approval");
    expect(stream.textContent).toContain("Approve deploy");
    expect(stream.textContent).toContain("Beta · Beta needs approval");

    act(() => findButtonByText(stream, "Review")!.click());
    expect(spies.jumpToAttention).toHaveBeenCalledWith(
      "beta-ask",
      expect.objectContaining({ requestId: "req-1" }),
    );

    act(() => findButtonByText(stream, "Open Triage Deck")!.click());
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("triage");
  });

  it("shows fleet pulse totals and provider quota rings that open the Neural Grid", () => {
    seed();
    const spies = spyStore();
    render();

    const hud = container.querySelector<HTMLElement>('[data-slot="constellation-hud"]')!;
    const metric = (label: string) =>
      [...hud.querySelectorAll("dt")].find((dt) => dt.textContent === label)?.nextElementSibling
        ?.textContent;
    expect(metric("Active seats")).toBe("2");
    expect(metric("Missions")).toBe("3");
    expect(metric("Worktrees")).toBe("2");
    expect(metric("Tokens")).toBe("2.0k");

    const rings = [
      ...hud.querySelectorAll<HTMLButtonElement>('[data-slot="constellation-provider-ring"]'),
    ];
    expect(rings.map((ring) => ring.getAttribute("aria-label"))).toEqual([
      "Claude quota 8% remaining · ready",
      "Codex quota unreported · ready",
    ]);
    expect(rings[0]!.dataset.health).toBe("strained");
    expect(rings[0]!.textContent).toContain("8% left");
    expect(rings[0]!.dataset.quotaTone).toBe("critical");
    const dial = rings[0]!.querySelector<SVGSVGElement>("svg.syn-const-dial")!;
    // Remaining fuel, like the topbar: 92% used reads as 8% left on two lit cells.
    expect(dial.getAttribute("aria-label")).toContain("5h left 8%");
    expect(dial.querySelector('[data-track="primary"]')?.getAttribute("data-lit")).toBe("2");
    expect(litTrackStrokes(dial, "primary")).toEqual(Array(2).fill("var(--status-failed)"));
    expect(dial.querySelector('[data-track="secondary"]')).toBeNull();
    expect(rings[1]!.querySelector("svg.syn-const-dial")?.getAttribute("aria-label")).toContain(
      "Quota left unknown",
    );
    expect(rings[1]!.dataset.quotaTone).toBe("default");

    act(() => rings[0]!.click());
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("grid");
  });

  it("tones a behind-pace provider ring amber with the same percent left as the topbar", () => {
    // 73% used with 2h10m of the 5h window left is behind pace: the topbar shows 27% left in amber.
    seed({
      providers: [
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [
              {
                kind: "session",
                id: "5h",
                label: "5 hour",
                usedPercent: 73,
                resetsAt: "2026-11-27T12:10:00.000Z",
              },
            ],
          },
        }),
      ],
    });
    render();

    const ring = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-provider-ring"]',
    )!;
    expect(ring.getAttribute("aria-label")).toBe("Claude quota 27% remaining · ready");
    expect(ring.textContent).toContain("27% left");
    expect(ring.dataset.quotaTone).toBe("warn");
    const dial = ring.querySelector<SVGSVGElement>("svg.syn-const-dial")!;
    expect(dial.getAttribute("aria-label")).toContain("5h left 27%");
    // Used-percent auto toning left 73% used cyan; the forwarded warning tone wins now.
    expect(litTrackStrokes(dial, "primary")).toEqual(Array(6).fill("var(--status-needs-you)"));
  });

  it("uses the current time and Cyrillic units in dashboard countdowns", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 2 * 3_600_000);
    seed({
      providers: [
        makeProvider({
          instanceId: "glm-acp",
          driver: "acpRegistry",
          displayName: "GLM",
          dashboardUsageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "five-hour",
                kind: "session",
                label: "5h",
                usedPercent: 25,
                resetsAt: new Date(T0_MS + 3 * 3_600_000).toISOString(),
              },
            ],
          },
        }),
      ],
    });
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      render();
      const ring = container.querySelector('[data-slot="constellation-provider-ring"]')!;
      expect(ring.textContent).toContain("5ч 1ч");
      act(() => vi.advanceTimersByTime(60_000));
      expect(ring.textContent).toContain("5ч 59м");
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("filters clusters by project chip and settled scope", () => {
    seed();
    renderCards();

    act(() => findButtonByText(container, "Beta")!.click());
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-b");
    expect(container.querySelectorAll('[data-slot="constellation-cluster"]')).toHaveLength(1);

    act(() => findButtonByText(container, "Settled")!.click());
    const beta = clusterFor("proj-b");
    expect(beta.textContent).toContain("Beta shipped");
    expect(beta.textContent).not.toContain("Beta needs approval");

    act(() => findButtonByText(container, "All projects")!.click());
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();
  });

  it("counts parent and child requests once and scopes the inspector to the map", () => {
    const child = makeThreadShell("seat-asking", {
      projectId: "proj-a",
      lineage: {
        parentThreadId: "alpha-run",
        relationshipToParent: "subagent",
        rootThreadId: "alpha-run",
      },
      pendingOperatorActionCount: 1,
      pendingOperatorActions: [
        { kind: "approval", id: "ask", summary: "Approve edit", createdAt: T0 },
      ],
    });
    seed({
      threads: [alphaRun, child, betaAsk],
      telemetry: [
        makeTelemetryEntry({
          key: "seat-asking",
          childThreadId: "seat-asking",
          subagentId: "seat-asking",
          owningThreadId: "alpha-run",
          phase: "awaiting_approval",
        }),
      ],
    });
    render();
    chooseMode("HOLO");
    const legend = () => container.querySelector('[data-slot="constellation-radar-legend"]')!;
    expect(inspector().textContent).toContain("2 needs you");
    expect(legend().textContent).toContain("2 needs you");
    act(() => findButtonByText(container, "Beta")!.click());
    expect(inspector().textContent).toContain("1 needs you");
    expect(legend().textContent).toContain("1 needs you");
  });

  it("offers only completed waves within the current project and leaves review on inspector filter", () => {
    const done = makeTelemetryEntry({
      key: "done",
      subagentId: "done",
      owningThreadId: "alpha-run",
      waveId: "saved",
      phase: "completed",
      completedAtMs: T0_MS + 1,
    });
    seed({ threads: [{ ...alphaRun, settledAt: LATER }, betaDone], telemetry: [done] });
    useCockpitStore.setState({ activeThreadId: "alpha-run", selectedProjectFilterId: "proj-b" });
    render();
    const review = () => exactButton(container, "Review completed wave");
    expect(review()).toBeUndefined();
    act(() => findButtonByText(container, "Alpha")!.click());
    expect(review()).toBeDefined();
    act(() => review()!.click());
    chooseMode("HOLO");
    act(() => mark("project:proj-a").click());
    act(() => exactButton(inspector(), "Filter to project")!.click());
    expect(container.querySelector('[data-slot="constellation-review"]')).toBeNull();
    act(() => seed({ threads: [{ ...alphaRun, settledAt: LATER }], telemetry: [seatClaude] }));
    expect(review()).toBeUndefined();
  });

  it("ignores archived filters and pages only the requested project's older threads", () => {
    seed();
    const load = vi.fn().mockResolvedValue(undefined);
    const { shell } = useCockpitStore.getState();
    useCockpitStore.setState({
      selectedProjectFilterId: "proj-b",
      loadOlderSettledThreads: load,
      shell: {
        ...shell,
        projectsById: { "proj-a": ALPHA, "proj-b": { ...BETA, archivedAt: T0 } },
        olderSettledCursor: { settledAt: T0 },
      },
    });
    render();
    expect(exactButton(container, "All projects")!.getAttribute("aria-pressed")).toBe("true");
    expect(exactButton(container, "Load older threads")).toBeUndefined();
    act(() => findButtonByText(container, "Alpha")!.click());
    act(() => findButtonByText(container, "Settled")!.click());
    act(() => exactButton(container, "Load older threads")!.click());
    expect(load).toHaveBeenCalledWith(["proj-a"]);
  });

  it("shows an empty state with Open a project and New thread when nothing is live", () => {
    seed({ threads: [betaDone], telemetry: [], projects: false });
    const spies = spyStore();
    const onStartDraft = render();

    const empty = container.querySelector<HTMLElement>('[data-slot="constellation-empty"]')!;
    expect(empty.textContent).toContain("No projects in orbit");
    expect(container.querySelector('[data-slot="constellation-cluster"]')).toBeNull();

    act(() => findButtonByText(empty, "Open a project")!.click());
    expect(spies.openAddProjectModal).toHaveBeenCalledTimes(1);
    act(() => findButtonByText(empty, "New thread")!.click());
    expect(onStartDraft).toHaveBeenCalledWith(null);
    // Nothing is drawn in place of real activity.
    expect(container.querySelector('[data-slot="constellation-radar"]')).toBeNull();
  });

  it("launches a real mission from the omni-directive bar", async () => {
    seed();
    const spies = spyStore();
    render();

    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    const input = launcher.querySelector<HTMLInputElement>(
      'input[placeholder="Launch mission, steer fleet, or pick a roster..."]',
    )!;
    act(() => setNativeValue(input, "Audit the alpha auth flow"));
    await act(async () => findButtonByText(launcher, "Launch")!.click());
    await flushMicrotasks();

    expect(spies.launchThread).toHaveBeenCalledTimes(1);
    expect(spies.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-a",
        title: "Audit the alpha auth flow",
        modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        runtimeMode: "auto",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "Audit the alpha auth flow", attachments: [] },
      }),
      expect.objectContaining({
        activeLens: expect.any(String),
        activeThreadId: useCockpitStore.getState().activeThreadId,
      }),
    );
    expect(input.value).toBe("");
  });

  it("launches into a new worktree with a saved roster keyword", async () => {
    const roster: WireTeamRoster = {
      id: "council",
      name: "Review council",
      keywords: ["review council"],
      seats: [],
    };
    seed({ rosters: [roster] });
    const spies = spyStore();
    render();

    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    act(() =>
      setSelectValue(
        launcher.querySelector<HTMLSelectElement>('select[aria-label="Saved roster"]')!,
        "council",
      ),
    );
    act(() => findButtonByText(launcher, "Project root")!.click());
    act(() => setNativeValue(launcher.querySelector("input")!, "Check the release"));
    await act(async () => findButtonByText(launcher, "Launch")!.click());
    await flushMicrotasks();

    expect(spies.listVcsRefs).toHaveBeenCalledWith("/repo/alpha", {
      includeMatchingRemoteRefs: true,
      limit: 60,
    });
    expect(spies.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
        initialMessage: { text: "review council: Check the release", attachments: [] },
      }),
      expect.objectContaining({
        activeLens: expect.any(String),
        activeThreadId: useCockpitStore.getState().activeThreadId,
      }),
    );
  });

  it("falls back to the full draft when no provider can launch", async () => {
    seed({ providers: [] });
    const spies = spyStore();
    const onStartDraft = render();

    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    act(() =>
      setSelectValue(
        launcher.querySelector<HTMLSelectElement>('select[aria-label="Mission project"]')!,
        "proj-b",
      ),
    );
    act(() => setNativeValue(launcher.querySelector("input")!, "Plan beta"));
    await act(async () => findButtonByText(launcher, "Launch")!.click());

    expect(spies.launchThread).not.toHaveBeenCalled();
    expect(onStartDraft).toHaveBeenCalledWith("proj-b");
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "Plan beta",
    );
  });

  it("keeps typed text inline while settings are still loading", async () => {
    seed();
    useCockpitStore.setState({ settings: null });
    const spies = spyStore();
    const onStartDraft = render();

    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    const input = launcher.querySelector("input")!;
    act(() => setNativeValue(input, "Audit the alpha auth flow"));
    await act(async () => findButtonByText(launcher, "Launch")!.click());
    await flushMicrotasks();

    expect(spies.launchThread).not.toHaveBeenCalled();
    expect(onStartDraft).not.toHaveBeenCalled();
    expect(input.value).toBe("Audit the alpha auth flow");
    expect(launcher.querySelector('[role="alert"]')?.textContent).toContain(
      "Settings are still loading",
    );
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]).toBeUndefined();
  });

  it("appends typed text to an existing new-thread draft when no model is selected", async () => {
    seed({ providers: [] });
    useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
      ...current,
      text: "Earlier notes",
    }));
    const spies = spyStore();
    const onStartDraft = render();

    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    act(() =>
      setSelectValue(
        launcher.querySelector<HTMLSelectElement>('select[aria-label="Mission project"]')!,
        "proj-b",
      ),
    );
    act(() => setNativeValue(launcher.querySelector("input")!, "Plan beta"));
    await act(async () => findButtonByText(launcher, "Launch")!.click());

    expect(spies.launchThread).not.toHaveBeenCalled();
    expect(onStartDraft).toHaveBeenCalledWith("proj-b");
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "Earlier notes\n\nPlan beta",
    );
  });

  it("opens on the Holo instrument and persists the last explicit view", () => {
    seed();
    render();

    const mode = container.querySelector<HTMLElement>('[data-slot="constellation-mode"]')!;
    const pressed = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-slot="constellation-mode"] button'),
      ).map((button) => [button.textContent, button.getAttribute("aria-pressed")]);
    expect(pressed()).toEqual([
      ["HOLO", "true"],
      ["CARDS", "false"],
    ]);
    const radar = container.querySelector<HTMLElement>('[data-slot="constellation-radar"]')!;
    // No 2D canvas in this environment: the SVG tier draws the same geometry and crest glyph.
    expect(radar.querySelector<HTMLElement>(".syn-orbit-plot")?.dataset.material).toBe("svg");
    expect(radar.querySelector('[data-slot="constellation-crest-glyph"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="constellation-cluster"]')).toBeNull();

    act(() => findButtonByText(mode, "CARDS")!.click());
    expect(container.querySelector('[data-slot="constellation-radar"]')).toBeNull();
    expect(localStorage.getItem("hobotnica.cockpit.v1.constellationView")).toBe("cards");

    act(() => root.render(<div />));
    render();
    expect(pressed()).toEqual([
      ["HOLO", "false"],
      ["CARDS", "true"],
    ]);
  });

  it.each(["flat", "index"])("migrates a stored %s view to Holo", (stored) => {
    localStorage.setItem("hobotnica.cockpit.v1.constellationView", stored);
    seed();
    render();
    expect(container.querySelector('[data-slot="constellation-radar"]')).not.toBeNull();
    expect(localStorage.getItem("hobotnica.cockpit.v1.constellationView")).toBe("holo");
    expect(container.querySelector('[data-slot="constellation-index"]')).toBeNull();
  });

  it("compares the returning fleet once and drops the visit baseline on disconnect", () => {
    seed({ telemetry: [seatClaude] });
    useCockpitStore.setState({ activeLens: "constellation", connectionState: "connected" });
    render();
    act(() => useCockpitStore.getState().setActiveLens("grid"));
    act(() => seed({ telemetry: [seatCodex] }));
    act(() => useCockpitStore.getState().setActiveLens("constellation"));
    expect(container.textContent).toContain("1 new · 1 left live");
    act(() => seed({ telemetry: [seatCodex, seatClaude] }));
    expect(container.textContent).toContain("1 new · 1 left live");
    act(() => useCockpitStore.setState({ connectionState: "idle" }));
    expect(container.textContent).not.toContain("Since your visit");
  });

  it("keeps a mission in place when its project disappears until a destination is chosen", () => {
    seed();
    const spies = spyStore();
    render();
    const launcher = container.querySelector<HTMLFormElement>(
      '[data-slot="constellation-launcher"]',
    )!;
    const input = launcher.querySelector<HTMLInputElement>("input")!;
    act(() => setNativeValue(input, "Keep with Alpha"));
    act(() =>
      useCockpitStore.setState(({ shell }) => ({
        shell: { ...shell, projectsById: { "proj-b": BETA } },
      })),
    );
    expect(
      launcher.querySelector<HTMLSelectElement>('select[aria-label="Mission project"]')!.value,
    ).toBe("");
    expect(launcher.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    act(() => launcher.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(spies.launchThread).not.toHaveBeenCalled();
    expect(input.value).toBe("Keep with Alpha");
  });

  it("restores the last selection and scope on return within one auth session", () => {
    seed();
    render();
    const scope = () => container.querySelector<HTMLElement>('[data-slot="constellation-scope"]')!;

    act(() => mark("thread:alpha-run").click());
    act(() => findButtonByText(scope(), "All")!.click());
    act(() => root.render(<div />));
    render();
    expect(inspector().dataset.selection).toBe("thread:alpha-run");
    expect(scope().querySelector('[aria-pressed="true"]')?.textContent).toBe("All");

    act(() => root.render(<div />));
    act(() => useCockpitStore.setState({ authStatus: "authenticated" }));
    render();
    expect(inspector().dataset.selection).toBe("overview");
    expect(scope().querySelector('[aria-pressed="true"]')?.textContent).toBe("Live");
  });

  it("selects a seat locally and acts only through named inspector actions", () => {
    seed();
    const spies = spyStore();
    render();

    act(() => mark("seat:alpha-run/seat-codex").click());
    expect(spies.selectThread).not.toHaveBeenCalled();
    expect(spies.inspectSubagent).not.toHaveBeenCalled();
    expect(spies.setActiveLens).not.toHaveBeenCalled();
    expect(mark("seat:alpha-run/seat-codex").getAttribute("aria-pressed")).toBe("true");
    // The trace lights the seat's owner and project, nothing else.
    expect(mark("thread:alpha-run").dataset.traced).toBe("true");
    expect(mark("project:proj-a").dataset.traced).toBe("true");
    expect(mark("thread:beta-ask").dataset.traced).not.toBe("true");

    const detail = inspector();
    expect(detail.dataset.selection).toBe("seat:alpha-run/seat-codex");
    expect(detail.textContent).toContain("Ship the alpha mission");
    expect(detail.textContent).toContain("/wt/seat-codex");
    expect(detail.textContent).toContain("No recorded activity samples.");

    act(() => exactButton(detail, "Pin for Compare")!.click());
    expect(spies.togglePinForCompare).toHaveBeenCalledWith("alpha-run", "seat-codex");
    act(() => exactButton(detail, "Inspect")!.click());
    expect(spies.selectThread).toHaveBeenLastCalledWith("alpha-run");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("alpha-run", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "seat-codex", owningThreadId: "alpha-run" }),
    );

    // The crest restores the fleet overview.
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-slot="constellation-crest"]')!.click(),
    );
    expect(inspector().dataset.selection).toBe("overview");
  });

  it("routes a nested seat's pin and owner to its delegate and survives a refreshed key", () => {
    const delegate = makeThreadShell("alpha-delegate", {
      projectId: "proj-a",
      title: "Alpha delegate",
      lineage: {
        parentThreadId: "alpha-run",
        relationshipToParent: "subagent",
        rootThreadId: "alpha-run",
      },
    });
    const nested = (childThreadId: string | null) =>
      makeTelemetryEntry({
        key: "nested-1",
        subagentId: "nested-1",
        owningThreadId: "alpha-delegate",
        childThreadId,
        title: "Nested reviewer",
      });
    seed({ threads: [alphaRun, delegate, betaAsk], telemetry: [seatClaude, nested(null)] });
    const spies = spyStore();
    const onOpenBeside = vi.fn();
    render(vi.fn(), { onOpenBeside });

    act(() => mark("seat:alpha-run/nested-1").click());
    let detail = inspector();
    expect(detail.dataset.selection).toBe("seat:alpha-run/nested-1");
    expect(detail.querySelector('[data-slot="constellation-seat-owner"]')?.textContent).toContain(
      "Alpha delegate",
    );
    act(() => exactButton(detail, "Pin for Compare")!.click());
    expect(spies.togglePinForCompare).toHaveBeenLastCalledWith("alpha-delegate", "nested-1");
    act(() => exactButton(detail, "Open owner")!.click());
    expect(spies.selectThread).toHaveBeenLastCalledWith("alpha-delegate");
    act(() => exactButton(detail, "Open owner beside")!.click());
    expect(onOpenBeside).toHaveBeenLastCalledWith("alpha-delegate");
    act(() => exactButton(detail, "Inspect")!.click());
    expect(spies.selectThread).toHaveBeenLastCalledWith("alpha-run");
    expect(spies.inspectSubagent).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: "nested-1", owningThreadId: "alpha-delegate" }),
    );

    // Its child thread lands, so the runtime key becomes that thread; the task is unchanged.
    act(() =>
      seed({
        threads: [alphaRun, delegate, betaAsk],
        telemetry: [seatClaude, nested("nested-child")],
      }),
    );
    detail = inspector();
    expect(detail.dataset.selection).toBe("seat:alpha-run/nested-1");
    expect(mark("seat:alpha-run/nested-1").getAttribute("aria-pressed")).toBe("true");
    act(() => exactButton(detail, "Pin for Compare")!.click());
    expect(spies.togglePinForCompare).toHaveBeenLastCalledWith("alpha-delegate", "nested-child");
  });

  it("opens, opens beside and follows a provider only from explicit actions", () => {
    seed();
    const spies = spyStore();
    const onOpenBeside = vi.fn();
    const onOpenProvider = vi.fn();
    render(vi.fn(), { onOpenBeside, onOpenProvider });

    act(() => mark("thread:alpha-run").click());
    const detail = inspector();
    expect(detail.dataset.selection).toBe("thread:alpha-run");
    act(() => exactButton(detail, "Open beside")!.click());
    expect(onOpenBeside).toHaveBeenCalledWith("alpha-run");
    expect(spies.selectThread).not.toHaveBeenCalled();
    act(() => exactButton(detail, "Open")!.click());
    expect(spies.selectThread).toHaveBeenCalledWith("alpha-run");
    act(() =>
      detail.querySelector<HTMLButtonElement>('button[data-provider="claudeAgent"]')!.click(),
    );
    expect(onOpenProvider).toHaveBeenCalledWith("claudeAgent");

    const ring = container.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-provider-ring"]',
    )!;
    act(() => ring.click());
    expect(onOpenProvider).toHaveBeenLastCalledWith("claudeAgent");
    expect(spies.setActiveLens).not.toHaveBeenCalled();
  });

  it("labels a shared edit path as a path match with its directories", () => {
    seed();
    render();

    act(() => mark("path:alpha-run:src/app.ts").click());
    const detail = inspector();
    expect(detail.textContent).toContain("Shared edit path");
    expect(detail.textContent).toContain("path match, not a detected Git conflict");
    expect(detail.textContent).toContain("/wt/alpha-run");
    expect(detail.textContent).toContain("/wt/seat-codex");
    expect(container.textContent).not.toMatch(/collision/iu);
  });

  it("moves a single roving tab stop through the map with arrow keys", () => {
    seed();
    render();

    const map = container.querySelector<HTMLElement>(
      '[data-slot="constellation-radar"] [role="group"]',
    )!;
    const stops = () =>
      Array.from(map.querySelectorAll<HTMLButtonElement>("[data-orbit-id]")).filter(
        (button) => button.tabIndex === 0,
      );
    // Clockwise from twelve o'clock: Beta's sector sits right of Alpha's.
    expect(stops().map((button) => button.dataset.orbitId)).toEqual(["project:proj-b"]);
    const active = () => (document.activeElement as HTMLElement).dataset.orbitId;
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });

    act(() => mark("project:proj-b").focus());
    press("ArrowRight");
    expect(active()).toBe("project:proj-a");
    press("ArrowDown");
    expect(active()).toMatch(/^thread:alpha-(run|side)$/u);
    press("ArrowUp");
    expect(active()).toBe("project:proj-a");

    act(() => mark("thread:alpha-run").focus());
    press("ArrowDown");
    expect(active()).toMatch(/^(seat:alpha-run\/|path:alpha-run:)/u);
    press("ArrowUp");
    expect(active()).toBe("thread:alpha-run");
    press("End");
    press("Home");
    expect(stops()).toHaveLength(1);
  });

  it("filters a dozen projects through recent chips and one chooser without reshuffling", () => {
    const pad = (index: number) => String(index).padStart(2, "0");
    const projects = Array.from({ length: 12 }, (_, index) =>
      makeProject({ id: `p${pad(index)}`, title: `Project ${pad(index)}` }),
    );
    // Newest activity first: p07, p03, p11, then the rest.
    const stamp = (minute: number) => `2026-11-28T00:${pad(minute)}:00.000Z`;
    const updated: Readonly<Record<string, string>> = {
      p07: stamp(9),
      p03: stamp(8),
      p11: stamp(7),
    };
    const threads = projects.map((project) =>
      makeNavThread(`${project.id}-run`, project.id, {
        status: "running",
        activityRunStatus: "running",
        activeRunId: `run-${project.id}`,
        updatedAt: updated[project.id] ?? stamp(1),
      }),
    );
    const seedTwelve = (touched?: string) =>
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          projectsById: Object.fromEntries(projects.map((project) => [project.id, project])),
          threadsById: Object.fromEntries(
            threads.map((thread) => [
              thread.id,
              thread.projectId === touched ? { ...thread, updatedAt: stamp(30) } : thread,
            ]),
          ),
        },
        subagentTelemetryByKey: {},
      });
    seedTwelve();
    render();

    const filter = () =>
      container.querySelector<HTMLElement>('[data-slot="constellation-project-filter"]')!;
    const chips = () =>
      Array.from(filter().querySelectorAll<HTMLElement>("[data-project-chip]")).map(
        (chip) => chip.dataset.projectChip,
      );
    const chooser = () => filter().querySelector<HTMLSelectElement>("select")!;
    const options = () => Array.from(chooser().options).map((option) => option.value);
    expect(chips()).toEqual(["p07", "p03", "p11"]);
    expect(chooser().getAttribute("aria-label")).toBe("More projects");
    expect(chooser().options[0]!.textContent).toBe("More projects (9)");
    expect(options()).toHaveLength(10);

    // Live activity elsewhere never moves a chip under the pointer.
    act(() => seedTwelve("p05"));
    expect(chips()).toEqual(["p07", "p03", "p11"]);

    // A chip click filters in place.
    act(() => filter().querySelector<HTMLButtonElement>('[data-project-chip="p03"]')!.click());
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("p03");
    expect(chips()).toEqual(["p07", "p03", "p11"]);

    // The chooser promotes its pick to a pressed chip and hands the oldest chip back.
    act(() => setSelectValue(chooser(), "p10"));
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("p10");
    expect(chips()).toEqual(["p10", "p07", "p03"]);
    expect(filter().querySelector('[data-project-chip="p10"]')!.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(chooser().value).toBe("");
    expect(options()).toContain("p11");
    expect(options()).not.toContain("p10");

    render(vi.fn(), { compactFilter: true });
    expect(chips()).toEqual(["p10"]);
    expect(options()).toHaveLength(12);
    expect(options()).toContain("p03");
    expect(options()).not.toContain("p10");

    // Recents survive leaving and returning within the session.
    act(() => root.render(<div />));
    render();
    expect(chips()).toEqual(["p10", "p07", "p03"]);
  });

  it("preserves an actual agent answer even when it reads like a generated timeout", async () => {
    const id = "literal-answer";
    const threadId = "alpha-run";
    const waveId = "run-a:wave-0";
    const result = "Timed out (5m)";
    seed({
      telemetry: [
        makeTelemetryEntry({
          key: id,
          subagentId: id,
          owningThreadId: threadId,
          childThreadId: null,
          phase: "completed",
          waveId,
          completedAtMs: T0_MS + 30_000,
        }),
      ],
    });
    const projection = makeProjection(
      threadId,
      { subagents: [makeSubagentRecord({ id, threadId, runId: "run-a", result })] },
      alphaRun,
    );
    useCockpitStore.setState((state) => ({
      activeThreadId: threadId,
      activeThread: { ...state.activeThread, threadId, projection },
    }));
    render(vi.fn(), { locateWave: { threadId, waveId } });
    act(() => mark("seat:" + threadId + "/" + id).click());
    expect(inspector().querySelector(".syn-orbit-status")?.textContent).toContain(result);
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(inspector().querySelector(".syn-orbit-status")?.textContent).toContain(result);
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("reviews a four-seat completed wave in a 44-seat thread and returns to live", () => {
    const pad = (index: number) => String(index).padStart(2, "0");
    const live = Array.from({ length: 40 }, (_, index) =>
      makeTelemetryEntry(
        {
          key: `live-${pad(index)}`,
          subagentId: `live-${pad(index)}`,
          owningThreadId: "alpha-run",
          waveId: "run-a:wave-1",
          phase: "tool_running",
        },
        T0_MS + 60_000 + index,
      ),
    );
    const done = Array.from({ length: 4 }, (_, index) =>
      makeTelemetryEntry(
        {
          key: `done-${index}`,
          subagentId: `done-${index}`,
          owningThreadId: "alpha-run",
          waveId: "run-a:wave-0",
          phase: "completed",
          completedAtMs: T0_MS + 30_000,
        },
        T0_MS + index,
      ),
    );
    seed({ telemetry: [...live, ...done] });
    useCockpitStore.setState({ selectedWaveIdByThreadId: { "alpha-run": "run-a:wave-0" } });
    render(vi.fn(), { locateWave: { threadId: "alpha-run", waveId: "run-a:wave-0" } });

    const metric = (label: string) =>
      [...container.querySelectorAll('[data-slot="constellation-hud"] dt')].find(
        (dt) => dt.textContent === label,
      )?.nextElementSibling?.textContent;
    const review = container.querySelector<HTMLElement>('[data-slot="constellation-review"]')!;
    expect(review.textContent).toContain("Wave 1 · 4 of 4 done");
    expect(review.textContent).toContain("44 total in thread");
    expect(review.textContent).toContain("Live totals are unchanged");
    const seatMarks = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[data-kind="seat"]')).map(
        (seat) => seat.dataset.orbitId,
      );
    expect(seatMarks()).toEqual([
      "seat:alpha-run/done-0",
      "seat:alpha-run/done-1",
      "seat:alpha-run/done-2",
      "seat:alpha-run/done-3",
    ]);
    expect(container.querySelector('[data-kind="seat"][data-state="done"]')).not.toBeNull();
    expect(metric("Active seats")).toBe("40");
    expect(inspector().dataset.selection).toBe("thread:alpha-run");
    expect(container.querySelector('[data-slot="constellation-review-chip"]')).not.toBeNull();

    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-leave-review"]')!
        .click(),
    );
    expect(container.querySelector('[data-slot="constellation-review"]')).toBeNull();
    expect(seatMarks().some((id) => id?.startsWith("seat:alpha-run/live-"))).toBe(true);
    expect(seatMarks().some((id) => id?.startsWith("seat:alpha-run/done-"))).toBe(false);
    expect(metric("Active seats")).toBe("40");
    // The map draws a budget of marks; the legend accounts for the rest.
    const overflow = container.querySelector<HTMLElement>("[data-orbit-overflow]")!;
    expect(overflow.textContent).toContain(`${seatMarks().length} of 40 seats drawn`);
    // The +N mark opens every live seat in the inspector; picking one draws it on the map.
    const drawn = new Set(seatMarks());
    act(() => mark("seats:alpha-run").click());
    const rows = () =>
      Array.from(inspector().querySelectorAll<HTMLElement>("[data-seat-row]")).map(
        (row) => row.dataset.seatRow,
      );
    expect(rows()).toHaveLength(40);
    const hidden = rows().find((taskId) => !drawn.has(`seat:${taskId}`))!;
    expect(hidden).toBeDefined();
    act(() => inspector().querySelector<HTMLButtonElement>(`[data-seat-row="${hidden}"]`)!.click());
    expect(mark(`seat:${hidden}`).getAttribute("aria-pressed")).toBe("true");
    expect(inspector().dataset.selection).toBe(`seat:${hidden}`);
  });

  it("keeps five owners distinct and every seat reachable when the map aggregates", () => {
    const owners = ["t1", "t2", "t3", "t4", "t5"].map((id) =>
      makeNavThread(id, "proj-a", {
        title: `Owner ${id}`,
        status: "running",
        activityRunStatus: "running",
        activeRunId: `run-${id}`,
      }),
    );
    const telemetry = owners.flatMap((owner) =>
      [1, 2, 3].map((index) =>
        makeTelemetryEntry({
          key: `${owner.id}-s${index}`,
          subagentId: `${owner.id}-s${index}`,
          owningThreadId: owner.id,
          phase: owner.id === "t5" && index === 3 ? "awaiting_approval" : "tool_running",
        }),
      ),
    );
    seed({ threads: owners, telemetry });
    render();

    for (const seat of container.querySelectorAll<HTMLElement>('[data-kind="seat"]')) {
      const [, owner, key] = seat.dataset.orbitId!.split(/[:/]/u);
      expect(key!.startsWith(`${owner}-`)).toBe(true);
    }
    expect(mark("seat:t5/t5-s3").dataset.state).toBe("needs_you");
    expect(container.querySelectorAll('[data-kind="seat"]')).toHaveLength(15);
    // A thread's seat list leads with the request waiting on the operator.
    act(() => mark("thread:t5").click());
    expect(inspector().querySelector<HTMLElement>("[data-seat-row]")?.dataset.seatRow).toBe(
      "t5/t5-s3",
    );
  });

  it("surfaces a thread behind the 12-row project cap when its seat waits on the operator", () => {
    const pad = (index: number) => String(index + 1).padStart(2, "0");
    const threads = Array.from({ length: 14 }, (_, index) =>
      makeNavThread(`t-${pad(index)}`, "proj-a", {
        title: `Mission ${pad(index)}`,
        status: "running",
        activityRunStatus: "running",
        activeRunId: `run-${pad(index)}`,
      }),
    );
    const waitingSeat = makeTelemetryEntry({
      key: "t-13-wait",
      subagentId: "t-13-wait",
      owningThreadId: "t-13",
      phase: "awaiting_approval",
      pendingActions: [
        {
          kind: "approval",
          summary: "Approve deploy",
          targetThreadId: "t-13-wait",
          audience: "operator",
          awaitingSinceMs: T0_MS,
          requestId: "req-t-13",
        },
      ],
    });
    seed({ threads, telemetry: [waitingSeat] });
    render();

    expect(mark("thread:t-13").dataset.severity).toBe("attention");
    act(() => mark("project:proj-a").click());

    const rows = Array.from(inspector().querySelectorAll<HTMLButtonElement>("[data-thread-row]"));
    expect(rows).toHaveLength(12);
    expect(rows[0]?.dataset.threadRow).toBe("t-13");
    expect(rows[0]?.dataset.severity).toBe("attention");

    act(() => rows[0]!.click());
    expect(inspector().dataset.selection).toBe("thread:t-13");
    expect(inspector().querySelector<HTMLElement>(".syn-orbit-status")?.dataset.severity).toBe(
      "attention",
    );
    const seatRow = inspector().querySelector<HTMLButtonElement>(
      '[data-seat-row="t-13/t-13-wait"]',
    );
    expect(seatRow).not.toBeNull();
    act(() => seatRow!.click());
    expect(inspector().dataset.selection).toBe("seat:t-13/t-13-wait");
  });

  it("lays the orbital instrument out identically on every render", () => {
    seed();
    render();
    const first = container.querySelector('[data-slot="constellation-radar"]')!.outerHTML;

    act(() => root.render(<div />));
    render();
    expect(container.querySelector('[data-slot="constellation-radar"]')!.outerHTML).toBe(first);
  });

  it("fits the instrument to the field track with scoped, loop-free styles", () => {
    const rule = (css: string, selector: string) =>
      css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    const field = rule(CONSTELLATION_CSS, '.syn-const-body[data-mode="holo"] .syn-const-field');
    expect(field).toContain("display: flex");
    expect(field).toContain("overflow: hidden");
    // The project filter wraps; no scrollbar ever sits over the controls.
    expect(rule(CONSTELLATION_CSS, ".syn-const-projects")).toContain("flex-wrap: wrap");
    expect(CONSTELLATION_CSS).not.toMatch(/overflow-x:\s*auto|scrollbar-width/u);
    expect(rule(ORBIT_CSS, ".syn-orbit-plot")).toContain("aspect-ratio: 1000 / 740");
    expect(ORBIT_CSS).not.toMatch(/@keyframes|infinite|backdrop-filter/u);
    expect(ORBIT_CSS).toContain("@media (forced-colors: active)");
    expect(ORBIT_CSS).toContain("@media (prefers-reduced-motion: reduce)");

    seed();
    render();
    const body = container.querySelector<HTMLElement>('[data-slot="constellation-body"]')!;
    expect(body.dataset.mode).toBe("holo");
    // Field and dock are sibling grid tracks, so the legend can never sit under the stream.
    const legend = body.querySelector('[data-slot="constellation-radar-legend"]')!;
    expect(legend.closest(".syn-const-field")).not.toBeNull();
    expect(legend.closest(".syn-const-dock-row")).toBeNull();
    // The inspector leads the rail, above pulse and provider pools.
    const hud = body.querySelector<HTMLElement>('[data-slot="constellation-hud"]')!;
    expect(hud.firstElementChild?.getAttribute("data-slot")).toBe("constellation-inspector");
  });

  it("keeps the launcher, attention stream and HUD in grid tracks instead of overlays", () => {
    const rule = (selector: string) =>
      CONSTELLATION_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(CONSTELLATION_CSS).not.toContain("260px");
    expect(rule(".syn-const-body")).toContain("grid-template-areas");
    expect(rule(".syn-const-field")).toContain("grid-area: field");
    expect(rule(".syn-const-dock-row")).toContain("grid-area: dock");
    expect(rule(".syn-const-hud")).toContain("grid-area: hud");
    expect(CONSTELLATION_CSS).not.toMatch(/position:\s*absolute/u);
    expect(CONSTELLATION_CSS).not.toMatch(/@keyframes|infinite|backdrop-filter/u);
  });

  it("docks the HUD and launcher below the filter bar", () => {
    seed();
    render();

    const filterbar = container.querySelector('[role="toolbar"]')!;
    const body = filterbar.nextElementSibling as HTMLElement;
    expect(body.dataset.slot).toBe("constellation-body");
    expect(body.querySelector('[data-slot="constellation-hud"]')).not.toBeNull();
    expect(body.querySelector('[data-slot="constellation-launcher"]')).not.toBeNull();
    expect(body.querySelector('[data-slot="constellation-attention"]')).not.toBeNull();
    const dockRow = body.querySelector<HTMLElement>(".syn-const-dock-row")!;
    expect(dockRow.querySelector('[data-slot="constellation-launcher"]')).not.toBeNull();
    expect(dockRow.querySelector('[data-slot="constellation-attention"]')).not.toBeNull();
    expect(body.querySelector(".syn-const-dock-layer")).toBeNull();
  });

  it("switches Constellation UI and attention inbox copy live between English and Serbian Cyrillic while preserving user data", async () => {
    const betaUnrepresented = makeNavThread("beta-req", "proj-b", {
      title: "Beta deploy gate",
      pendingRuntimeRequest: {
        id: "req-live",
        kind: "command",
        createdAt: T0,
      },
      pendingOperatorActionCount: 3,
      pendingOperatorActions: [],
    });
    seed({
      threads: [alphaRun, alphaSide, betaUnrepresented, betaDone],
      telemetry: [seatClaude, seatCodex],
      providers: [CLAUDE, CODEX],
    });
    spyStore();
    render();

    try {
      expect(
        container.querySelector('[data-slot="constellation-attention"]')?.textContent,
      ).toContain("Approval required");
      expect(
        container.querySelector('[data-slot="constellation-attention"]')?.textContent,
      ).toContain("2 more in this thread");

      await act(async () => setLanguage("sr-Cyrl"));

      // Toolbar, mode/scope controls, and project names stay intact.
      expect(findButtonByText(container, "ХОЛО")).toBeDefined();
      expect(findButtonByText(container, "КАРТИЦЕ")).toBeDefined();
      expect(findButtonByText(container, "Уживо")).toBeDefined();
      expect(findButtonByText(container, "Све")).toBeDefined();
      expect(findButtonByText(container, "Завршено")).toBeDefined();
      expect(findButtonByText(container, "Сви пројекти")).toBeDefined();
      expect(findButtonByText(container, "Нова нит")).toBeDefined();
      expect(findButtonByText(container, "Alpha")).toBeDefined();

      // deriveAttentionInbox(shell, tApprovals) refreshes synthesized rows while mounted.
      const attentionText =
        container.querySelector('[data-slot="constellation-attention"]')?.textContent ?? "";
      expect(attentionText).toContain("Ток пажње");
      expect(attentionText).toContain("Потребно одобрење");
      expect(attentionText).toContain("Још 2 у овој нити");
      expect(attentionText).toContain("Beta deploy gate");
      expect(attentionText).toContain("Отвори Тријажу");

      // OrbitInspector overview + shared edit path detail translate while keeping path/titles verbatim.
      expect(inspector().textContent).toContain("Преглед Флоте");
      expect(inspector().textContent).toContain("2 пројекта · 3 нити · 2 места");
      act(() => mark("path:alpha-run:src/app.ts").click());
      expect(inspector().textContent).toContain("Заједничка путања измене");
      expect(inspector().textContent).toContain("src/app.ts");
      expect(inspector().textContent).toContain("Различити радни директоријуми");
      expect(inspector().textContent).toContain("измена");
      expect(inspector().textContent).toContain("/wt/alpha-run");

      // Fleet pulse HUD and provider quota dials translate status while preserving provider labels.
      const hudText = container.querySelector('[data-slot="constellation-hud"]')?.textContent ?? "";
      expect(hudText).toContain("Пулс Флоте");
      expect(hudText).toContain("Активна места");
      expect(hudText).toContain("Скупови провајдера");
      expect(hudText).toContain("Claude");
      expect(hudText).toContain("преостало 8%");
      expect(hudText).toContain("спремно");

      // Cards view translates cluster chrome, PR state, shared path banner, and satellite copy.
      act(() => findButtonByText(container, "КАРТИЦЕ")!.click());
      const clusterText =
        container.querySelector('[data-slot="constellation-cluster"]')?.textContent ?? "";
      expect(clusterText).toContain("Alpha");
      expect(clusterText).toContain("Ship the alpha mission");
      expect(clusterText).toContain("2 мисије");
      expect(clusterText).toContain("#42 отворен");
      expect(clusterText).toContain("ЗАЈЕДНИЧКА ПУТАЊА ИЗМЕНЕ · src/app.ts");
      expect(clusterText).toContain("ток.");

      // OmniLauncher translates labels and keeps settings-loading error live across language switches.
      act(() => useCockpitStore.setState({ settings: null }));
      const input = container.querySelector<HTMLInputElement>("input.syn-const-input")!;
      act(() => setNativeValue(input, "Check deploy"));
      await act(async () => {
        container
          .querySelector<HTMLFormElement>('[data-slot="constellation-launcher"]')!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Подешавања се још учитавају. Ваше упутство је сачувано; покрените поново за тренутак.",
      );

      // Switching back to English restores original copy across all mounted surfaces.
      await act(async () => setLanguage("en"));
      expect(findButtonByText(container, "HOLO")).toBeDefined();
      expect(findButtonByText(container, "CARDS")).toBeDefined();
      expect(
        container.querySelector('[data-slot="constellation-attention"]')?.textContent,
      ).toContain("Approval required");
      expect(
        container.querySelector('[data-slot="constellation-attention"]')?.textContent,
      ).toContain("2 more in this thread");
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Settings are still loading. Your directive is kept; launch again in a moment.",
      );
    } finally {
      await act(async () => setLanguage("en"));
    }
  });
});
