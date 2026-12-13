// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireOrchestrationV2ThreadShell,
  WireServerConfig,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Activity, act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../../state/serverConfigReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  findButtonByText,
  flushMicrotasks,
  makeClaudeProvider,
  makeNavThread,
  makePause,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  makeThreadShell,
  setNativeValue,
  T0,
  T0_MS,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import {
  getActiveProviderSettingsTarget,
  clearProviderSettingsTarget,
} from "../providerSettingsTarget.ts";
import { NeuralGridView, type NeuralGridViewProps } from "./NeuralGridView.tsx";

const REVIEW_COUNCIL: WireTeamRoster = {
  id: "review-council",
  name: "Review Council",
  keywords: ["review council", "audit sweep"],
  maxParallel: 2,
  seats: [
    {
      id: "seat-1",
      label: "critic",
      target: {
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      runtimeMode: "full-access",
      isolation: "worktree",
    },
    {
      id: "seat-2",
      label: "planner",
      count: 2,
      target: { providerInstanceId: "claudeAgent" },
      interactionMode: "plan",
    },
  ],
};

const SECURITY_SWEEP: WireTeamRoster = {
  id: "security-sweep",
  name: "Security Sweep",
  keywords: ["security sweep"],
  seats: [{ id: "seat-1" }],
};

const REPO_AUDIT: WireTeamRoster = {
  id: "repo-audit",
  name: "Repo Audit",
  keywords: ["repo audit"],
  seats: [{ id: "seat-1", label: "auditor", target: { providerInstanceId: "codex" } }],
};

const GRID_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-grid.css"),
  "utf8",
);

/** Stroke colours of the lit segments on one dial track. */
function litTrackStrokes(dial: Element, track: "primary" | "secondary"): ReadonlyArray<string> {
  return Array.from(dial.querySelectorAll(`[data-track="${track}"] path`))
    .filter((segment) => segment.getAttribute("stroke-opacity") === "1")
    .map((segment) => segment.getAttribute("stroke") ?? "");
}

function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    quotaFailoverMode: "cross-provider",
    defaultModelSelection: { instanceId: "codex", model: "gpt-6.2-astra" },
    quotaFailoverChain: [{ instanceId: "claudeAgent", model: "claude-opus-4-6" }],
    teamRosters: [],
    waylandPresence: true,
    ...overrides,
  } as unknown as WireServerSettings;
}

function seedStore(settings: WireServerSettings) {
  const updateSettings = vi.fn(async (input: { readonly patch: Partial<WireServerSettings> }) => {
    const next = { ...useCockpitStore.getState().settings!, ...input.patch };
    useCockpitStore.setState({ settings: next });
    return next;
  });
  useCockpitStore.setState({ settings, updateSettings: updateSettings as never });
  return updateSettings;
}

function seedThreads(
  threads: ReadonlyArray<WireOrchestrationV2ThreadShell>,
  projects = [makeProject(), makeProject({ id: "proj-2", title: "Ville" })],
) {
  useCockpitStore.setState((state) => ({
    shell: {
      ...state.shell,
      threadsById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
      projectsById: Object.fromEntries(projects.map((project) => [project.id, project])),
    },
  }));
}

function chooseScope(container: HTMLElement, value: string) {
  const select = container.querySelector<HTMLSelectElement>("[data-grid-scope]")!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("NeuralGridView", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const render = (props: NeuralGridViewProps = {}) =>
    act(() => {
      root.render(<NeuralGridView {...props} />);
    });
  const port = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-provider-card="${id}"]`)!;
  const inspector = () => container.querySelector<HTMLElement>("[data-grid-inspector]")!;
  const click = (element: Element | null | undefined) =>
    act(() => (element as HTMLElement).click());
  const preview = () => click(container.querySelector('[data-grid-mode-toggle="preview"]'));

  it("routes the actual instance to Diagnostics and the correct Settings section without saving", () => {
    const save = seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    const exhausted = makeProvider({
      instanceId: "work-codex",
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "7d", kind: "weekly", label: "Weekly", usedPercent: 100 }],
      },
    });
    useCockpitStore.setState({
      providers: [makeProvider(), exhausted],
      connectionState: "connected",
    });
    render();
    try {
      click(port("work-codex"));
      click(inspector().querySelector("[data-show-diagnostics]"));
      expect(container.querySelector("details[data-grid-diagnostics]")?.hasAttribute("open")).toBe(
        true,
      );
      expect(document.activeElement?.getAttribute("data-diag-nav-instance")).toBe("work-codex");
      expect(document.activeElement?.getAttribute("data-diag-nav")).toBe("limits");
      click(inspector().querySelector("[data-open-provider-settings]"));
      expect(getActiveProviderSettingsTarget()).toMatchObject({
        instanceId: "work-codex",
        section: "limits",
      });
      act(() => {
        useCockpitStore.setState({ settingsModalOpen: false });
      });
      click(port("codex"));
      click(inspector().querySelector("[data-open-provider-settings]"));
      expect(getActiveProviderSettingsTarget()).toMatchObject({
        instanceId: "codex",
        section: "connections",
      });
      expect(save).not.toHaveBeenCalled();
    } finally {
      clearProviderSettingsTarget();
    }
  });

  it("prioritizes account health over cached readings and routes repair to Connections", () => {
    const cache = {
      checkedAt: T0,
      windows: [
        { id: "5h", kind: "session" as const, label: "5h", usedPercent: 100 },
        { id: "7d", kind: "weekly" as const, label: "Weekly", usedPercent: 42 },
      ],
    };
    const providers = [
      makeProvider({ usageLimits: cache, auth: { status: "unauthenticated" } }),
      makeProvider({
        instanceId: "broken",
        availability: "unavailable",
        unavailableReason: "CLI missing",
        usageLimits: cache,
      }),
    ];
    seedStore(makeSettings());
    useCockpitStore.setState({ providers });
    render();
    try {
      for (const [id, ring] of [
        ["codex", "auth"],
        ["broken", "off"],
      ] as const) {
        const tile = port(id);
        expect(tile.querySelector("[data-quota-ring]")?.getAttribute("data-quota-ring")).toBe(ring);
        expect(tile.textContent).not.toContain("%");
        expect(tile.querySelector("[data-quota-secondary]")).toBeNull();
        expect(tile.hasAttribute("data-quota-exhausted")).toBe(false);
        click(tile);
        click(inspector().querySelector("[data-open-provider-settings]"));
        expect(getActiveProviderSettingsTarget()).toMatchObject({
          instanceId: id,
          section: "connections",
        });
        act(() => {
          useCockpitStore.setState({ settingsModalOpen: false });
        });
      }
    } finally {
      clearProviderSettingsTarget();
    }
  });

  it("includes the provider default in a mixed Antigravity plan and names only the limiting family", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0_MS);
    try {
      const id = "antigravity";
      const ag = makeProvider({
        driver: id,
        instanceId: id,
        models: [],
        dashboardUsageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini weekly",
              kind: "weekly",
              usedPercent: 100,
              windowDurationMins: 10080,
            },
            {
              id: "third-party-weekly",
              label: "Claude/GPT weekly",
              kind: "weekly",
              usedPercent: 50,
              windowDurationMins: 10080,
            },
          ],
        },
      });
      seedStore(
        makeSettings({
          teamRosters: [
            {
              ...REVIEW_COUNCIL,
              seats: [
                { id: "explicit", target: { providerInstanceId: id, model: "claude-opus" } },
                { id: "provider-default", target: { providerInstanceId: id } },
              ],
            },
          ],
        }),
      );
      useCockpitStore.setState({ providers: [ag], connectionState: "connected" });
      render();
      preview();
      expect(port(id).dataset.modelFamily).toBe("Gemini");
      expect(port(id).hasAttribute("data-quota-exhausted")).toBe(true);
      expect(inspector().querySelector("[data-quota-family]")?.textContent).not.toContain(
        "claude-opus",
      );
      expect(inspector().querySelector("[data-quota-family]")?.textContent).toContain(
        "Provider default",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes roster cautions from blockers and keeps probe and model warnings for each account", () => {
    const providers = ["left", "right"].map((instanceId) =>
      makeProvider({
        instanceId,
        displayName: "Codex",
        usageLimits: {
          checkedAt: T0,
          lastProbeFailed: true,
          windows: [{ id: "7d", label: "Weekly", kind: "weekly", usedPercent: 8 }],
        },
      }),
    );
    seedStore(
      makeSettings({
        teamRosters: [
          {
            ...REVIEW_COUNCIL,
            seats: providers.map((p) => ({
              id: p.instanceId,
              isolation: "shared" as const,
              target: { providerInstanceId: p.instanceId },
            })),
          },
        ],
      }),
    );
    useCockpitStore.setState({
      providers,
      connectionState: "connected",
      modelRefreshErrors: { left: "Refresh interrupted" },
    });
    render();
    preview();
    expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe(
      "Check capacity",
    );
    const warnings = container.querySelector("[data-plan-warnings]")!;
    expect(warnings.querySelectorAll('[data-warning="refresh-failed"]')).toHaveLength(3);
    for (const provider of providers)
      expect(
        warnings.querySelector('[data-show-diagnostics="' + provider.instanceId + '"]'),
      ).not.toBeNull();
    expect(warnings.textContent).toContain("model refresh failed");
  });

  it("lists provider sources vertically with dual-track dials, failover markers and diagnostics", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0_MS);
    const codex = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "5h session",
            usedPercent: 88,
            resetsAt: "2026-11-27T12:10:00.000Z",
          },
        ],
      },
    });
    const claude = makeClaudeProvider();
    const gemini = makeProvider({
      instanceId: "gemini",
      driver: "gemini",
      displayName: "Gemini",
      auth: { status: "unauthenticated" },
    });
    const refreshProviders = vi.fn(async () => [codex, claude, gemini]);
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [gemini, claude, codex], refreshProviders });
    render();

    const ports = Array.from(container.querySelectorAll<HTMLElement>("[data-provider-card]"));
    expect(ports.map((entry) => entry.dataset.providerCard)).toEqual([
      "codex",
      "claudeAgent",
      "gemini",
    ]);
    expect(ports.every((entry) => entry.tagName === "BUTTON")).toBe(true);
    expect(container.querySelector("[data-provider-mesh]")?.getAttribute("role")).toBe("group");

    const dial = port("codex").querySelector<HTMLElement>(".syn-mesh-dial")!;
    expect(dial.dataset.quotaRing).toBe("quota");
    expect(dial.dataset.tone).toBe("warn");
    expect(dial.title).toBe("12% of 5h session quota remaining");
    const dialSvg = dial.querySelector("svg")!;
    // Remaining fuel, like the topbar and composer: 88% used reads as 12% left.
    expect(dialSvg.getAttribute("aria-label")).toContain("5h left 12%");
    expect(dialSvg.querySelector('[data-track="primary"]')?.getAttribute("data-lit")).toBe("3");
    expect(litTrackStrokes(dialSvg, "primary")).toEqual(Array(3).fill("var(--status-needs-you)"));
    expect(dialSvg.querySelector('[data-track="secondary"]')).toBeNull();
    expect(port("codex").textContent).toContain("12% left · 5h");
    expect(port("codex").textContent).not.toContain("88%");
    expect(port("codex").textContent).toContain("5H LEFT");

    // The first source is selected by default and inspected beside the routes.
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    expect(inspector().dataset.inspectorKey).toBe("instance:codex");
    expect(inspector().textContent).toContain("CLI OK");
    expect(inspector().textContent).toContain("5h resets in 2h 10m");
    expect(inspector().textContent).toContain("Primary");
    expect(inspector().querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("12");

    expect(
      port("claudeAgent").querySelector<HTMLElement>(".syn-mesh-dial")?.dataset.quotaRing,
    ).toBe("ready");
    expect(port("claudeAgent").textContent).toContain("READY");
    expect(port("claudeAgent").textContent).toContain("Quota unknown");
    click(port("claudeAgent"));
    expect(inspector().textContent).toContain("Failover 1");
    expect(inspector().textContent).toContain(
      "Quota unreported. Check the provider before adding seats.",
    );

    expect(port("gemini").textContent).toContain("Needs Auth · Not authenticated");
    expect(port("gemini").querySelector<HTMLElement>(".syn-mesh-dial")?.dataset.quotaRing).toBe(
      "auth",
    );

    const conduits = container.querySelectorAll("[data-failover-conduit]");
    expect(conduits).toHaveLength(1);
    expect(port("codex").querySelector("[data-failover-conduit]")?.textContent).toContain("on 429");

    const diagnostics = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    expect(diagnostics.open).toBe(false);
    expect(diagnostics.querySelector("[data-diagnostics-issues]")?.textContent).toBe("2 issues");
    await act(async () => {
      findButtonByText(diagnostics, "Refresh All")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });

    click(findButtonByText(diagnostics, "Configure Providers"));
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsModalTab).toBe("providers");
  });

  it("shows an informative empty source list while no providers are reported", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [], connectionState: "connecting" });
    render();

    expect(container.querySelector("[data-provider-card]")).toBeNull();
    const empty = container.querySelector("[data-provider-mesh-empty]");
    expect(empty?.textContent).toContain("Scanning local CLIs");
    expect(inspector()).toBeNull();
  });

  it("maps real roots and seats to providers, attributing by instance first and never double counting", () => {
    seedStore(makeSettings());
    const openBeside = vi.fn();
    const selectThread = vi.fn();
    useCockpitStore.setState({
      selectThread,
      providers: [
        makeProvider(),
        makeClaudeProvider(),
        makeProvider({ instanceId: "gemini", driver: "gemini", displayName: "Gemini" }),
        makeProvider({ instanceId: "gemini-work", driver: "gemini", displayName: "Gemini Work" }),
      ],
      subagentTelemetryByKey: {
        a: makeTelemetryEntry({
          key: "a",
          subagentId: "a",
          owningThreadId: "root-a",
          title: "Geometry",
        }),
        b: makeTelemetryEntry({
          key: "b",
          subagentId: "b",
          owningThreadId: "root-a",
          title: "Reviewer",
          providerInstanceId: "claudeAgent",
          providerDriver: "claudeAgent",
        }),
        // Driver-only with one candidate: inferred onto that instance.
        c: makeTelemetryEntry({
          key: "c",
          subagentId: "c",
          owningThreadId: "root-a",
          title: "Driver only",
          providerInstanceId: null,
          providerDriver: "claudeAgent",
        }),
        // Driver-only with two candidates: visible unknown bucket, never both instances.
        d: makeTelemetryEntry({
          key: "d",
          subagentId: "d",
          owningThreadId: "root-b",
          title: "Ambiguous",
          providerInstanceId: null,
          providerDriver: "gemini",
        }),
        // Explicit but unconfigured instance keeps its reported id.
        e: makeTelemetryEntry({
          key: "e",
          subagentId: "e",
          owningThreadId: "root-b",
          title: "Ghost",
          providerInstanceId: "ghost",
          providerDriver: "codex",
        }),
        p: makeTelemetryEntry({
          key: "p",
          subagentId: "p",
          owningThreadId: "root-a",
          title: "Paused seat",
          phase: "interrupted",
          workState: "paused",
          pause: makePause(),
        }),
        done: makeTelemetryEntry({
          key: "done",
          subagentId: "done",
          owningThreadId: "root-a",
          phase: "completed",
          completedAtMs: Date.parse(T0) + 5,
        }),
      },
    });
    seedThreads([
      makeNavThread("root-a", "proj-1", {
        title: "Orbital layout",
        providerInstanceId: "codex",
        activeRunId: "run-a",
        latestRunId: "run-a",
      }),
      makeNavThread("root-b", "proj-2", {
        title: "Portrait cache",
        providerInstanceId: "claudeAgent",
      }),
      makeNavThread("idle", "proj-1", { title: "Idle root" }),
    ]);
    render({ onOpenBeside: openBeside });

    const column = (name: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          `[data-port-column="${name}"] [data-provider-card]`,
        ),
      ).map((entry) => entry.dataset.providerCard);
    // Loaded and unattributed sources get routed rows; idle ones wait in the standby rack.
    expect(column("source")).toEqual(["codex", "claudeAgent", "ghost", "unknown"]);
    expect(column("standby")).toEqual(["gemini", "gemini-work"]);
    expect(container.querySelector("[data-grid-standby]")?.textContent).toContain("Standby2 idle");
    expect(port("gemini").dataset.variant).toBe("tile");
    expect(port("gemini").querySelector(".syn-grid-socket")).toBeNull();
    expect(port("ghost").dataset.sourceKind).toBe("missing");
    expect(port("unknown").textContent).toContain("Attribution unknown");
    const liveCount = (id: string) =>
      port(id).querySelector<HTMLElement>("[data-live-count]")?.dataset.liveCount;
    expect([
      liveCount("codex"),
      liveCount("claudeAgent"),
      liveCount("gemini"),
      liveCount("gemini-work"),
      liveCount("ghost"),
      liveCount("unknown"),
    ]).toEqual(["2", "2", "0", "0", "1", "1"]);
    expect(port("codex").textContent).toContain("1 root · 1 seat · 1 paused");

    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] dd`)?.textContent;
    // Child totals add up to the per-source counts, Unknown included; roots and paused stay apart.
    expect([total("roots"), total("seats"), total("paused"), total("pending")]).toEqual([
      "01",
      "05",
      "01",
      "00",
    ]);
    expect(container.querySelector('[data-grid-total="unreported"]')).toBeNull();
    // Ghost and the ambiguous driver carry two seats no configured provider can claim.
    expect(container.querySelector('[data-grid-total="unattributed"] dd')?.textContent).toBe("02");
    expect(container.querySelector('[data-grid-total="providers"] dd')?.textContent).toBe("02/04");

    const consumers = Array.from(container.querySelectorAll<HTMLElement>("[data-grid-consumer]"));
    expect(consumers.map((entry) => entry.dataset.gridConsumer)).toEqual(["root-a", "root-b"]);
    expect(consumers[0]!.querySelector("[data-share]")?.textContent).toBe("2 of 4 seats · root");
    expect(container.querySelectorAll("[data-route]")).toHaveLength(4);
    expect(
      Array.from(container.querySelectorAll<SVGGElement>("[data-route][data-hot]")).map(
        (route) => route.dataset.route,
      ),
    ).toEqual(["instance:codex>root-a"]);

    expect(
      inspector().querySelector('[data-affected-thread="root-a"] [data-share]')?.textContent,
    ).toBe("2 of 4 seats · root");
    click(inspector().querySelector('[data-open-beside="root-a"]'));
    expect(openBeside).toHaveBeenCalledWith("root-a");
    click(inspector().querySelector('[data-open-thread="root-a"]'));
    expect(selectThread).toHaveBeenCalledWith("root-a");

    // Reverse lookup: a thread lights every provider it uses.
    click(consumers[0]);
    expect(inspector().dataset.gridInspector).toBe("consumer");
    expect(
      Array.from(inspector().querySelectorAll<HTMLElement>("[data-allocation]")).map(
        (row) => row.dataset.allocation,
      ),
    ).toEqual(["instance:codex", "instance:claudeAgent"]);
    expect(
      inspector().querySelector('[data-allocation="instance:claudeAgent"]')?.textContent,
    ).toContain("2 of 4 seats");
    expect(inspector().querySelector('[data-provider-live-seat="c"]')?.textContent).toContain(
      "inferred",
    );
    expect(port("claudeAgent").hasAttribute("data-lit")).toBe(true);
    expect(port("gemini").hasAttribute("data-lit")).toBe(false);

    // Project scope narrows consumers and drops unloaded telemetry owners.
    act(() => {
      const select = container.querySelector<HTMLSelectElement>("[data-grid-scope]")!;
      select.value = "proj-2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-grid-consumer]")).map(
        (entry) => entry.dataset.gridConsumer,
      ),
    ).toEqual(["root-b"]);
    expect(container.textContent).toContain("Ville / Now");
  });

  it("recovers a limited root only after it is explicitly selected, through the server offer", async () => {
    seedStore(makeSettings());
    const getQuotaSwitchOffer = vi.fn().mockResolvedValue({
      expectedRunId: "run-l",
      sourceSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      targets: [{ selection: { instanceId: "codex", model: "gpt-6.2-astra" }, quota: "confirmed" }],
    });
    const switchQuotaAndContinue = vi.fn().mockResolvedValue({ status: "switched" });
    useCockpitStore.setState({
      getQuotaSwitchOffer,
      switchQuotaAndContinue,
      providers: [makeProvider(), makeClaudeProvider()],
    });
    seedThreads([
      makeNavThread("limited", "proj-1", {
        title: "Leaderboard",
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: "run-l",
        usageLimitResetAt: "2026-11-27T12:00:00.000Z",
        settledAt: T0,
      }),
    ]);
    render();

    expect(container.querySelector('[data-grid-total="limited"] dd')?.textContent).toBe("01");
    const consumer = container.querySelector<HTMLElement>('[data-grid-consumer="limited"]')!;
    expect(consumer.hasAttribute("data-limited")).toBe(true);
    expect(port("claudeAgent").textContent).toContain("1 root · 1 limited");
    expect(
      container
        .querySelector('[data-route="instance:claudeAgent>limited"]')
        ?.getAttribute("data-state"),
    ).toBe("limited");
    // The default provider inspector never fetches an offer.
    await flushMicrotasks();
    expect(getQuotaSwitchOffer).not.toHaveBeenCalled();

    await act(async () => {
      consumer.click();
      await vi.dynamicImportSettled();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    const recovery = container.querySelector('[data-grid-recovery="limited"]')!;
    expect(recovery.querySelector("[data-failover-policy]")?.textContent).toContain(
      "order codex → claudeAgent",
    );
    expect(getQuotaSwitchOffer).toHaveBeenCalledWith("limited");
    await act(async () => {
      findButtonByText(recovery, "Switch & Continue with Codex")!.click();
      await Promise.resolve();
    });
    expect(switchQuotaAndContinue).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "limited",
        expectedRunId: "run-l",
        target: { instanceId: "codex", model: "gpt-6.2-astra" },
      }),
    );
    expect(inspector().dataset.inspectorKey).toBe("limited");
  });

  it("drops a vanished limited pick instead of resurrecting its recovery later", async () => {
    seedStore(makeSettings());
    const getQuotaSwitchOffer = vi.fn().mockResolvedValue({
      expectedRunId: "run-l",
      sourceSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      targets: [],
    });
    useCockpitStore.setState({
      getQuotaSwitchOffer,
      providers: [makeProvider(), makeClaudeProvider()],
    });
    const limited = makeNavThread("limited", "proj-1", {
      title: "Leaderboard",
      status: "failed",
      lastErrorClass: "usage_limit",
      latestRunId: "run-l",
      providerInstanceId: "claudeAgent",
      settledAt: T0,
    });
    seedThreads([limited]);
    render();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-grid-consumer="limited"]')!.click();
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[data-grid-recovery="limited"]')).not.toBeNull();

    // The root recovers elsewhere and settles, then hits the limit again.
    act(() => seedThreads([{ ...limited, status: "completed", lastErrorClass: null }]));
    expect(inspector().dataset.gridInspector).toBe("source");
    act(() => seedThreads([limited]));
    expect(inspector().dataset.gridInspector).toBe("source");
    expect(container.querySelector("[data-grid-recovery]")).toBeNull();
  });

  it("keeps requests in other projects reachable and shows children it has not loaded", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      selectedProjectFilterId: "proj-2",
      subagentTelemetryByKey: {
        asks: makeTelemetryEntry({
          key: "asks",
          subagentId: "asks",
          owningThreadId: "root-a",
          pendingActions: [
            {
              kind: "approval",
              summary: "Approve deploy",
              targetThreadId: "asks",
              audience: "operator",
              awaitingSinceMs: Date.parse(T0),
            },
          ],
        }),
      },
    });
    seedThreads([
      makeNavThread("root-a", "proj-1", { title: "Orbital layout" }),
      makeNavThread("root-b", "proj-2", { title: "Portrait cache", activeSubagentCount: 2 }),
    ]);
    render();

    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-grid-consumer]")).map(
        (entry) => entry.dataset.gridConsumer,
      ),
    ).toEqual(["root-b"]);
    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] dd`)?.textContent;
    expect([total("unreported"), total("pending")]).toEqual(["02", "00"]);
    click(container.querySelector('[data-grid-consumer="root-b"]'));
    expect(inspector().querySelector("[data-unreported-seats]")?.textContent).toContain(
      "2 more live seats not loaded yet",
    );

    const elsewhere = container.querySelector<HTMLElement>("[data-grid-pending-elsewhere]")!;
    expect(elsewhere.textContent).toContain("1 request in other projects");
    click(elsewhere);
    expect(container.querySelector<HTMLSelectElement>("[data-grid-scope]")?.value).toBe("");
    expect(total("pending")).toBe("01");
    expect(container.querySelector("[data-grid-pending-elsewhere]")).toBeNull();
  });

  it("opens a nested delegate's seat on its listed root", () => {
    seedStore(makeSettings());
    const spies = { selectThread: vi.fn(), setFleetRailOpen: vi.fn(), inspectSubagent: vi.fn() };
    useCockpitStore.setState({
      ...spies,
      providers: [makeProvider()],
      subagentTelemetryByKey: {
        deep: makeTelemetryEntry({ key: "deep", subagentId: "deep", owningThreadId: "delegate" }),
      },
    });
    seedThreads([
      makeNavThread("root", "proj-1", { title: "Root", activeRunId: "run-r" }),
      makeThreadShell("delegate", {
        projectId: "proj-1",
        lineage: { parentThreadId: "root", relationshipToParent: "subagent", rootThreadId: "root" },
      }),
    ]);
    render();
    click(inspector().querySelector('[data-provider-live-seat="deep"]'));
    expect(spies.selectThread).toHaveBeenCalledWith("root");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("root", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ key: "deep", owningThreadId: "delegate" }),
    );
  });

  it("selects the hand-off provider and reselects when the parent passes a new one", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {
        a: makeTelemetryEntry({ key: "a", subagentId: "a", owningThreadId: "root-a" }),
      },
    });
    render({ initialProviderId: "claudeAgent" });
    expect(port("claudeAgent").getAttribute("aria-pressed")).toBe("true");
    click(port("codex"));
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    render({ initialProviderId: "claudeAgent" });
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    render({ initialProviderId: "codex" });
    render({ initialProviderId: "claudeAgent" });
    expect(port("claudeAgent").getAttribute("aria-pressed")).toBe("true");
  });

  it("arrives in the shared project filter on a fresh hand-off and selects a missing source", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {
        ghost: makeTelemetryEntry({
          key: "ghost",
          subagentId: "ghost",
          owningThreadId: "root-b",
          providerInstanceId: "ghost",
          providerDriver: "codex",
        }),
        a: makeTelemetryEntry({ key: "a", subagentId: "a", owningThreadId: "root-a" }),
      },
    });
    seedThreads([makeNavThread("root-a", "proj-1"), makeNavThread("root-b", "proj-2")]);
    const scope = () => container.querySelector<HTMLSelectElement>("[data-grid-scope]")!.value;
    const setScope = (value: string) =>
      act(() => {
        chooseScope(container, value);
      });
    const pressed = () =>
      container.querySelector<HTMLElement>('[data-port][aria-pressed="true"]')?.dataset
        .providerCard;
    render({ providerRequest: null });
    expect(scope()).toBe("");

    // Filtering in Constellation and then following a provider adopts that filter.
    act(() => useCockpitStore.setState({ selectedProjectFilterId: "proj-2" }));
    render({ providerRequest: { id: "ghost" }, initialProviderId: "ghost" });
    expect(scope()).toBe("proj-2");
    expect(pressed()).toBe("ghost");
    expect(port("ghost").dataset.sourceKind).toBe("missing");

    // A manual scope survives a hand-off that its scope still shows.
    setScope("");
    render({ providerRequest: { id: "codex" }, initialProviderId: "codex" });
    expect([scope(), pressed()]).toEqual(["", "codex"]);

    // The same id in a new request object still counts as a fresh hand-off.
    click(port("claudeAgent"));
    render({ providerRequest: { id: "codex" }, initialProviderId: "codex" });
    expect(pressed()).toBe("codex");

    // A manual scope that hides the handed-off missing source yields to the shared filter.
    setScope("proj-1");
    expect(container.querySelector('[data-provider-card="ghost"]')).toBeNull();
    render({ providerRequest: { id: "ghost" }, initialProviderId: "ghost" });
    expect([scope(), pressed()]).toEqual(["proj-2", "ghost"]);

    // Without a hand-off, a filter change elsewhere moves only an unmodified scope.
    act(() => useCockpitStore.setState({ selectedProjectFilterId: "proj-1" }));
    expect(scope()).toBe("proj-1");
    setScope("");
    act(() => useCockpitStore.setState({ selectedProjectFilterId: "proj-2" }));
    expect(scope()).toBe("");
  });

  it("shows Caelestia on Grok and GLM and retires each window even without a socket update", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    try {
      seedStore(makeSettings());
      const weekly = {
        id: "weekly",
        label: "Weekly",
        kind: "weekly" as const,
        usedPercent: 0,
        resetsAt: new Date(T0_MS + 120_000).toISOString(),
      };
      useCockpitStore.setState({
        connectionState: "connected",
        providers: [
          makeProvider({
            instanceId: "grok",
            driver: "grok",
            displayName: "Grok",
            dashboardUsageLimits: { checkedAt: T0, windows: [weekly] },
          }),
          makeProvider({
            instanceId: "glm-acp",
            driver: "acpRegistry",
            displayName: "GLM",
            dashboardUsageLimits: {
              checkedAt: T0,
              lastProbeFailed: true,
              windows: [
                {
                  id: "five-hour",
                  label: "5h",
                  kind: "session",
                  usedPercent: 12,
                  resetsAt: new Date(T0_MS + 60_000).toISOString(),
                },
                { ...weekly, usedPercent: 66 },
              ],
            },
          }),
        ],
      });
      render();
      expect(port("grok").textContent).toContain("100% left · 7d");
      expect(port("glm-acp").textContent).toContain("34% left · 7d");
      click(port("glm-acp"));
      expect(inspector().textContent).toContain("88% left");
      expect(inspector().textContent).toContain("Caelestia · latest refresh failed");
      act(() => useCockpitStore.setState({ connectionState: "reconnecting" }));
      act(() => vi.advanceTimersByTime(60_000));
      expect(inspector().textContent).not.toContain("88% left");
      expect(inspector().textContent).toContain("34% left");
      expect(inspector().textContent).toContain("reconnecting · Caelestia");
      act(() => vi.advanceTimersByTime(60_000));
      expect(inspector().querySelector("[data-quota-window]")).toBeNull();
      expect(port("grok").textContent).toContain("Quota unknown");
      expect(useCockpitStore.getState().providers[1]?.dashboardUsageLimits?.windows).toHaveLength(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a cash balance, keeps a genuine zero spend and retires today's sample at local midnight", () => {
    vi.useFakeTimers();
    const midnight = new Date(2026, 11, 14).getTime();
    vi.setSystemTime(midnight - 60_000);
    const reading = {
      checkedAt: new Date(midnight - 60_000).toISOString(),
      balance: 34.73,
      currency: "USD",
      since: new Date(midnight - 3_600_000).toISOString(),
      spentToday: 0,
    };
    const deepseek = makeProvider({
      driver: "deepseek",
      instanceId: "deepseek",
      displayName: "DeepSeek",
      dashboardBalance: reading,
    });
    seedStore(
      makeSettings({
        teamRosters: [
          {
            id: "one",
            name: "One",
            keywords: ["one"],
            seats: [{ id: "cash", target: { providerInstanceId: "deepseek" } }],
          },
        ],
      }),
    );
    useCockpitStore.setState({ connectionState: "connected", providers: [deepseek] });
    render();
    expect(port("deepseek").textContent).toContain("$34.73");
    expect(port("deepseek").textContent).toContain("$0.00");
    expect(port("deepseek").querySelector("[data-quota-ring]")).toBeNull();
    expect(inspector().textContent).toContain("Caelestia");
    expect(inspector().textContent).not.toContain("Quota unreported");
    preview();
    expect(inspector().textContent).toContain("$0.00");
    expect(container.querySelector('[data-warning="quota-unknown"]')).toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    expect(inspector().textContent).not.toContain("$0.00");
    expect(port("deepseek").textContent).toContain("$34.73");
    expect(port("deepseek").textContent).not.toContain("$0.00");
    expect(useCockpitStore.getState().providers[0]?.dashboardBalance?.spentToday).toBe(0);
    act(() =>
      useCockpitStore.setState({
        providers: [
          {
            ...deepseek,
            dashboardBalance: {
              ...reading,
              checkedAt: new Date(midnight).toISOString(),
              since: new Date(midnight).toISOString(),
              topUp: true,
              lastProbeFailed: true,
            },
          },
        ],
      }),
    );
    expect(inspector().textContent).toContain("Top-up");
    expect(inspector().textContent).not.toContain("$0.00");
    expect(inspector().textContent).toContain("latest refresh failed");
    act(() => vi.advanceTimersByTime(7 * 86_400_000));
    expect(port("deepseek").textContent).not.toContain("$34.73");
    expect(inspector().textContent).toContain("Balance unavailable");
  });

  it("updates the remaining time by the minute even when the dashboard report is hours old", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 2 * 3_600_000);
    seedStore(makeSettings());
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [
        makeProvider({
          instanceId: "grok",
          driver: "grok",
          dashboardUsageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 0,
                resetsAt: new Date(T0_MS + 3 * 3_600_000).toISOString(),
              },
            ],
          },
        }),
      ],
    });
    render();
    expect(inspector().textContent).toContain("7d resets in 1h");
    act(() => vi.advanceTimersByTime(60_000));
    expect(inspector().textContent).toContain("7d resets in 59m");
  });

  it("keeps the quota check age current with one timer and none while Grid is hidden", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.parse(T0) + 3 * 60_000 + 30_000));
    seedStore(makeSettings());
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ id: "5h", kind: "session", label: "5h session", usedPercent: 10 }],
          },
        }),
      ],
    });
    const freshness = () => container.querySelector("[data-quota-freshness]")?.textContent;
    const show = (mode: "visible" | "hidden") =>
      act(() => {
        root.render(
          <Activity mode={mode}>
            <NeuralGridView />
          </Activity>,
        );
      });
    show("visible");
    expect(freshness()).toBe("Checked 3m ago · provider report");
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(29_000));
    expect(freshness()).toBe("Checked 3m ago · provider report");
    act(() => vi.advanceTimersByTime(1_000));
    expect(freshness()).toBe("Checked 4m ago · provider report");
    expect(vi.getTimerCount()).toBe(1);

    show("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date(Date.parse(T0) + 2 * 3_600_000));
    show("visible");
    expect(freshness()).toBe("Checked 2h ago · provider report");
    expect(vi.getTimerCount()).toBe(1);
    vi.useRealTimers();
  });

  it("aggregates beyond eight consumers by project, collapses other routes and offers a sortable index", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    seedThreads(
      Array.from({ length: 10 }, (_, index) =>
        makeNavThread(`t-${index}`, index < 6 ? "proj-1" : "proj-2", {
          title: `Thread ${String.fromCharCode(74 - index)}`,
          providerInstanceId: index % 2 === 0 ? "codex" : "claudeAgent",
          activeRunId: `run-${index}`,
          pendingOperatorActionCount: index === 3 ? 2 : 0,
        }),
      ),
    );
    render();

    expect(container.querySelector("[data-grid-consumer]")).toBeNull();
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-grid-project]")).map(
        (row) => row.dataset.gridProject,
      ),
    ).toEqual(["proj-1", "proj-2"]);
    expect(
      container.querySelector('[data-route="instance:codex>proj-1"]')?.getAttribute("data-count"),
    ).toBe("3");
    const rows = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-index-row]")).map(
        (row) => row.dataset.indexRow,
      );
    expect(rows()[0]).toBe("t-3");
    click(container.querySelector('[data-index-sort="title"]'));
    expect(rows().slice(0, 2)).toEqual(["t-9", "t-8"]);
    click(container.querySelector('[data-index-row="t-8"] button'));
    expect(inspector().dataset.inspectorKey).toBe("t-8");
    expect(container.querySelector('[data-grid-project="proj-2"]')?.hasAttribute("data-lit")).toBe(
      true,
    );
    click(container.querySelector('[data-grid-project="proj-1"]'));
    expect(inspector().dataset.gridInspector).toBe("project");
    expect(inspector().textContent).toContain("Thread G");
  });

  it("previews a roster's distribution, renders its routes and saves an inline edit", async () => {
    const updateSettings = seedStore(
      makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }),
    );
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    render();
    expect(container.querySelector('[role="tab"]')).toBeNull();
    preview();

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.dataset.rosterTab)).toEqual(["review-council", "security-sweep"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[data-wave-spec-hub="review-council"]')?.textContent).toContain(
      "3 seats · 2 slots",
    );

    const blueprint = container.querySelector('[data-roster-blueprint="review-council"]')!;
    expect(blueprint.querySelectorAll("[data-route][data-planned]")).toHaveLength(2);
    const critic = blueprint.querySelector('[data-roster-seat-card="seat-1"]')!;
    expect(critic.textContent).toContain("critic");
    expect(critic.textContent).toContain("Codex · GPT 6.2 Astra");
    expect(critic.textContent).toContain("Full access · Worktree");
    const planner = blueprint.querySelector('[data-roster-seat-card="seat-2"]')!;
    expect(planner.textContent).toContain("×2");
    expect(planner.textContent).toContain("Read only");
    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] dd`)?.textContent;
    expect([total("seats"), total("first-wave"), total("later")]).toEqual(["03", "02", "01"]);
    expect(port("claudeAgent").querySelector("[data-planned-count]")?.textContent).toBe(
      "2 planned seats",
    );
    click(planner);
    expect(inspector().querySelector("[data-slot-order]")?.textContent).toBe(
      "Seats 2–3 · 1 first wave, 1 later",
    );

    click(tabs[1]);
    expect(container.querySelector('[data-roster-blueprint="review-council"]')).toBeNull();
    const sweepSeat = container.querySelector(
      '[data-roster-blueprint="security-sweep"] [data-roster-seat-card="seat-1"]',
    )!;
    expect(sweepSeat.textContent).toContain("Inherited · Default model");
    expect(sweepSeat.textContent).toContain("Inherited access");
    expect(port("inherited").textContent).toContain("Thread default");

    click(findButtonByText(container, "Edit Roster"));
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    const input = (label: string) =>
      editor.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    const saveButton = () => findButtonByText(editor, "Save roster")!;
    expect(input("Roster name").value).toBe("Security Sweep");

    act(() => {
      setNativeValue(input("Roster keywords"), "");
    });
    expect(editor.querySelector('[role="alert"]')?.textContent).toBe("Add at least one keyword.");
    expect(saveButton().disabled).toBe(true);

    act(() => {
      setNativeValue(input("Roster keywords"), "security sweep, threat model");
    });
    act(() => {
      setNativeValue(input("Roster name"), "Security Sweep Plus");
    });
    expect(saveButton().disabled).toBe(false);
    await act(async () => {
      saveButton().click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          REVIEW_COUNCIL,
          expect.objectContaining({
            id: "security-sweep",
            name: "Security Sweep Plus",
            keywords: ["security sweep", "threat model"],
          }),
        ],
      },
    });
    expect(container.querySelector("[data-roster-inline-editor]")).toBeNull();
    expect(container.querySelector('[data-wave-spec-hub="security-sweep"]')?.textContent).toContain(
      "Security Sweep Plus",
    );
  });

  it("previews first wave, later seats and readiness checks, comparing a dirty draft without writing", () => {
    const sixSeats: WireTeamRoster = {
      id: "big-wave",
      name: "Big Wave",
      keywords: ["big wave"],
      maxParallel: 2,
      seats: [
        {
          id: "s1",
          label: "builder",
          count: 3,
          target: { providerInstanceId: "codex", model: "nope" },
        },
        {
          id: "s2",
          label: "shared",
          target: { providerInstanceId: "claudeAgent" },
          isolation: "shared",
        },
        { id: "s3", label: "ghost", target: { providerInstanceId: "ghost" } },
        { id: "s4", label: "heir" },
      ],
    };
    const updateSettings = seedStore(makeSettings({ teamRosters: [sixSeats] }));
    useCockpitStore.setState({
      providers: [
        makeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ id: "5h", kind: "session", label: "5h session", usedPercent: 92 }],
          },
        }),
        makeClaudeProvider({ enabled: false }),
      ],
    });
    render();
    preview();

    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] dd`)?.textContent;
    expect([total("seats"), total("first-wave"), total("later")]).toEqual(["06", "02", "04"]);
    expect(container.querySelector("[data-readiness]")?.textContent).toBe("Check 5 items");
    const warnings = Array.from(container.querySelectorAll<HTMLElement>("[data-warning]")).map(
      (item) => item.dataset.warning,
    );
    expect(warnings).toEqual([
      "model-unknown",
      "low-quota",
      "disabled",
      "shared-checkout",
      "missing",
      "inherited",
    ]);
    expect(port("ghost").dataset.sourceKind).toBe("missing");
    expect(container.textContent).toContain(
      "No seats have launched. A forecast cannot promise capacity.",
    );

    click(findButtonByText(container, "Edit Roster"));
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    act(() => {
      setNativeValue(
        editor.querySelector<HTMLInputElement>('input[aria-label="Max parallel"]')!,
        "4",
      );
    });
    expect(total("first-wave")).toBe("04");
    expect(container.querySelector("h1")?.textContent).toContain("draft");
    const useInDraft = container.querySelector<HTMLButtonElement>("[data-roster-use-in-draft]")!;
    expect(useInDraft.disabled).toBe(true);
    expect(useInDraft.title).toBe("Save or discard the roster edits first");

    // Leaving the preview keeps the local draft and offers to resume it.
    click(container.querySelector('[data-grid-mode-toggle="live"]'));
    expect(container.querySelector('[data-grid-rosterbox="live"]')?.textContent).toContain(
      "Unsaved roster edits",
    );
    click(findButtonByText(container, "Resume roster edits ↗"));
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-roster-inline-editor] input[aria-label="Max parallel"]',
      )?.value,
    ).toBe("4");
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("locks comparison entry points during save without redirecting the slot inspector", async () => {
    const settings = makeSettings({ teamRosters: [REVIEW_COUNCIL] });
    const update = seedStore(settings);
    const saving = Promise.withResolvers<WireServerSettings>();
    update.mockReturnValueOnce(saving.promise);
    useCockpitStore.setState({
      providers: [
        makeProvider({ availability: "unavailable", unavailableReason: "binary missing" }),
        makeClaudeProvider(),
      ],
    });
    render();
    preview();
    click(findButtonByText(container, "Edit Roster"));
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    act(() =>
      setNativeValue(
        editor.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!,
        "Draft team",
      ),
    );
    click(container.querySelector('[data-roster-seat-card="seat-2"]'));
    const warning = () => container.querySelector<HTMLButtonElement>("[data-compare-warning]")!;
    const inspect = () => container.querySelector<HTMLButtonElement>("[data-compare-slot]")!;
    expect(warning().disabled).toBe(false);
    expect(inspect().dataset.compareSlot).toBe("seat-2");
    click(findButtonByText(editor, "Save roster"));
    expect(update).toHaveBeenCalledOnce();
    expect(warning().disabled).toBe(true);
    expect(inspect().disabled).toBe(true);
    click(warning());
    expect(inspect().dataset.compareSlot).toBe("seat-2");
    expect(container.querySelector("[data-roster-alternatives]")).toBeNull();
    await act(async () => {
      saving.resolve(settings);
      await saving.promise;
    });
    expect(warning().disabled).toBe(false);
  });

  it("flags every slot on an unusable provider while listing the shared check once", () => {
    const pair: WireTeamRoster = {
      id: "pair",
      name: "Pair",
      keywords: ["pair"],
      seats: [
        { id: "left", label: "left", target: { providerInstanceId: "codex" } },
        { id: "right", label: "right", target: { providerInstanceId: "codex" } },
        { id: "fine", label: "fine", target: { providerInstanceId: "claudeAgent" } },
      ],
    };
    seedStore(makeSettings({ teamRosters: [pair] }));
    useCockpitStore.setState({
      providers: [
        makeProvider({ availability: "unavailable", unavailableReason: "binary missing" }),
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [{ id: "5h", kind: "session", label: "5h session", usedPercent: 10 }],
          },
        }),
      ],
    });
    render();
    preview();
    const flagged = (slot: string) =>
      container.querySelector(`[data-roster-seat-card="${slot}"] .syn-grid-flag`)?.textContent;
    expect([flagged("left"), flagged("right"), flagged("fine")]).toEqual([
      "check",
      "check",
      undefined,
    ]);
    expect(container.querySelector("[data-readiness]")?.textContent).toBe("Check 1 item");
    expect(
      Array.from(container.querySelectorAll("[data-plan-warnings] li [data-compare-warning]")).map(
        (item) => item.textContent,
      ),
    ).toEqual(["Codex is unavailable: binary missing"]);
    click(container.querySelector('[data-roster-seat-card="right"]'));
    expect(inspector().querySelector(".syn-grid-warnings")?.textContent).toBe(
      "Codex is unavailable: binary missing",
    );
  });

  it("creates the first roster from the empty state through the shared validation rules", async () => {
    const updateSettings = seedStore(makeSettings({ teamRosters: [] }));
    render();
    preview();

    expect(container.querySelector("[data-roster-empty]")).not.toBeNull();
    click(findButtonByText(container, "Create First Roster"));
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    const input = (label: string) =>
      editor.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    expect(editor.querySelector('[role="alert"]')?.textContent).toBe("Name is required.");

    act(() => {
      setNativeValue(input("Roster name"), "Triage Pod");
    });
    act(() => {
      setNativeValue(input("Roster keywords"), "triage pod");
    });
    expect(input("Roster ID").value).toBe("triage-pod");
    expect(container.querySelector('[data-roster-blueprint="triage-pod"]')).not.toBeNull();

    await act(async () => {
      findButtonByText(editor, "Save roster")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          {
            id: "triage-pod",
            name: "Triage Pod",
            keywords: ["triage pod"],
            seats: [{ id: "seat-1", count: 1 }],
          },
        ],
      },
    });
    expect(container.querySelector('[data-roster-blueprint="triage-pod"]')).not.toBeNull();
  });

  it("describes runtime policy without measured claims and routes Settings tab navigation", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      connectionState: "connected",
      bundleBuildInfo: { commitSha: "7ba53533aa11", artifactId: "art-42", serviceManaged: true },
      serverConfig: {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "loopback-browser" },
          environment: { serverVersion: "0.3.8" },
          settings: makeSettings(),
        } as unknown as WireServerConfig,
      },
    });
    const onOpenSettingsTab = vi.fn();
    render({ onOpenSettingsTab });

    const guard = container.querySelector('[aria-label="Local runtime guard"]')!;
    expect(guard.closest("[data-grid-diagnostics]")).not.toBeNull();
    const endpoint = guard.querySelector('[data-guard-row="ENDPOINT"]')!;
    expect(endpoint.textContent).toContain(window.location.host || "127.0.0.1:3873");
    expect(endpoint.textContent).toContain("Live");
    expect(endpoint.textContent).toContain("Auth policy · loopback-browser");
    expect(endpoint.querySelector("[data-connection-state]")?.getAttribute("data-tone")).toBe("ok");
    expect(container.textContent).not.toContain("VERIFIED");
    expect(container.textContent).not.toContain("guard active");
    expect(guard.querySelector("[data-outbound-policy]")?.textContent).toBe(
      "Policy · no telemetry or update calls",
    );
    expect(guard.textContent).toContain("This view does not measure traffic.");
    expect(guard.textContent).toContain("Policy · per-thread bearer, subagent ceiling");
    expect(guard.querySelector("[data-bridge-status]")?.textContent).toBe(
      "Loopback relay · Wayland presence on",
    );

    act(() => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
    });
    expect(endpoint.querySelector("[data-connection-state]")?.getAttribute("data-tone")).toBe(
      "warn",
    );
    expect(endpoint.textContent).toContain("Reconnecting");
    expect(container.textContent).toContain("All projects / Now · Reconnecting");

    const release = container.querySelector("[data-service-release]")!;
    expect(release.textContent).toContain("v0.3.8");
    expect(release.textContent).toContain("7ba5353 · art-42");
    expect(release.textContent).toContain("systemd --user service");

    click(findButtonByText(guard, "Bridge"));
    click(findButtonByText(release, "General"));
    click(findButtonByText(release, "Keybindings"));
    preview();
    click(findButtonByText(container, "Manage in Settings"));
    expect(onOpenSettingsTab.mock.calls.map(([tab]) => tab)).toEqual([
      "bridge",
      "general",
      "keybindings",
      "teams",
    ]);
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });

  it("marks on-429 hand-offs only between hops the failover rules actually link", () => {
    const providers = [
      makeProvider({ instanceId: "gemini", driver: "gemini", displayName: "Gemini" }),
      makeProvider({ instanceId: "codex-work", displayName: "Codex Work" }),
      makeClaudeProvider(),
      makeProvider(),
    ];
    seedStore(
      makeSettings({
        quotaFailoverChain: [
          { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          { instanceId: "codex-work", model: "gpt-6.2-astra" },
        ],
      }),
    );
    useCockpitStore.setState({ providers });
    render();

    const hops = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-provider-card]")).map((entry) => [
        entry.dataset.providerCard,
        entry.querySelector("[data-failover-conduit]") !== null,
      ]);
    expect(hops()).toEqual([
      ["codex", true],
      ["claudeAgent", true],
      ["codex-work", false],
      ["gemini", false],
    ]);
    // Several instances of one driver show their instance ids.
    expect(port("codex-work").textContent).toContain("codex-work · codex");

    act(() => {
      useCockpitStore.setState({
        settings: makeSettings({
          quotaFailoverMode: "same-driver",
          quotaFailoverChain: [
            { instanceId: "codex-work", model: "gpt-6.2-astra" },
            { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          ],
        }),
      });
    });
    expect(hops()).toEqual([
      ["codex", true],
      ["codex-work", false],
      ["claudeAgent", false],
      ["gemini", false],
    ]);

    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ quotaFailoverMode: "manual" }) });
    });
    expect(container.querySelectorAll("[data-failover-conduit]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-provider-card]")).toHaveLength(4);
  });

  it("dials 5h outside, 7d inside, tones by the tightest window, and surfaces refresh errors", () => {
    const codex = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "5h session",
            usedPercent: 40,
            resetsAt: "2026-11-27T12:10:00.000Z",
          },
          {
            id: "7d",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 95,
            resetsAt: "2026-11-30T10:00:00.000Z",
          },
        ],
      },
    });
    const gemini = makeProvider({
      instanceId: "gemini",
      driver: "gemini",
      displayName: "Gemini",
      modelRefreshError: "gemini models: exit 2",
    });
    seedStore(makeSettings());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-27T10:03:00.000Z"));
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [codex, makeClaudeProvider(), gemini],
      modelRefreshErrors: { claudeAgent: "claude models: timed out" },
    });
    render();

    const dial = port("codex").querySelector<HTMLElement>(".syn-mesh-dial")!;
    expect(dial.title).toBe("5% of Weekly quota remaining");
    expect(dial.dataset.tone).toBe("fail");
    const label = dial.querySelector("svg")!.getAttribute("aria-label")!;
    expect(label).toContain("5h left 60%");
    expect(label).toContain("7d left 5%");
    expect(dial.querySelector('[data-track="secondary"]')).not.toBeNull();
    // The tightest window tones both tracks, so the roomy 5h ring still reads critical.
    expect(litTrackStrokes(dial, "primary")).toEqual(Array(14).fill("var(--status-failed)"));
    expect(litTrackStrokes(dial, "secondary")).toEqual(["var(--status-failed)"]);
    expect(port("codex").textContent).toContain("5% left · 7d");
    expect(inspector().textContent).toContain("5h resets in 2h 7m");
    expect(inspector().textContent).toContain("7d resets in");
    expect(inspector().querySelector('[data-quota-window="7d"]')?.getAttribute("data-tone")).toBe(
      "fail",
    );
    expect(inspector().querySelector("[data-quota-freshness]")?.textContent).toBe(
      "Checked 3m ago · provider report",
    );
    expect(inspector().querySelector("[data-model-refresh-error]")).toBeNull();

    // A connection gap keeps the last value but labels it stale.
    act(() => {
      useCockpitStore.setState({ connectionState: "reconnecting" });
    });
    expect(inspector().querySelector("[data-quota-freshness]")?.textContent).toBe(
      "Last known value · connection reconnecting",
    );

    expect(port("claudeAgent").textContent).toContain("refresh failed");
    click(port("claudeAgent"));
    expect(inspector().querySelector("[data-model-refresh-error]")?.textContent).toBe(
      "Model refresh failed: claude models: timed out",
    );
    click(port("gemini"));
    expect(inspector().querySelector("[data-model-refresh-error]")?.textContent).toBe(
      "Model refresh failed: gemini models: exit 2",
    );
    expect(container.querySelector("[data-provider-health]")?.textContent).toContain(
      "2 model refreshes failed",
    );
  });

  it("tones a behind-pace window amber in the dial, matching the topbar chip", () => {
    // 73% used with 2h10m of the 5h window left is behind pace: the topbar shows 27% left in amber.
    const claude = makeClaudeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "5h session",
            usedPercent: 73,
            resetsAt: "2026-11-27T12:10:00.000Z",
          },
        ],
      },
    });
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [claude] });
    render();

    const dial = port("claudeAgent").querySelector<HTMLElement>(".syn-mesh-dial")!;
    expect(dial.title).toBe("27% of 5h session quota remaining");
    expect(dial.dataset.tone).toBe("warn");
    const svg = dial.querySelector("svg")!;
    expect(svg.getAttribute("aria-label")).toContain("5h left 27%");
    expect(litTrackStrokes(svg, "primary")).toEqual(Array(6).fill("var(--status-needs-you)"));
    expect(svg.textContent).toContain("27%");
  });

  it("lists repository rosters as read-only, offers a local override and flags shadowed ones", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    useCockpitStore.setState((state) => ({
      providers: [makeProvider()],
      shell: {
        ...state.shell,
        projectsById: {
          "proj-1": makeProject({
            repoTeamRosters: [REPO_AUDIT, { ...REVIEW_COUNCIL, name: "Repo Council" }],
          }),
          "proj-old": makeProject({
            id: "proj-old",
            archivedAt: T0,
            repoTeamRosters: [SECURITY_SWEEP],
          }),
        },
      },
    }));
    render();
    preview();

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => [tab.dataset.rosterTab, tab.dataset.rosterSource])).toEqual([
      ["review-council", "local"],
      ["repo-audit", "repo"],
      ["review-council", "repo"],
    ]);
    expect(tabs[1]!.textContent).toContain("hobotnica.json");
    expect(tabs[2]!.textContent).toContain("shadowed");
    expect(container.textContent).toContain("1 saved roster · 2 from hobotnica.json");

    click(tabs[1]);
    const hub = container.querySelector('[data-wave-spec-hub="repo-audit"]')!;
    expect(container.querySelector('[data-roster-blueprint="repo-audit"]')).not.toBeNull();
    expect(hub.querySelector("[data-roster-read-only]")?.textContent).toBe(
      "hobotnica.json · read-only",
    );
    expect(findButtonByText(hub, "Edit Roster")).toBeUndefined();
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");

    click(tabs[2]);
    const shadowed = container.querySelector('[data-wave-spec-hub="review-council"]')!;
    expect(shadowed.querySelector("[data-roster-shadowed]")).not.toBeNull();
    const useInDraft = shadowed.querySelector<HTMLButtonElement>("[data-roster-use-in-draft]")!;
    expect(useInDraft.disabled).toBe(true);
    expect(useInDraft.title).toBe("A local roster with this ID overrides this definition");

    click(tabs[1]);
    click(container.querySelector('[data-roster-override="repo-audit"]'));
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    expect(editor.querySelector<HTMLInputElement>('input[aria-label="Roster ID"]')?.value).toBe(
      "repo-audit",
    );
  });

  it("jumps from saved and repo rosters into a pre-tagged mission draft for the resolved roster only", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL, { ...SECURITY_SWEEP, keywords: [] }] }));
    const selectThread = vi.fn();
    useCockpitStore.setState((state) => ({
      selectThread,
      providers: [makeProvider()],
      shell: {
        ...state.shell,
        projectsById: { "proj-1": makeProject({ repoTeamRosters: [REPO_AUDIT] }) },
      },
    }));
    render();
    preview();
    const tab = (id: string) =>
      container.querySelector<HTMLElement>(`[role="tab"][data-roster-tab="${id}"]`)!;
    const useInDraft = () =>
      container.querySelector<HTMLButtonElement>("button[data-roster-use-in-draft]")!;

    expect(useInDraft().dataset.rosterUseInDraft).toBe("review-council");
    click(useInDraft());
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "review council: ",
    );
    expect(selectThread).toHaveBeenLastCalledWith(null);
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();

    click(tab("repo-audit"));
    click(useInDraft());
    // Repo rosters only match inside their project, so the draft pins it.
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-1");
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "repo audit: review council: ",
    );

    click(tab("security-sweep"));
    expect(useInDraft().disabled).toBe(true);
  });

  it("hands Use in draft to the parent with the roster's project and keeps unsent text", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL, { ...SECURITY_SWEEP, keywords: [] }] }));
    const selectThread = vi.fn();
    const onStartDraft = vi.fn();
    useCockpitStore.setState((state) => ({
      selectThread,
      providers: [makeProvider()],
      selectedProjectFilterId: "proj-2",
      shell: {
        ...state.shell,
        projectsById: {
          "proj-1": makeProject({ repoTeamRosters: [REPO_AUDIT] }),
          "proj-2": makeProject({ id: "proj-2", title: "Ville" }),
        },
      },
    }));
    useCockpitStore.getState().updateThreadDraft(NEW_THREAD_DRAFT_KEY, (current) => ({
      ...current,
      text: "fix the cache",
    }));
    const draftText = () => useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text;
    render({ onStartDraft });
    // Grid opens scoped to proj-2, so proj-1's repo roster only shows once the scope widens.
    act(() => {
      chooseScope(container, "");
    });
    preview();
    const tab = (id: string) =>
      container.querySelector<HTMLElement>(`[role="tab"][data-roster-tab="${id}"]`)!;
    const useInDraft = () =>
      container.querySelector<HTMLButtonElement>("button[data-roster-use-in-draft]")!;

    // A local roster from an unscoped Grid still drafts into the composer's current project.
    click(useInDraft());
    expect(onStartDraft).toHaveBeenLastCalledWith("proj-2");
    expect(draftText()).toBe("review council: fix the cache");
    expect(selectThread).not.toHaveBeenCalled();
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-2");

    click(tab("repo-audit"));
    click(useInDraft());
    expect(onStartDraft).toHaveBeenLastCalledWith("proj-1");
    expect(draftText()).toBe("repo audit: review council: fix the cache");
    // The parent owns the filter and navigation once it supplies the handler.
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-2");

    // A repeat keeps the text untouched instead of stacking the same tag.
    click(useInDraft());
    expect(draftText()).toBe("repo audit: review council: fix the cache");

    click(tab("security-sweep"));
    expect(useInDraft().disabled).toBe(true);
    click(useInDraft());
    expect(onStartDraft).toHaveBeenCalledTimes(3);
  });

  it("passes no project to the parent when neither Grid nor the composer has one", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    const onStartDraft = vi.fn();
    useCockpitStore.setState({ providers: [makeProvider()] });
    render({ onStartDraft });
    preview();
    click(container.querySelector("button[data-roster-use-in-draft]"));
    expect(onStartDraft).toHaveBeenCalledWith(undefined);
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "review council: ",
    );
  });

  it("refuses a keyword that a longer roster keyword would capture instead", () => {
    const narrow: WireTeamRoster = {
      ...SECURITY_SWEEP,
      id: "narrow",
      name: "Narrow",
      keywords: ["sweep"],
    };
    const wide: WireTeamRoster = {
      ...SECURITY_SWEEP,
      id: "wide",
      name: "Wide",
      keywords: ["sweep"],
    };
    seedStore(makeSettings({ teamRosters: [narrow, wide] }));
    render();
    preview();
    click(container.querySelector('[role="tab"][data-roster-tab="wide"]'));
    const button = container.querySelector<HTMLButtonElement>("button[data-roster-use-in-draft]")!;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('"sweep" resolves to Narrow in this project');
  });

  it("jumps from an inspected seat chip into Synapse and keeps orphan seats inert", () => {
    seedStore(makeSettings());
    const spies = { selectThread: vi.fn(), setFleetRailOpen: vi.fn(), inspectSubagent: vi.fn() };
    useCockpitStore.setState({
      ...spies,
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {
        a: makeTelemetryEntry({
          key: "a",
          subagentId: "a",
          owningThreadId: "t-1",
          title: "Critic",
        }),
        b: makeTelemetryEntry({
          key: "b",
          subagentId: "b",
          owningThreadId: "t-2",
          title: "Planner",
          startedAtMs: Date.parse(T0) + 1,
          phase: "tool_running",
        }),
      },
    });
    // Only t-2 is a listed root; t-1 reports seats while its owner is not loaded.
    seedThreads([makeNavThread("t-2", "proj-1", { title: "Planner root" })]);
    render();
    const chip = (key: string) =>
      inspector().querySelector<HTMLElement>(`[data-provider-live-seat="${key}"]`)!;
    expect(
      Array.from(inspector().querySelectorAll<HTMLElement>("[data-provider-live-seat]"))
        .map((entry) => entry.dataset.providerLiveSeat)
        .toSorted(),
    ).toEqual(["a", "b"]);
    expect([chip("a").tagName, chip("a").hasAttribute("data-seat-inert")]).toEqual(["SPAN", true]);
    expect(chip("b").tagName).toBe("BUTTON");
    click(chip("a"));
    expect(spies.selectThread).not.toHaveBeenCalled();
    expect(spies.inspectSubagent).not.toHaveBeenCalled();

    click(chip("b"));
    expect(spies.selectThread).toHaveBeenCalledWith("t-2");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("t-2", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith({
      key: "b",
      owningThreadId: "t-2",
      subagentId: "b",
      childThreadId: "b",
      origin: "app_owned",
    });

    // The orphan's own inspector shows the same seat inert and offers no thread actions.
    click(container.querySelector('[data-grid-consumer="t-1"]'));
    expect(inspector().dataset.gridInspector).toBe("consumer");
    expect(chip("a").tagName).toBe("SPAN");
    expect(inspector().querySelector("button[data-provider-live-seat]")).toBeNull();
    expect(inspector().querySelector("[data-open-thread]")).toBeNull();
    click(container.querySelector('[data-grid-consumer="t-2"]'));
    expect(chip("b").tagName).toBe("BUTTON");
  });

  it("moves focus between ports of one column with the arrow keys", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    render();
    port("codex").focus();
    act(() => {
      port("codex").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(port("claudeAgent"));
    act(() => {
      port("claudeAgent").dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(port("codex"));
    // Both idle providers wait in the wrapping rack, which also reads Left and Right.
    act(() => {
      port("codex").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(port("claudeAgent"));
  });

  it("cancels the inline roster editor on Escape and confirms before discarding edits", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    render();
    preview();
    const editor = () => container.querySelector("[data-roster-inline-editor]");
    const prompt = () => container.querySelector('[role="alertdialog"]');
    const nameInput = () =>
      editor()!.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!;
    const escape = (target: Element) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    };

    click(findButtonByText(container, "Edit Roster"));
    const picker = editor()!.querySelector<HTMLButtonElement>("[data-hud-select-trigger]")!;
    click(picker);
    expect(picker.getAttribute("aria-expanded")).toBe("true");
    expect(escape(picker).defaultPrevented).toBe(true);
    expect(editor()).not.toBeNull();
    expect(picker.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(picker);
    expect(escape(nameInput()).defaultPrevented).toBe(true);
    expect(editor()).toBeNull();

    click(findButtonByText(container, "Edit Roster"));
    act(() => {
      setNativeValue(nameInput(), "Review Council Prime");
    });
    const scope = container.querySelector<HTMLButtonElement>(
      ".syn-grid-scope [data-hud-select-trigger]",
    )!;
    click(scope);
    escape(scope);
    expect(prompt()).toBeNull();
    expect(nameInput().value).toBe("Review Council Prime");
    escape(nameInput());
    expect(editor()).not.toBeNull();
    expect(prompt()?.textContent).toContain("Discard unsaved roster edits?");
    expect(document.activeElement?.textContent).toBe("Keep editing");

    escape(prompt()!);
    expect(prompt()).toBeNull();
    expect(nameInput().value).toBe("Review Council Prime");

    click(findButtonByText(editor()!, "Cancel"));
    click(findButtonByText(prompt()!, "Discard"));
    expect(editor()).toBeNull();
    expect(useCockpitStore.getState().settings?.teamRosters).toEqual([REVIEW_COUNCIL]);
  });

  it("upserts an inline edit whose roster was deleted while the editor was open", async () => {
    const updateSettings = seedStore(
      makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }),
    );
    render();
    preview();
    click(container.querySelector('[data-roster-tab="security-sweep"]'));
    click(findButtonByText(container, "Edit Roster"));
    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ teamRosters: [REVIEW_COUNCIL] }) });
    });
    const editor = container.querySelector("[data-roster-inline-editor]")!;
    act(() => {
      setNativeValue(
        editor.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!,
        "Security Sweep Restored",
      );
    });
    await act(async () => {
      findButtonByText(editor, "Save roster")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          REVIEW_COUNCIL,
          expect.objectContaining({ id: "security-sweep", name: "Security Sweep Restored" }),
        ],
      },
    });
    expect(container.querySelector('[data-wave-spec-hub="security-sweep"]')?.textContent).toContain(
      "Security Sweep Restored",
    );
  });

  it("counts only app-owned bridge seats and reloads a stale bundle from its pill", () => {
    const reloadUi = vi.fn();
    seedStore(makeSettings());
    useCockpitStore.setState({
      reloadUi,
      bundleBuildInfo: { commitSha: "1111111aaaa", artifactId: "art-41", serviceManaged: true },
      serverConfig: {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "loopback-browser" },
          environment: { serverVersion: "0.3.9" },
          buildInfo: { commitSha: "2222222bbbb", artifactId: "art-42", serviceManaged: true },
          settings: makeSettings(),
        } as unknown as WireServerConfig,
      },
      subagentTelemetryByKey: {
        a: makeTelemetryEntry({ key: "a", subagentId: "a", owningThreadId: "thread-1" }),
        b: makeTelemetryEntry({
          key: "b",
          subagentId: "b",
          owningThreadId: "thread-1",
          origin: "provider_native",
        }),
        c: makeTelemetryEntry({
          key: "c",
          subagentId: "c",
          owningThreadId: "thread-1",
          origin: "root",
        }),
      },
    });
    render();

    expect(container.querySelector('[data-guard-row="CLAUDEVILLE BRIDGE"]')?.textContent).toContain(
      "1 app-owned seat eligible to stream",
    );
    const reload = container.querySelector<HTMLButtonElement>("button[data-reload-bundle]")!;
    expect(reload.textContent).toBe("Reload for new bundle");
    click(reload);
    expect(reloadUi).toHaveBeenCalledTimes(1);
  });

  it("routes a sparse roster level from its provider, racks the rest and keeps the rail in view", () => {
    const glmPair: WireTeamRoster = {
      id: "glm-pair",
      name: "GLM Pair",
      keywords: ["glm pair"],
      seats: [{ id: "seat-1", count: 2, target: { providerInstanceId: "glm" } }],
    };
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL, glmPair] }));
    useCockpitStore.setState({
      providers: [
        makeProvider(),
        makeClaudeProvider(),
        makeProvider({ instanceId: "gemini", driver: "gemini", displayName: "Gemini" }),
        makeProvider({ instanceId: "glm", driver: "glm", displayName: "GLM" }),
      ],
    });
    render();
    preview();
    expect(container.querySelector(".syn-grid-layout")?.hasAttribute("data-grid-rail")).toBe(true);
    click(container.querySelector('[role="tab"][data-roster-tab="glm-pair"]'));

    const column = (name: string) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(`[data-port-column="${name}"] [data-port]`),
      ).map((entry) => entry.dataset.portKey);
    // The origin provider shares the first row with its only role, so the cable runs level.
    expect(column("source")).toEqual(["instance:glm"]);
    expect(column("dest")).toEqual(["slot:seat-1"]);
    expect(column("standby")).toEqual([
      "instance:codex",
      "instance:claudeAgent",
      "instance:gemini",
    ]);
    expect(container.querySelector("[data-grid-standby]")?.textContent).toContain(
      "Not in this roster3",
    );
    const core = container
      .querySelector('[data-route="instance:glm>seat-1"] .syn-grid-route-core')!
      .getAttribute("d")!;
    const [, startY, endY] = /^M0 ([\d.]+) .* ([\d.]+) H240$/u.exec(core)!;
    expect(startY).toBe(endY);
    expect(container.querySelector('[data-roster-seat-card="seat-1"]')?.textContent).toContain(
      "×2",
    );

    const socket = port("glm").querySelector<HTMLElement>(".syn-grid-socket")!;
    expect([socket.dataset.socket, socket.hasAttribute("data-socket-hot")]).toEqual([
      "planned",
      true,
    ]);
    expect(inspector().dataset.inspectorKey).toBe("instance:glm");
    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] dd`)?.textContent;
    expect([total("seats"), total("providers"), total("checks")]).toEqual(["02", "01", "00"]);
    // Readiness sits in the rail under the actions it gates, not below the fold.
    const rail = container.querySelector("[data-roster-architect]")!;
    expect(rail.querySelector("[data-readiness]")?.textContent).toBe("Ready for a draft");
    expect(rail.querySelector('[data-wave-spec-hub="glm-pair"]')).not.toBeNull();
  });

  it("keeps focus on a provider that telemetry promotes and holds its row while the scope is busy", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {},
    });
    seedThreads([makeNavThread("root-a", "proj-1", { title: "Orbital layout" })]);
    render();
    expect(container.querySelector('[data-grid-idle="live"]')?.textContent).toContain(
      "No live load in All projects",
    );
    expect([port("codex").dataset.variant, port("claudeAgent").dataset.variant]).toEqual([
      "tile",
      "tile",
    ]);

    const claudeSeat = makeTelemetryEntry({
      key: "c",
      subagentId: "c",
      owningThreadId: "root-a",
      providerInstanceId: "claudeAgent",
      providerDriver: "claudeAgent",
    });
    const codexSeat = makeTelemetryEntry({ key: "x", subagentId: "x", owningThreadId: "root-a" });
    const telemetry = (entries: Record<string, typeof claudeSeat>) =>
      act(() => useCockpitStore.setState({ subagentTelemetryByKey: entries }));
    telemetry({ c: claudeSeat });
    expect(port("claudeAgent").dataset.variant).toBe("row");
    expect(port("codex").dataset.variant).toBe("tile");

    port("codex").focus();
    telemetry({ c: claudeSeat, x: codexSeat });
    expect(port("codex").dataset.variant).toBe("row");
    expect(document.activeElement).toBe(port("codex"));

    // The codex seat settles while Claude still works: the row and the focus both stay put.
    telemetry({ c: claudeSeat, x: { ...codexSeat, phase: "completed", completedAtMs: T0_MS + 5 } });
    expect(port("codex").dataset.variant).toBe("row");
    expect(port("codex").querySelector("[data-live-count]")?.textContent).toBe("Idle");
    expect(port("codex").querySelector<HTMLElement>(".syn-grid-socket")?.dataset.socket).toBe(
      "open",
    );
    expect(document.activeElement).toBe(port("codex"));

    // With nothing left in scope the grid idles and every provider stands by again.
    telemetry({});
    expect(container.querySelector('[data-grid-idle="live"]')).not.toBeNull();
    expect(port("codex").dataset.variant).toBe("tile");
    expect(document.activeElement).toBe(port("codex"));
  });

  it("lets go of a port once the operator leaves the map, so a later re-parent keeps focus away", async () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {},
    });
    seedThreads([makeNavThread("root-a", "proj-1", { title: "Orbital layout" })]);
    render();
    const claudeSeat = makeTelemetryEntry({
      key: "c",
      subagentId: "c",
      owningThreadId: "root-a",
      providerInstanceId: "claudeAgent",
      providerDriver: "claudeAgent",
    });
    const codexSeat = makeTelemetryEntry({ key: "x", subagentId: "x", owningThreadId: "root-a" });
    const telemetry = (entries: Record<string, typeof claudeSeat>) =>
      act(() => useCockpitStore.setState({ subagentTelemetryByKey: entries }));
    telemetry({ c: claudeSeat });

    // A window switch keeps the port active, so the keeper still follows the re-parent.
    port("codex").focus();
    act(() => port("codex").dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await flushMicrotasks();
    telemetry({ c: claudeSeat, x: codexSeat });
    expect(port("codex").dataset.variant).toBe("row");
    expect(document.activeElement).toBe(port("codex"));

    // A mouse click elsewhere drops focus to the page, as WebKitGTK does for buttons.
    act(() => port("codex").blur());
    await flushMicrotasks();
    expect(document.activeElement).toBe(document.body);
    telemetry({});
    expect(port("codex").dataset.variant).toBe("tile");
    expect(document.activeElement).toBe(document.body);
  });

  it("dims unrelated endpoints only while the operator traces a pick", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      providers: [makeProvider(), makeClaudeProvider()],
      subagentTelemetryByKey: {
        a: makeTelemetryEntry({ key: "a", subagentId: "a", owningThreadId: "root-a" }),
        b: makeTelemetryEntry({
          key: "b",
          subagentId: "b",
          owningThreadId: "root-b",
          providerInstanceId: "claudeAgent",
          providerDriver: "claudeAgent",
        }),
      },
    });
    seedThreads([
      makeNavThread("root-a", "proj-1", { title: "Orbital layout" }),
      makeNavThread("root-b", "proj-1", { title: "Portrait cache" }),
    ]);
    render();
    const dimmed = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-port][data-dim]")).map(
        (entry) => entry.dataset.portKey,
      );
    // The arrival default traces codex without fading anything.
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    expect(dimmed()).toEqual([]);

    click(container.querySelector('[data-grid-consumer="root-b"]'));
    expect(port("claudeAgent").hasAttribute("data-lit")).toBe(true);
    expect(dimmed()).toEqual(["instance:codex", "consumer:root-a"]);
    expect(
      container.querySelector<HTMLElement>('[data-grid-consumer="root-b"] .syn-grid-socket')
        ?.dataset.socketHot,
    ).toBe("");
  });

  it("fades unselected routes to ghosts in a dense grid instead of dropping them", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    seedThreads(
      Array.from({ length: 10 }, (_, index) =>
        makeNavThread(`t-${index}`, `p-${index}`, {
          title: `Thread ${index}`,
          providerInstanceId: index % 2 === 0 ? "codex" : "claudeAgent",
          activeRunId: `run-${index}`,
        }),
      ),
    );
    render();

    expect(container.querySelectorAll("[data-grid-project]")).toHaveLength(10);
    expect(container.querySelector("[data-routes-collapsed]")).not.toBeNull();
    const routes = Array.from(container.querySelectorAll<SVGGElement>("[data-route]"));
    expect(routes).toHaveLength(10);
    const ghosts = routes.filter((route) => route.hasAttribute("data-ghost"));
    expect(ghosts.map((route) => route.dataset.route!.split(">")[0])).toEqual(
      Array(5).fill("instance:claudeAgent"),
    );
    expect(container.querySelector("[data-grid-consumer-index]")).not.toBeNull();

    click(port("claudeAgent"));
    expect(
      routes
        .filter((route) => route.isConnected && route.hasAttribute("data-ghost"))
        .map((route) => route.dataset.route!.split(">")[0]),
    ).toEqual(Array(5).fill("instance:codex"));
  });

  it("traces a provider that still works by default once the first routed row settles", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    const threads = (codexRunning: boolean) => [
      ...Array.from({ length: 2 }, (_, index) =>
        makeNavThread(`x-${index}`, `px-${index}`, {
          title: `Codex ${index}`,
          providerInstanceId: "codex",
          activeRunId: codexRunning ? `run-x-${index}` : null,
        }),
      ),
      ...Array.from({ length: 9 }, (_, index) =>
        makeNavThread(`c-${index}`, `pc-${index}`, {
          title: `Claude ${index}`,
          providerInstanceId: "claudeAgent",
          activeRunId: `run-c-${index}`,
        }),
      ),
    ];
    seedThreads(threads(true));
    render();
    const ghostSources = () =>
      Array.from(container.querySelectorAll<SVGGElement>("[data-route]"))
        .filter((route) => route.hasAttribute("data-ghost"))
        .map((route) => route.dataset.route!.split(">")[0]);
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    expect(ghostSources()).toEqual(Array(9).fill("instance:claudeAgent"));

    // Codex settles but keeps its pinned first row; the default moves to the provider still working.
    act(() => seedThreads(threads(false)));
    expect(port("codex").dataset.variant).toBe("row");
    expect(container.querySelector("[data-routes-collapsed]")).not.toBeNull();
    expect(port("claudeAgent").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll("[data-route]")).toHaveLength(9);
    expect(ghostSources()).toEqual([]);

    // An operator's own pick still wins over the engaged default.
    click(port("codex"));
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    expect(ghostSources()).toEqual(Array(9).fill("instance:claudeAgent"));
  });

  it("walks saved rosters with arrow keys from one tab stop and flags the edited one", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }));
    render();
    preview();
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(tablist.getAttribute("aria-orientation")).toBe("vertical");
    const tabs = () => Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    const key = (target: Element, value: string) =>
      act(() => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
      });
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1]);

    tabs()[0]!.focus();
    key(tabs()[0]!, "ArrowDown");
    expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs()[1]);
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, 0]);
    expect(container.querySelector('[data-wave-spec-hub="security-sweep"]')).not.toBeNull();
    key(tabs()[1]!, "ArrowDown");
    expect(document.activeElement).toBe(tabs()[1]);
    key(tabs()[1]!, "Home");
    expect(document.activeElement).toBe(tabs()[0]);
    expect(container.querySelector("h1")?.textContent).toBe("Review Council");

    click(findButtonByText(container, "Edit Roster"));
    act(() => {
      setNativeValue(
        container.querySelector<HTMLInputElement>(
          '[data-roster-inline-editor] input[aria-label="Roster name"]',
        )!,
        "Review Council Prime",
      );
    });
    expect(tabs()[0]!.hasAttribute("data-roster-edited")).toBe(true);
    expect(tabs()[1]!.hasAttribute("data-roster-edited")).toBe(false);
    click(container.querySelector('[data-grid-mode-toggle="live"]'));
    expect(
      container.querySelector('[data-grid-mode-toggle="preview"] .syn-grid-mode-dot'),
    ).not.toBeNull();
  });

  it("distinguishes connected providers from exhausted allowances, failed refreshes, shared drivers, unknown owners and prepaid accounts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 5 * 60_000);
    try {
      const sixProviders = [
        makeProvider({
          instanceId: "glm",
          driver: "glm",
          displayName: "GLM",
          usageLimits: {
            checkedAt: T0,
            windows: [
              { id: "5h", kind: "session", label: "5h", usedPercent: 12 },
              { id: "7d", kind: "weekly", label: "Weekly", usedPercent: 66 },
            ],
          },
        }),
        makeClaudeProvider({
          usageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "7d",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: new Date(T0_MS + 165 * 60_000).toISOString(),
              },
            ],
          },
        }),
        makeProvider({
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          modelRefreshError: "codex models: timed out",
        }),
        makeProvider({
          instanceId: "codex-work",
          driver: "codex",
          displayName: "Codex Work",
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "unsupported" } },
        }),
        makeProvider({
          instanceId: "antigravity",
          driver: "antigravity",
          displayName: "Antigravity",
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "claude-opus",
              name: "Claude Opus",
              isCustom: false,
              capabilities: null,
            },
          ],
          dashboardUsageLimits: {
            checkedAt: T0,
            windows: [
              {
                id: "gemini-5h",
                kind: "session",
                label: "Gemini 5h",
                usedPercent: 5,
                windowDurationMins: 300,
              },
              {
                id: "gemini-weekly",
                kind: "weekly",
                label: "Gemini weekly",
                usedPercent: 15,
                windowDurationMins: 10080,
              },
              {
                id: "third-party-5h",
                kind: "session",
                label: "Claude/GPT 5h",
                usedPercent: 10,
                windowDurationMins: 300,
              },
              {
                id: "third-party-weekly",
                kind: "weekly",
                label: "Claude/GPT weekly",
                usedPercent: 95,
                windowDurationMins: 10080,
              },
            ],
          },
        }),
        makeProvider({
          instanceId: "deepseek",
          driver: "deepseek",
          displayName: "DeepSeek",
          dashboardBalance: { checkedAt: T0, balance: 34.73, currency: "USD" },
        }),
      ];

      seedStore(
        makeSettings({
          teamRosters: [
            {
              id: "review-team",
              name: "Review team",
              keywords: ["review team"],
              seats: [
                { id: "checks", label: "Checks", count: 4, target: { providerInstanceId: "glm" } },
                {
                  id: "writing",
                  label: "Writing",
                  target: { providerInstanceId: "claudeAgent" },
                },
                {
                  id: "family",
                  label: "Third party",
                  target: { providerInstanceId: "antigravity", model: "claude-opus" },
                },
                {
                  id: "evidence",
                  label: "Evidence",
                  target: { providerInstanceId: "deepseek" },
                },
              ],
            },
          ],
        }),
      );
      useCockpitStore.setState({
        connectionState: "connected",
        providers: sixProviders,
        subagentTelemetryByKey: {
          liveGlm: makeTelemetryEntry({
            key: "liveGlm",
            subagentId: "liveGlm",
            owningThreadId: "root-a",
            providerInstanceId: "glm",
            providerDriver: "glm",
          }),
          liveDeepseek: makeTelemetryEntry({
            key: "liveDeepseek",
            subagentId: "liveDeepseek",
            owningThreadId: "root-a",
            providerInstanceId: "deepseek",
            providerDriver: "deepseek",
          }),
          orphanSeat: makeTelemetryEntry({
            key: "orphanSeat",
            subagentId: "orphanSeat",
            owningThreadId: "unloaded-root",
            providerInstanceId: "codex",
            providerDriver: "codex",
          }),
        },
      });
      seedThreads([
        makeNavThread("root-a", "proj-1", {
          title: "Release audit",
          providerInstanceId: "glm",
          activeRunId: "run-1",
        }),
      ]);
      render();

      // Header distinguishes 6 / 6 connected from exhausted allowance and failed refresh.
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("6 / 6 connected");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe(
        "1 allowance exhausted",
      );
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe(
        "1 refresh failed",
      );

      // Active GLM row renders both horizontal scales directly with tighter Weekly emphasized.
      const glmRow = port("glm");
      expect(glmRow.dataset.variant).toBe("row");
      expect(glmRow.querySelector('[data-quota-row-window="5h"]')?.textContent).toContain(
        "5 hours",
      );
      expect(glmRow.querySelector('[data-quota-row-window="5h"]')?.textContent).toContain(
        "88% left",
      );
      expect(
        glmRow.querySelector('[data-quota-row-window="7d"]')?.hasAttribute("data-tightest"),
      ).toBe(true);
      expect(glmRow.querySelector('[data-quota-row-window="7d"]')?.textContent).toContain(
        "34% left",
      );

      // Active DeepSeek row renders USD balance with explicit No daily reading (never $0.00).
      const deepseekRow = port("deepseek");
      expect(deepseekRow.dataset.variant).toBe("row");
      expect(deepseekRow.textContent).toContain("$34.73");
      expect(deepseekRow.textContent).toContain("USD balance");
      expect(deepseekRow.textContent).toContain("No daily reading");
      expect(deepseekRow.textContent).not.toContain("$0.00");
      click(deepseekRow);
      expect(inspector().querySelector('[data-next-step="prepaid-no-daily"]')).not.toBeNull();

      // Standby Claude tile keeps compact dial and marks exhausted state with next step.
      const claudeTile = port("claudeAgent");
      expect(claudeTile.dataset.variant).toBe("tile");
      expect(claudeTile.hasAttribute("data-quota-exhausted")).toBe(true);
      expect(claudeTile.querySelector(".syn-mesh-dial")?.hasAttribute("data-exhausted")).toBe(true);
      click(claudeTile);
      expect(inspector().querySelector('[data-next-step="exhausted"]')).not.toBeNull();

      // Shared driver instances and failed refresh each surface next steps.
      click(port("codex"));
      expect(inspector().querySelector('[data-shared-driver="codex"]')?.textContent).toContain(
        "2 configured instances",
      );
      expect(inspector().querySelector('[data-next-step="refresh-failed"]')).not.toBeNull();

      click(port("codex-work"));
      expect(inspector().querySelector('[data-next-step="quota-unsupported"]')).not.toBeNull();

      // Unknown owner keeps seats inert and offers an intelligible next step.
      click(container.querySelector('[data-grid-consumer="unloaded-root"]'));
      expect(inspector().querySelector('[data-next-step="unknown-owner"]')).not.toBeNull();

      // Switch to Roster preview: live load stays separate from planned seats and warnings carry trace attributes.
      preview();
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("6 / 6 connected");
      expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe(
        "Cannot run as planned",
      );
      expect(port("glm").querySelector("[data-planned-count]")?.textContent).toBe(
        "4 planned seats",
      );
      expect(port("glm").querySelector("[data-live-load]")?.textContent).toBe("2 live");
      expect(port("claudeAgent").dataset.variant).toBe("row");
      expect(port("claudeAgent").hasAttribute("data-quota-exhausted")).toBe(true);
      expect(
        port("claudeAgent")
          .querySelector('[data-quota-row-window="7d"]')
          ?.hasAttribute("data-exhausted"),
      ).toBe(true);
      expect(port("claudeAgent").textContent).toContain("Resets in 2h 40m");

      // Antigravity row and slot inspector apply the Claude/GPT family for claude-opus.
      expect(port("antigravity").dataset.modelFamily).toBe("Claude/GPT");
      expect(port("antigravity").textContent).toContain("5% left");
      click(container.querySelector('[data-roster-seat-card="family"]'));
      expect(inspector().querySelector('[data-quota-family="Claude/GPT"]')).not.toBeNull();
      expect(
        inspector()
          .querySelector('[data-quota-window="gemini-weekly"]')
          ?.getAttribute("data-applicable"),
      ).toBe("false");
      expect(
        inspector()
          .querySelector('[data-quota-window="third-party-weekly"]')
          ?.hasAttribute("data-tightest"),
      ).toBe(true);

      // PlanReadiness warnings expose traceability attributes for provider, Diagnostics and Settings.
      const exhaustedWarning = container.querySelector<HTMLElement>(
        '[data-plan-warnings] [data-warning="quota-exhausted"]',
      )!;
      expect(exhaustedWarning.dataset.warningSource).toBe("instance:claudeAgent");
      expect(exhaustedWarning.dataset.warningSlot).toBe("writing");
      expect(exhaustedWarning.dataset.warningProvider).toBe("claudeAgent");
      expect(exhaustedWarning.dataset.warningDiagnostics).toBe("provider-health");
      expect(exhaustedWarning.dataset.warningSettingsTab).toBe("providers");
      const originalSettings = useCockpitStore.getState().settings;
      click(exhaustedWarning.querySelector("[data-show-diagnostics]"));
      expect(document.activeElement?.getAttribute("data-diag-nav-instance")).toBe("claudeAgent");
      expect(document.activeElement?.getAttribute("data-diag-nav")).toBe("limits");
      click(exhaustedWarning.querySelector("[data-compare-warning]"));
      expect(
        container.querySelector("[data-roster-alternatives]")?.getAttribute("data-slot-id"),
      ).toBe("writing");
      expect(inspector().dataset.inspectorKey).toBe("writing");
      expect(inspector().querySelector("[data-compare-slot]")?.getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(useCockpitStore.getState().settings).toBe(originalSettings);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the grid free of horizontal card trains and decorative motion", () => {
    const rule = (selector: string) => GRID_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(GRID_CSS).not.toMatch(/overflow-x:\s*auto/);
    expect(GRID_CSS).not.toMatch(/rgba\(|@keyframes|backdrop/);
    expect(rule(".syn-grid-port")).toContain("height: var(--grid-row-h);");
    expect(rule(".syn-grid-routes")).toContain(
      "height: calc(var(--grid-row-h) * var(--grid-route-rows, 1));",
    );
    expect(rule(".syn-grid-frame")).toContain("container-type: inline-size;");
    expect(rule(".syn-grid-route-bloom")).toContain("var(--hud-glow-scale, 1)");
    expect(rule(".syn-grid-port:focus-visible")).toContain(
      "outline: 2px solid var(--ink-primary);",
    );
  });
});
