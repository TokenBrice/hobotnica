import type {
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireServerSettings,
  WireSubagentTelemetryEntry,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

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
  makeProvider,
  makeTelemetryEntry,
  refsResult,
  setNativeValue,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { ConstellationView } from "./ConstellationView.tsx";

const LATER = "2026-11-28T08:00:00.000Z";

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

function setSelectValue(select: HTMLSelectElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("ConstellationView", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  function render(onStartDraft = vi.fn()) {
    act(() => root.render(<ConstellationView onStartDraft={onStartDraft} />));
    return onStartDraft;
  }

  const clusterFor = (projectId: string) =>
    container.querySelector<HTMLElement>(
      `[data-slot="constellation-cluster"][data-project-id="${projectId}"]`,
    )!;

  it("renders one cluster per project with its featured mission, worktree, and PR", () => {
    seed();
    render();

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
    render();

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

  it("caps satellites and keeps the overflow slot in the tentacle geometry", () => {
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
    render();

    const alpha = clusterFor("proj-a");
    expect(alpha.querySelectorAll("path[data-tentacle-seat]")).toHaveLength(6);
    // Seven 64px slots with 10px gaps: six seats plus the overflow slot.
    expect(
      alpha.querySelector('svg[data-slot="constellation-tentacles"]')?.getAttribute("height"),
    ).toBe(String(7 * 74 - 10));
    act(() => findButtonByText(alpha, "+1 more seats")!.click());
    expect(spies.inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "seat-6", owningThreadId: "alpha-run" }),
    );
  });

  it("opens Synapse on the mission when a core card or satellite is clicked", () => {
    seed();
    const spies = spyStore();
    render();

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
    render();

    const alpha = clusterFor("proj-a");
    expect(alpha.dataset.collision).toBe("true");
    expect(alpha.querySelectorAll('[data-slot="collision-arc"]')).toHaveLength(1);
    expect(
      [...alpha.querySelectorAll<HTMLElement>('[data-colliding="true"]')].map(
        (el) => el.dataset.seatKey,
      ),
    ).toEqual(["seat-claude", "seat-codex"]);
    const banner = alpha.querySelector<HTMLButtonElement>('[data-slot="constellation-collision"]')!;
    expect(banner.textContent).toContain("FILE COLLISION · src/app.ts");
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
    expect(rings[0]!.querySelector(".syn-const-ring-fill")?.getAttribute("stroke-dasharray")).toBe(
      `${(2 * Math.PI * 14 * 8) / 100} ${2 * Math.PI * 14}`,
    );

    act(() => rings[0]!.click());
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("grid");
  });

  it("filters clusters by project chip and settled scope", () => {
    seed();
    render();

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

  it("shows an empty state with Add Project and New Mission when nothing is live", () => {
    seed({ threads: [betaDone], telemetry: [], projects: false });
    const spies = spyStore();
    const onStartDraft = render();

    const empty = container.querySelector<HTMLElement>('[data-slot="constellation-empty"]')!;
    expect(empty.textContent).toContain("No projects in orbit");
    expect(container.querySelector('[data-slot="constellation-cluster"]')).toBeNull();

    act(() => findButtonByText(empty, "Add Project")!.click());
    expect(spies.openAddProjectModal).toHaveBeenCalledTimes(1);
    act(() => findButtonByText(empty, "New Mission")!.click());
    expect(onStartDraft).toHaveBeenCalledWith(null);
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

  it("docks the HUD and launcher below the filter bar", () => {
    seed();
    render();

    const filterbar = container.querySelector('[role="toolbar"]')!;
    const body = filterbar.nextElementSibling as HTMLElement;
    expect(body.dataset.slot).toBe("constellation-body");
    expect(body.querySelector('[data-slot="constellation-hud"]')).not.toBeNull();
    expect(body.querySelector('[data-slot="constellation-launcher"]')).not.toBeNull();
    expect(body.querySelector('[data-slot="constellation-attention"]')).not.toBeNull();
  });
});
