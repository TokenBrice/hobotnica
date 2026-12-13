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

const CONSTELLATION_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-constellation.css"),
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

const RADAR_INTERCARDINALS = [45, 135, 225, 315];
// 9px mono with 0.1em tracking; a generous advance so the overlap check errs toward failing.
const RADAR_CHAR_W = 6.4;

function angularDistance(a: number, b: number): number {
  const delta = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(delta, 360 - delta);
}

interface LabelBox {
  readonly text: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

function labelBox(text: SVGTextElement): LabelBox {
  const x = Number(text.getAttribute("x"));
  const y = Number(text.getAttribute("y"));
  const width = (text.textContent ?? "").length * RADAR_CHAR_W;
  const anchor = text.getAttribute("text-anchor") ?? "start";
  const left = anchor === "end" ? x - width : anchor === "middle" ? x - width / 2 : x;
  return { text: text.textContent ?? "", left, right: left + width, top: y - 8, bottom: y + 2 };
}

function overlaps(a: LabelBox, b: LabelBox): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Every reticle clears every repo and file label, and every outer label sits inside the viewBox. */
function expectRadarLabelsClear(svg: Element): ReadonlyArray<string> {
  const [minX, minY, width, height] = svg.getAttribute("viewBox")!.split(" ").map(Number);
  const anchored = Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-angle]"));
  const angles = anchored.map((node) => Number(node.dataset.orbitAngle));
  const shown = Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-reticle]")).map((node) =>
    Number(node.dataset.orbitReticle),
  );
  for (const degrees of RADAR_INTERCARDINALS) {
    const crowded = angles.some((angle) => angularDistance(angle, degrees) < 18);
    expect(shown.includes(degrees)).toBe(!crowded);
  }
  const reticleBoxes = Array.from(
    svg.querySelectorAll<SVGTextElement>(".syn-orbit-reticle-label"),
  ).map(labelBox);
  const nodeBoxes = anchored.map((node) =>
    labelBox(node.querySelector<SVGTextElement>(".syn-orbit-node-label")!),
  );
  for (const box of [...reticleBoxes, ...nodeBoxes]) {
    expect(box.left).toBeGreaterThanOrEqual(minX!);
    expect(box.right).toBeLessThanOrEqual(minX! + width!);
    expect(box.top).toBeGreaterThanOrEqual(minY!);
    expect(box.bottom).toBeLessThanOrEqual(minY! + height!);
  }
  for (const reticle of reticleBoxes) {
    for (const node of nodeBoxes) expect(overlaps(reticle, node)).toBe(false);
  }
  return reticleBoxes.map((box) => box.text);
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
    render();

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
    render();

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

  it("switches to a deterministic orbital radar with rings, reticles, fibers and nodes", () => {
    seed();
    const spies = spyStore();
    render();

    const mode = container.querySelector<HTMLElement>('[data-slot="constellation-mode"]')!;
    expect(
      Array.from(mode.querySelectorAll<HTMLButtonElement>("button")).map((button) => [
        button.textContent,
        button.getAttribute("aria-pressed"),
      ]),
    ).toEqual([
      ["GRID", "true"],
      ["ORBITAL RADAR", "false"],
    ]);
    act(() => findButtonByText(mode, "ORBITAL RADAR")!.click());
    expect(container.querySelector('[data-slot="constellation-cluster"]')).toBeNull();

    const radar = container.querySelector<HTMLElement>('[data-slot="constellation-radar"]')!;
    const svg = radar.querySelector("svg.syn-orbit")!;
    // 24 units of headroom above and below the ring keep top and bottom labels unclipped.
    expect(svg.getAttribute("viewBox")).toBe("0 -24 760 528");
    expect(
      Array.from(svg.querySelectorAll<SVGCircleElement>("circle[data-orbit-ring]")).map((ring) => [
        ring.dataset.orbitRing,
        ring.getAttribute("r"),
      ]),
    ).toEqual([
      ["inner", "84"],
      ["mid", "148"],
      ["outer", "210"],
    ]);
    // The ring legend is an HTML bar under the SVG, inside the field track, not inside the rings.
    const legend = radar.querySelector<HTMLElement>('[data-slot="constellation-radar-legend"]')!;
    expect(legend.parentElement).toBe(radar);
    expect(svg.compareDocumentPosition(legend) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      Array.from(legend.querySelectorAll("[data-orbit-legend]")).map(
        (swatch) => swatch.parentElement?.textContent,
      ),
    ).toEqual(["INNER: ACTIVE SEATS", "MID: WORKTREES & MISSIONS", "OUTER: REPOS & SHARED FILES"]);
    expect(svg.textContent).not.toContain("INNER: ACTIVE SEATS");
    // Sector 0 centres on 022.5°, off the crosshair; its shared file at 044.5° mutes the 045° reticle.
    expect(
      Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-angle]")).map((node) => [
        node.dataset.orbitRepo ?? node.dataset.orbitFile,
        node.dataset.orbitAngle,
      ]),
    ).toEqual([
      ["proj-a", "22.5"],
      ["proj-b", "202.5"],
      ["src/app.ts", "44.5"],
    ]);
    expect(expectRadarLabelsClear(svg)).toEqual(["135°", "225°", "315°"]);
    // The crest sits in the centre and re-tints to the collision posture.
    expect(svg.querySelector('.syn-orbit-crest svg[data-posture="collision"]')).not.toBeNull();

    const seats = Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-seat]"));
    expect(seats.map((seat) => [seat.dataset.orbitSeat, seat.style.color])).toEqual([
      ["seat-claude", "var(--provider-claude)"],
      ["seat-codex", "var(--provider-codex)"],
    ]);
    expect(
      seats.every((seat) =>
        seat
          .querySelector("[data-orbit-fiber]")
          ?.getAttribute("d")
          ?.match(/^M [\d.]+ [\d.]+ C /u),
      ),
    ).toBe(true);
    expect(
      Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-mission]")).map(
        (node) => node.dataset.orbitMission,
      ),
    ).toEqual(["alpha-run", "alpha-side", "beta-ask"]);
    expect(
      Array.from(svg.querySelectorAll<SVGGElement>("[data-orbit-repo]")).map(
        (node) => node.dataset.orbitRepo,
      ),
    ).toEqual(["proj-a", "proj-b"]);
    expect(svg.querySelector('[data-orbit-file="src/app.ts"]')).not.toBeNull();
    const chord = svg.querySelector('[data-orbit-chord="src/app.ts"]')!;
    expect(chord.querySelectorAll("path")).toHaveLength(2);

    const pill = svg.querySelector<SVGGElement>("[data-orbit-collision-pill]")!;
    expect(pill.textContent).toBe("2!");
    expect(pill.getAttribute("role")).toBe("button");
    expect(pill.getAttribute("tabindex")).toBe("0");
    act(() => {
      pill.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(spies.setActiveLens).toHaveBeenLastCalledWith("synapse");
    expect(spies.inspectSubagent).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: "seat-claude" }),
    );

    act(() => {
      seats[1]!
        .querySelector('[data-orbit-node="seat"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(spies.inspectSubagent).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: "seat-codex", owningThreadId: "alpha-run" }),
    );

    act(() => {
      svg
        .querySelector('[data-orbit-mission="beta-ask"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(spies.selectThread).toHaveBeenLastCalledWith("beta-ask");
  });

  it("keeps a lone repo off the top-centre axis and every reticle clear of its labels", () => {
    seed();
    render();
    act(() => findButtonByText(container, "ORBITAL RADAR")!.click());
    const svg = () => container.querySelector("svg.syn-orbit")!;

    // Beta alone: no shared files, so all four intercardinal reticles clear the 022.5° repo.
    act(() => findButtonByText(container, "Beta")!.click());
    const beta = svg().querySelector<SVGGElement>('[data-orbit-repo="proj-b"]')!;
    expect(beta.dataset.orbitAngle).toBe("22.5");
    expect(beta.querySelector(".syn-orbit-repo-label")?.getAttribute("text-anchor")).toBe("start");
    expect(expectRadarLabelsClear(svg())).toEqual(["045°", "135°", "225°", "315°"]);
    expect(svg().textContent).not.toMatch(/000°|090°|180°|270°/u);

    // Alpha alone: its shared file flanks the repo at 044.5°, so only the 045° reticle drops.
    act(() => findButtonByText(container, "Alpha")!.click());
    expect(svg().querySelector<SVGGElement>('[data-orbit-repo="proj-a"]')?.dataset.orbitAngle).toBe(
      "22.5",
    );
    expect(expectRadarLabelsClear(svg())).toEqual(["135°", "225°", "315°"]);
  });

  it("fits the radar to the desktop field track with no scroll, clip or legend overlap", () => {
    const rule = (selector: string) =>
      CONSTELLATION_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    const field = rule('.syn-const-body[data-mode="radar"] .syn-const-field');
    expect(field).toContain("display: flex");
    expect(field).toContain("overflow: hidden");
    const wrap = rule(".syn-orbit-wrap");
    expect(wrap).toContain("flex: 1 1 auto");
    expect(wrap).toContain("flex-direction: column");
    expect(wrap).toContain("min-height: 0");
    expect(wrap).toContain("align-items: center");
    expect(wrap).toContain("justify-content: center");
    const orbit = rule(".syn-orbit");
    for (const declaration of [
      "width: 100%",
      "height: 100%",
      "min-height: 0",
      "max-width: 100%",
      "max-height: 100%",
    ]) {
      expect(orbit).toContain(declaration);
    }
    expect(orbit).not.toContain("aspect-ratio");
    expect(rule(".syn-orbit-legend")).toContain("flex: none");
    // Stacked tracks have no height to meet, so the radar falls back to the viewBox ratio.
    expect(CONSTELLATION_CSS).toContain("aspect-ratio: 760 / 528;");

    seed();
    render();
    act(() => findButtonByText(container, "ORBITAL RADAR")!.click());
    const body = container.querySelector<HTMLElement>('[data-slot="constellation-body"]')!;
    expect(body.dataset.mode).toBe("radar");
    const svg = body.querySelector("svg.syn-orbit")!;
    expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
    // Field and dock are sibling grid tracks, so the legend can never sit under the stream.
    const legend = body.querySelector('[data-slot="constellation-radar-legend"]')!;
    expect(legend.closest(".syn-const-field")).not.toBeNull();
    expect(legend.closest(".syn-const-dock-row")).toBeNull();
  });

  it("lays the orbital radar out identically on every render", () => {
    seed();
    render();
    act(() => findButtonByText(container, "ORBITAL RADAR")!.click());
    const first = container.querySelector("svg.syn-orbit")!.outerHTML;

    act(() => root.render(<div />));
    render();
    act(() => findButtonByText(container, "ORBITAL RADAR")!.click());
    expect(container.querySelector("svg.syn-orbit")!.outerHTML).toBe(first);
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
});
