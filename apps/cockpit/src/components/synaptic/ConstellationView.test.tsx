// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { soloWorkspace } from "../../state/chatWorkspace.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialShellState } from "../../state/shellReducer.ts";
import {
  T0,
  T0_MS,
  findButtonByText,
  makeClaudeProvider,
  makeNavThread,
  makeProject,
  makeProjection,
  makeSubagentRecord,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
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
  readonly projects?: boolean;
}

function seed({
  threads = [alphaRun, alphaSide, betaAsk, betaDone],
  telemetry = [seatClaude, seatCodex],
  providers = [CLAUDE, CODEX],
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
    useCockpitStore.setState({
      authStatus: "authenticated",
      activeThreadId: null,
      workspace: soloWorkspace(null),
      draftsByThreadId: {},
      selectedProjectFilterId: null,
    });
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

  it("lets the Cards project name take priority over the mission pill by wrapping the pill when a pane is open", () => {
    const pharos = makeProject({
      id: "proj-pharos",
      title: "Pharosville",
      workspaceRoot: "/repo/pharosville",
      projectIcon: { kind: "emoji", emoji: "P" },
    });
    const primary = makeNavThread("pharos-run", "proj-pharos", {
      title: "Ship telemetry bridge",
      status: "running",
      activityRunStatus: "running",
      activeRunId: "run-p",
    });
    const secondary = makeNavThread("pharos-side", "proj-pharos", {
      title: "Review worker logs",
      status: "running",
      activityRunStatus: "running",
      activeRunId: "run-p2",
    });
    const secondarySeat = makeTelemetryEntry({
      key: "seat-pharos",
      subagentId: "seat-pharos",
      owningThreadId: "pharos-side",
      title: "Inspector",
    });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-pharos": pharos },
        threadsById: { "pharos-run": primary, "pharos-side": secondary },
      },
      subagentTelemetryByKey: { "seat-pharos": secondarySeat },
      providers: [CLAUDE],
      activeThreadId: "pharos-run",
      workspace: soloWorkspace("pharos-run"),
    });
    renderCards();

    const cluster = clusterFor("proj-pharos");
    const core = cluster.querySelector<HTMLElement>('[data-slot="constellation-core"]')!;
    const head = core.querySelector<HTMLElement>('[data-slot="constellation-core-head"]')!;
    const identity = head.querySelector<HTMLElement>(".syn-const-core-identity")!;
    const project = identity.querySelector<HTMLElement>(".syn-const-core-project")!;
    const missionPill = head.querySelector<HTMLElement>(":scope > .syn-const-pill")!;
    expect(core.dataset.paneNumber).toBe("1");
    expect(identity.querySelector('[data-slot="constellation-pane-badge"]')?.textContent).toBe(
      "01",
    );
    expect(identity.querySelector('[data-slot="constellation-pane-ticks"]')).not.toBeNull();
    expect(project.textContent).toBe("Pharosville");
    expect(missionPill.textContent).toBe("2 missions");
    expect(identity.contains(missionPill)).toBe(false);

    const rule = (selector: string) =>
      CONSTELLATION_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".syn-const-core-head")).toContain("flex-wrap: wrap");
    expect(rule(".syn-const-core-identity")).toContain("flex: 1 1 auto");
    expect(rule(".syn-const-core-identity")).toContain("max-width: 100%");
    expect(rule(".syn-const-core-project")).toContain("flex: 1 1 auto");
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

  it("selects a Cards thread or satellite into the shared inspector without hidden opening", () => {
    seed();
    const spies = spyStore();
    useCockpitStore.setState({
      draftsByThreadId: {
        "alpha-run": {
          text: "keep this draft",
          attachments: [],
          modelSelection: null,
          updatedAtMs: T0_MS,
        },
      },
    });
    renderCards();

    act(() => {
      clusterFor("proj-a")
        .querySelector<HTMLButtonElement>('[data-slot="constellation-core"]')!
        .click();
    });
    expect(spies.selectThread).not.toHaveBeenCalled();
    expect(spies.inspectSubagent).not.toHaveBeenCalled();
    expect(inspector().dataset.selection).toBe("thread:alpha-run");
    expect(useCockpitStore.getState().draftsByThreadId["alpha-run"]?.text).toBe("keep this draft");

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-seat-key="seat-codex"]')!.click();
    });
    expect(spies.selectThread).not.toHaveBeenCalled();
    expect(spies.inspectSubagent).not.toHaveBeenCalled();
    expect(inspector().dataset.selection).toBe("seat:alpha-run/seat-codex");

    act(() => exactButton(inspector(), "Inspect")!.click());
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

  it("bridges colliding seats and selects the collision banner in the shared inspector without hidden opening", () => {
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
    expect(spies.selectThread).not.toHaveBeenCalled();
    expect(spies.setActiveLens).not.toHaveBeenCalled();
    expect(inspector().dataset.selection).toBe("path:alpha-run:src/app.ts");
    expect(inspector().textContent).toContain("Shared edit path");
  });

  it("routes a waiting mark's Review request action from the inspector without a bottom attention dock", () => {
    seed();
    const spies = spyStore();
    render();

    expect(container.querySelector('[data-slot="constellation-attention"]')).toBeNull();
    expect(container.querySelector('[data-slot="constellation-launcher"]')).toBeNull();
    act(() => mark("thread:beta-ask").click());
    act(() => exactButton(inspector(), "Review request")!.click());
    expect(spies.jumpToAttention).toHaveBeenCalledWith(
      "beta-ask",
      expect.objectContaining({ requestId: "req-1" }),
    );
  });

  it("describes an unavailable DeepSeek balance without inventing a quota", async () => {
    seed({
      providers: [
        makeProvider({ driver: "deepseek", instanceId: "deepseek", displayName: "DeepSeek" }),
      ],
    });
    render();
    const ring = container.querySelector('[data-slot="constellation-provider-ring"]')!;
    expect(ring.getAttribute("aria-label")).toContain("Balance unavailable");
    expect(ring.textContent).toContain("Balance unavailable");
    try {
      await act(async () => setLanguage("sr-Cyrl"));
      expect(ring.getAttribute("aria-label")).toContain("Стање није доступно");
    } finally {
      await act(async () => setLanguage("en"));
    }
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
    // Remaining fuel: 92% used reads as 8% left on two lit cells.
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
    // The +N mark opens the exact omitted live seats first; picking one draws it on the map.
    const drawn = new Set(seatMarks());
    const expectedOmitted = 40 - drawn.size;
    act(() => mark("seats:alpha-run").click());
    const rows = () =>
      Array.from(inspector().querySelectorAll<HTMLElement>("[data-seat-row]")).map(
        (row) => row.dataset.seatRow,
      );
    expect(rows()).toHaveLength(expectedOmitted);
    expect(rows().every((taskId) => !drawn.has(`seat:${taskId}`))).toBe(true);
    const showDrawn = inspector().querySelector<HTMLButtonElement>(
      '[data-slot="constellation-toggle-drawn-seats"]',
    )!;
    act(() => showDrawn.click());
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

  it("fits the instrument full-bleed to the field track with scoped, loop-free styles", () => {
    const rule = (css: string, selector: string) =>
      css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    const field = rule(CONSTELLATION_CSS, '.syn-const-body[data-mode="holo"] .syn-const-field');
    expect(field).toContain("display: flex");
    expect(field).toContain("overflow: hidden");
    expect(field).toContain("padding: 0");
    // The project filter wraps; no scrollbar ever sits over the controls.
    expect(rule(CONSTELLATION_CSS, ".syn-const-projects")).toContain("flex-wrap: wrap");
    expect(CONSTELLATION_CSS).not.toMatch(/overflow-x:\s*auto|scrollbar-width/u);
    const plot = rule(ORBIT_CSS, ".syn-orbit-plot");
    expect(plot).toContain("aspect-ratio: 1000 / 740");
    expect(plot).toContain("background-color: transparent");
    expect(plot).toContain("box-shadow: none");
    expect(rule(ORBIT_CSS, ".syn-orbit-stage")).toContain("background-color: var(--orbit-ink)");
    expect(rule(ORBIT_CSS, ".syn-const-root:has(.syn-orbit-stage)")).toContain(
      "background-image: none",
    );
    expect(ORBIT_CSS).not.toContain("mask-image:");
    expect(ORBIT_CSS).not.toMatch(/@keyframes|infinite|backdrop-filter/u);
    expect(ORBIT_CSS).toContain("@media (forced-colors: active)");
    expect(ORBIT_CSS).toContain("@media (prefers-reduced-motion: reduce)");

    seed();
    render();
    const body = container.querySelector<HTMLElement>('[data-slot="constellation-body"]')!;
    expect(body.dataset.mode).toBe("holo");
    const legend = body.querySelector('[data-slot="constellation-radar-legend"]')!;
    expect(legend.closest(".syn-const-field")).not.toBeNull();
    expect(body.querySelector(".syn-const-dock-row")).toBeNull();
    // The inspector leads the rail, above pulse and provider pools.
    const hud = body.querySelector<HTMLElement>('[data-slot="constellation-hud"]')!;
    expect(hud.firstElementChild?.getAttribute("data-slot")).toBe("constellation-inspector");
  });

  it("keeps the full-height field and right rail in two grid tracks without bottom docks", () => {
    const rule = (selector: string) =>
      CONSTELLATION_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(CONSTELLATION_CSS).not.toContain("260px");
    expect(rule(".syn-const-body")).toContain('grid-template-areas: "field hud"');
    expect(rule(".syn-const-body")).toContain("grid-template-rows: minmax(0, 1fr)");
    expect(rule(".syn-const-field")).toContain("grid-area: field");
    expect(rule(".syn-const-hud")).toContain("grid-area: hud");
    expect(CONSTELLATION_CSS).not.toMatch(
      /syn-const-dock-row|syn-const-attention|syn-const-launch|syn-const-input/u,
    );
    expect(CONSTELLATION_CSS).not.toMatch(/position:\s*absolute/u);
    expect(CONSTELLATION_CSS).not.toMatch(/@keyframes|infinite|backdrop-filter/u);
  });

  it("docks the field and right rail below the filter bar without launcher or attention stream", () => {
    seed();
    const onStartDraft = render();

    const filterbar = container.querySelector<HTMLElement>('[role="toolbar"]')!;
    const body = filterbar.nextElementSibling as HTMLElement;
    expect(body.dataset.slot).toBe("constellation-body");
    expect(body.querySelector('[data-slot="constellation-hud"]')).not.toBeNull();
    expect(body.querySelector('[data-slot="constellation-launcher"]')).toBeNull();
    expect(body.querySelector('[data-slot="constellation-attention"]')).toBeNull();
    expect(body.querySelector(".syn-const-dock-row")).toBeNull();
    expect(body.querySelector(".syn-const-dock-layer")).toBeNull();

    act(() => findButtonByText(filterbar, "New thread")!.click());
    expect(onStartDraft).toHaveBeenCalledWith(null);
  });

  it("switches Constellation UI live between English and Serbian Cyrillic while preserving user data", async () => {
    seed();
    spyStore();
    render();

    try {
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

      // OrbitInspector overview, waiting review action, and shared edit path detail translate verbatim.
      expect(inspector().textContent).toContain("Преглед Флоте");
      expect(inspector().textContent).toContain("2 пројекта · 3 нити · 2 места");
      act(() => mark("thread:beta-ask").click());
      expect(exactButton(inspector(), "Прегледај захтев")).toBeDefined();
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

      // Switching back to English restores original copy across all mounted surfaces.
      await act(async () => setLanguage("en"));
      expect(findButtonByText(container, "HOLO")).toBeDefined();
      expect(findButtonByText(container, "CARDS")).toBeDefined();
      act(() => findButtonByText(container, "HOLO")!.click());
      act(() => mark("thread:beta-ask").click());
      expect(exactButton(inspector(), "Review request")).toBeDefined();
    } finally {
      await act(async () => setLanguage("en"));
    }
  });

  it("groups Cards seats by their actual threads, makes thread overflow navigable, and preserves selection across Holo and Cards", () => {
    const sideThreads = Array.from({ length: 6 }, (_, index) =>
      makeNavThread(`alpha-extra-${index}`, "proj-a", { title: `Alpha extra ${index}` }),
    );
    const seatOnSide = makeTelemetryEntry({
      key: "seat-side",
      subagentId: "seat-side",
      owningThreadId: "alpha-side",
      title: "Side worker",
    });
    seed({
      threads: [alphaRun, alphaSide, ...sideThreads, betaAsk],
      telemetry: [seatClaude, seatOnSide],
    });
    const spies = spyStore();
    render();

    // Select a seat in Holo, switch Holo -> Cards -> Holo: selection and inspector survive.
    act(() => mark("seat:alpha-side/seat-side").click());
    expect(inspector().dataset.selection).toBe("seat:alpha-side/seat-side");
    chooseMode("CARDS");
    expect(inspector().dataset.selection).toBe("seat:alpha-side/seat-side");

    const alpha = clusterFor("proj-a");
    const groups = Array.from(
      alpha.querySelectorAll<HTMLElement>('[data-slot="constellation-thread-group"]'),
    );
    expect(groups.map((el) => el.dataset.threadId)).toEqual(["alpha-run", "alpha-side"]);
    // Each thread group renders only its own seat, never cross-attaching seats.
    expect(groups[0]!.querySelector('[data-seat-key="seat-claude"]')).not.toBeNull();
    expect(groups[0]!.querySelector('[data-seat-key="seat-side"]')).toBeNull();
    expect(groups[1]!.querySelector('[data-seat-key="seat-side"]')).not.toBeNull();
    expect(groups[1]!.querySelector('[data-seat-key="seat-claude"]')).toBeNull();
    expect(
      groups[1]!
        .querySelector<HTMLButtonElement>('[data-seat-key="seat-side"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Thread overflow button in Cards expands omitted threads and updates inspector without opening Synapse.
    const moreThreads = alpha.querySelector<HTMLButtonElement>(
      '[data-slot="constellation-more-threads"]',
    )!;
    expect(moreThreads.getAttribute("aria-expanded")).toBe("false");
    act(() => moreThreads.click());
    expect(moreThreads.getAttribute("aria-expanded")).toBe("true");
    expect(inspector().dataset.selection).toBe("threads:proj-a");
    expect(spies.selectThread).not.toHaveBeenCalled();

    chooseMode("HOLO");
    expect(inspector().dataset.selection).toBe("threads:proj-a");
  });

  it("lands a selected seat filament at its owner under desktop scaling", () => {
    seed();
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1100);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(740);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const port = this.getAttribute("data-slot") === "constellation-owner-filament";
      return { top: port ? 150 : 100, height: port ? 2 : 370 } as DOMRect;
    });
    render();
    act(() => mark("seat:alpha-run/seat-codex").click());
    expect(container.querySelector("[data-orbit-exit-y]")?.getAttribute("data-orbit-exit-y")).toBe(
      "102",
    );
  });

  it("preserves selection and HUD scroll across Activity hide/reveal and theme changes while telemetry arrives", () => {
    seed();
    const renderActivity = (visible: boolean) =>
      act(() =>
        root.render(
          <Activity mode={visible ? "visible" : "hidden"}>
            <ConstellationView onStartDraft={vi.fn()} />
          </Activity>,
        ),
      );

    renderActivity(true);
    act(() => mark("seat:alpha-run/seat-codex").click());
    const hud = container.querySelector<HTMLElement>('[data-slot="constellation-hud"]')!;
    hud.scrollTop = 180;
    act(() => hud.dispatchEvent(new Event("scroll")));

    // Hide the lens, mutate theme and telemetry while hidden, then reveal.
    renderActivity(false);
    hud.scrollTop = 0;
    document.documentElement.setAttribute("data-theme", "obsidian");
    act(() =>
      seed({
        telemetry: [seatClaude, { ...seatCodex, currentActivityLabel: "Checking tests" }],
      }),
    );

    try {
      renderActivity(true);
      expect(inspector().dataset.selection).toBe("seat:alpha-run/seat-codex");
      expect(
        container.querySelector<HTMLElement>('[data-slot="constellation-hud"]')?.scrollTop,
      ).toBe(180);
    } finally {
      document.documentElement.removeAttribute("data-theme");
    }
  });

  it("names detour completion and filter events and offers reveal owner or completed wave without altering live totals", () => {
    const runningSeat = makeTelemetryEntry({
      key: "seat-finish",
      subagentId: "seat-finish",
      owningThreadId: "alpha-run",
      waveId: "run-a:wave-0",
      title: "Verifier",
      phase: "tool_running",
    });
    seed({ threads: [alphaRun, betaAsk], telemetry: [seatClaude, runningSeat] });
    const spies = spyStore();
    render();

    act(() => mark("seat:alpha-run/seat-finish").click());
    expect(inspector().dataset.selection).toBe("seat:alpha-run/seat-finish");

    // Seat completes during a detour.
    act(() =>
      seed({
        threads: [alphaRun, betaAsk],
        telemetry: [
          seatClaude,
          {
            ...runningSeat,
            phase: "completed",
            completedAtMs: T0_MS + 10_000,
          },
        ],
      }),
    );
    expect(
      inspector().querySelector('[data-slot="constellation-missing-event"]')?.textContent,
    ).toBe("Seat completed");
    expect(spies.selectThread).not.toHaveBeenCalled();

    const metric = (label: string) =>
      [...container.querySelectorAll('[data-slot="constellation-hud"] dt')].find(
        (dt) => dt.textContent === label,
      )?.nextElementSibling?.textContent;
    expect(metric("Active seats")).toBe("1");

    // Revealing the completed wave shows completed evidence while live totals stay at 1.
    act(() => exactButton(inspector(), "Review completed wave")!.click());
    expect(container.querySelector('[data-slot="constellation-review"]')).not.toBeNull();
    expect(metric("Active seats")).toBe("1");
    expect(inspector().dataset.selection).toBe("seat:alpha-run/seat-finish");

    // Leaving review and filtering to Beta names the project-filter detour and offers Show all projects.
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-slot="constellation-leave-review"]')!
        .click(),
    );
    act(() => exactButton(inspector(), "Reveal owner")!.click());
    expect(inspector().dataset.selection).toBe("thread:alpha-run");
    act(() => findButtonByText(container, "Beta")!.click());
    expect(
      inspector().querySelector('[data-slot="constellation-missing-event"]')?.textContent,
    ).toBe("Outside project filter");
    act(() => exactButton(inspector(), "Show all projects")!.click());
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();
    expect(inspector().dataset.selection).toBe("thread:alpha-run");
  });

  it("supports keyboard-only selection and overflow across sparse (3 projects/1 agent) and dense (20 projects/100 agents) fleets", () => {
    const gamma = makeProject({ id: "proj-c", title: "Gamma", workspaceRoot: "/repo/gamma" });
    const gammaRun = makeNavThread("gamma-run", "proj-c", {
      title: "Gamma mission",
      status: "running",
      activityRunStatus: "running",
      activeRunId: "run-g",
    });
    useCockpitStore.setState({
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-a": ALPHA, "proj-b": BETA, "proj-c": gamma },
        threadsById: {
          "alpha-run": alphaRun,
          "beta-ask": betaAsk,
          "gamma-run": gammaRun,
        },
      },
      subagentTelemetryByKey: { "seat-claude": seatClaude },
      providers: [CLAUDE],
    });
    render();
    expect(container.querySelectorAll('[data-kind="project"]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-kind="seat"]')).toHaveLength(1);
    act(() => mark("project:proj-a").focus());
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect((document.activeElement as HTMLElement).dataset.orbitId).toBe("thread:alpha-run");

    // Dense 20 projects / 100 agents with keyboard navigation and overflow selection.
    const denseProjects = Array.from({ length: 20 }, (_, i) =>
      makeProject({ id: `dp-${String(i).padStart(2, "0")}`, title: `Proj ${i}` }),
    );
    const denseThreads = denseProjects.map((project) =>
      makeNavThread(`${project.id}-t`, project.id, {
        title: `${project.title} thread`,
        status: "running",
        activityRunStatus: "running",
        activeRunId: `run-${project.id}`,
      }),
    );
    const denseTelemetry = Array.from({ length: 100 }, (_, i) =>
      makeTelemetryEntry({
        key: `ds-${String(i).padStart(3, "0")}`,
        subagentId: `ds-${String(i).padStart(3, "0")}`,
        owningThreadId: denseThreads[i < 60 ? 0 : 1 + (i % 19)]!.id,
        phase: "tool_running",
      }),
    );
    act(() =>
      useCockpitStore.setState({
        shell: {
          ...createInitialShellState(),
          projectsById: Object.fromEntries(denseProjects.map((p) => [p.id, p])),
          threadsById: Object.fromEntries(denseThreads.map((thread) => [thread.id, thread])),
        },
        subagentTelemetryByKey: Object.fromEntries(
          denseTelemetry.map((entry) => [entry.key, entry]),
        ),
        providers: [CLAUDE],
      }),
    );
    render();
    const overflowBadge = container.querySelector<HTMLButtonElement>('[data-kind="seats"]')!;
    expect(overflowBadge).not.toBeNull();
    act(() => overflowBadge.focus());
    act(() => overflowBadge.click());
    expect(
      inspector().querySelectorAll('[data-slot="constellation-omitted-seats"] [data-seat-row]')
        .length,
    ).toBeGreaterThan(0);
  });

  it("shows unresolved ownership in Cards and Holo overview without drawing a route or assigning a pane", () => {
    const orphan = makeTelemetryEntry({
      key: "orphan-seat",
      subagentId: "orphan-seat",
      owningThreadId: "missing-root-thread",
      title: "Unowned worker",
    });
    seed({ telemetry: [seatClaude, orphan] });
    render();
    expect(inspector().querySelector('[data-slot="constellation-unowned-gap"]')).not.toBeNull();
    act(() => inspector().querySelector<HTMLButtonElement>("[data-unowned-row]")!.click());
    expect(inspector().dataset.selection).toBe("unowned:missing-root-thread/orphan-seat");
    expect(container.querySelector("[data-orbit-bracket]")).toBeNull();

    chooseMode("CARDS");
    const unownedCard = container.querySelector<HTMLElement>(
      '[data-slot="constellation-unowned"]',
    )!;
    expect(unownedCard).not.toBeNull();
    expect(unownedCard.querySelector('[data-slot="constellation-tentacles"]')).toBeNull();
    expect(inspector().dataset.selection).toBe("unowned:missing-root-thread/orphan-seat");
  });
});
