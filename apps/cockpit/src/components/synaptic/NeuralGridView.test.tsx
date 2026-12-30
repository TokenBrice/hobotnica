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

import { getT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../../state/serverConfigReducer.ts";
import { dismissTopEscapeLayer } from "../../state/escapeLayers.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import { registerVoiceBridge } from "../../state/voiceBridge.ts";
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
  makeGridAntigravityProvider,
  makeGridAntigravityQuotaWindows,
  makeGridClaudeProvider,
  makeGridCodexProvider,
  makeGridCodexWorkProvider,
  makeGridDeepseekProvider,
  makeGridGlmProvider,
  makeGridSettings as makeSettings,
} from "../../testUtils/neuralGridFixtures.ts";
import {
  getActiveProviderSettingsTarget,
  clearProviderSettingsTarget,
} from "../providerSettingsTarget.ts";
import { quotaCaption } from "./NeuralGridInspectors.tsx";
import { buildMeshEntries } from "./NeuralGridParts.tsx";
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
      expect(document.activeElement?.getAttribute("data-diag-nav")).toBe("connections");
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
      for (const [id, expectedText, cardState] of [
        ["codex", "Not authenticated", "auth"],
        ["broken", "Unavailable", "unavailable"],
      ] as const) {
        const card = port(id);
        expect(card.dataset.cardState).toBe(cardState);
        expect(card.textContent).not.toContain("%");
        expect(card.hasAttribute("data-quota-exhausted")).toBe(false);
        click(card);
        expect(inspector().textContent).toContain(expectedText);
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
      expect(port(id).dataset.modelFamily).toBe("Gemini");
      expect(port(id).hasAttribute("data-quota-exhausted")).toBe(true);
      expect(port(id).querySelector('[data-secondary-pool="Claude/GPT"]')?.textContent).toContain(
        "50%",
      );
      // Clicking the default-model roster slot scopes the slot inspector to the limiting family.
      click(container.querySelector('[data-roster-seat-card="provider-default"]'));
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
    expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe("Tight");
    const warnings = container.querySelector("[data-plan-warnings]")!;
    expect(warnings.querySelectorAll('[data-warning="refresh-failed"]')).toHaveLength(3);
    for (const provider of providers)
      expect(
        warnings.querySelector('[data-show-diagnostics="' + provider.instanceId + '"]'),
      ).not.toBeNull();
    expect(warnings.textContent).toContain("model refresh failed");
  });

  it("renders provider capacity cards with pace ticks, slim failover strip, collapsible inspector, and diagnostics", async () => {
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

    // Capacity card renders horizontal remaining bar with passive pace tick and <= 20% Low quota state.
    expect(port("codex").dataset.cardState).toBe("low");
    expect(port("codex").textContent).toContain("12%");
    expect(port("codex").textContent).not.toContain("88%");
    expect(port("codex").querySelector("[data-pace-tick]")).not.toBeNull();
    expect(port("codex").querySelector("[data-behind-pace-note]")).toBeNull();

    // Collapsible Inspector is closed by default so cards span full width; clicking a card opens it.
    expect(port("codex").getAttribute("aria-pressed")).toBe("false");
    expect(inspector()).toBeNull();
    click(port("codex"));
    expect(port("codex").getAttribute("aria-pressed")).toBe("true");
    expect(inspector().dataset.inspectorKey).toBe("instance:codex");
    expect(inspector().textContent).toContain("12% left");
    expect(inspector().textContent).toContain("Low quota");
    expect(inspector().textContent).toContain("5h session · Resets in 2h 10m");
    expect(inspector().textContent).toContain("#1 of 2");
    expect(inspector().textContent).toContain("Codex → Claude");

    // Unknown quota renders hatched track stamped Unknown (never 0% exhausted).
    expect(port("claudeAgent").dataset.cardState).toBe("unknown");
    expect(port("claudeAgent").textContent).toContain("Unknown");
    expect(port("claudeAgent").hasAttribute("data-quota-exhausted")).toBe(false);
    click(port("claudeAgent"));
    expect(inspector().textContent).toContain("#2 of 2");
    expect(inspector().textContent).toContain(
      "Quota unreported. Check the provider before adding seats.",
    );

    expect(port("gemini").dataset.cardState).toBe("auth");
    expect(port("gemini").textContent).toContain("Needs Auth");
    expect(port("gemini").textContent).toContain("Not authenticated");
    click(port("gemini"));
    expect(inspector().textContent).toContain("Not authenticated. Sign in before adding seats.");

    // Failover links live in the slim 429 Failover strip, not duplicated on calm card footers.
    expect(
      container.querySelectorAll("[data-failover-chain] [data-chain-link][data-linked]"),
    ).toHaveLength(1);

    // Diagnostics trigger in command header opens the runtime-only Diagnostics console
    // (1 idle link + 1 auth fault = 2 runtime issues; low quota on Codex is NOT counted here).
    const diagnostics = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    expect(diagnostics.open).toBe(false);
    expect(diagnostics.querySelector("[data-diagnostics-issues]")?.textContent).toBe("2 issues");
    act(() => useCockpitStore.setState({ connectionState: "connected" }));
    expect(diagnostics.querySelector("[data-diagnostics-issues]")?.textContent).toBe("1 issue");
    click(container.querySelector("[data-grid-open-diagnostics]"));
    expect(diagnostics.open).toBe(true);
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

    // All configured providers + extra unattributed sources appear together in the capacity matrix.
    const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-provider-card]")).map(
      (entry) => entry.dataset.providerCard,
    );
    expect(cards).toEqual(["codex", "claudeAgent", "gemini", "gemini-work", "ghost", "unknown"]);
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
    ]).toEqual(["2", "2", undefined, undefined, "1", "1"]);
    expect(port("codex").textContent).toContain("1 root · 1 seat · 1 paused");

    const total = (key: string) =>
      container.querySelector(`[data-grid-total="${key}"] .syn-grid-kpi-val`)?.textContent;
    // Active load combines running roots + active seats; zero-count conditional KPIs stay hidden.
    expect([total("seats"), total("paused"), total("pending")]).toEqual(["6", "1", undefined]);
    expect(container.querySelector('[data-grid-total="unreported"]')).toBeNull();
    // Ghost and the ambiguous driver carry two seats no configured provider can claim.
    expect(total("unattributed")).toBe("2");
    expect(total("providers")).toBe("2/4");

    const consumers = Array.from(container.querySelectorAll<HTMLElement>("[data-grid-consumer]"));
    expect(consumers.map((entry) => entry.dataset.gridConsumer)).toEqual(["root-a", "root-b"]);
    expect(
      container.querySelector('[data-matrix-cell="root-a:instance:codex"]')?.textContent,
    ).toContain("3");
    expect(
      container.querySelector('[data-matrix-cell="root-a:instance:claudeAgent"]')?.textContent,
    ).toContain("2");

    click(port("codex"));
    expect(
      inspector().querySelector('[data-affected-thread="root-a"] [data-share]')?.textContent,
    ).toBe("2 of 4 seats · root");
    click(inspector().querySelector('[data-open-beside="root-a"]'));
    expect(openBeside).toHaveBeenCalledWith("root-a");
    click(inspector().querySelector('[data-open-thread="root-a"]'));
    expect(selectThread).toHaveBeenCalledWith("root-a");

    // Reverse lookup: selecting a mission lights every provider card it uses.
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
    expect(container.textContent).toContain("Ville");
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

    expect(
      container.querySelector('[data-grid-total="limited"] .syn-grid-kpi-val')?.textContent,
    ).toBe("1");
    const consumer = container.querySelector<HTMLElement>('[data-grid-consumer="limited"]')!;
    expect(consumer.hasAttribute("data-limited")).toBe(true);
    expect(port("claudeAgent").textContent).toContain("1 root · 1 limited");
    expect(
      container.querySelector('[data-matrix-cell="limited:instance:claudeAgent"]')?.textContent,
    ).toContain("429");
    // No offer is fetched while the collapsible inspector is closed.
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
      "Codex → Claude",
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

    // The root recovers elsewhere and settles (inspector closes), then hits the limit again without resurrecting recovery.
    act(() => seedThreads([{ ...limited, status: "completed", lastErrorClass: null }]));
    expect(inspector()).toBeNull();
    act(() => seedThreads([limited]));
    expect(inspector()).toBeNull();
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
      container.querySelector(`[data-grid-total="${key}"] .syn-grid-kpi-val`)?.textContent;
    expect([total("unreported"), total("pending")]).toEqual(["2", undefined]);
    click(container.querySelector('[data-grid-consumer="root-b"]'));
    expect(inspector().querySelector("[data-unreported-seats]")?.textContent).toContain(
      "2 more live seats not loaded yet",
    );

    const elsewhere = container.querySelector<HTMLElement>("[data-grid-pending-elsewhere]")!;
    expect(elsewhere.textContent).toContain("1 request in other projects");
    click(elsewhere);
    expect(container.querySelector<HTMLSelectElement>("[data-grid-scope]")?.value).toBe("");
    expect(total("pending")).toBe("1");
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
    click(port("codex"));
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
      expect(port("grok").textContent).toContain("100%");
      expect(port("glm-acp").textContent).toContain("34%");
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
    click(port("deepseek"));
    expect(inspector().textContent).toContain("Caelestia");
    expect(inspector().textContent).not.toContain("Quota unreported");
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
    expect(port("grok").textContent).toContain("1h");
    click(port("grok"));
    expect(inspector().textContent).toContain("Weekly · Resets in 1h");
    act(() => vi.advanceTimersByTime(60_000));
    expect(port("grok").textContent).toContain("59m");
    expect(inspector().textContent).toContain("Weekly · Resets in 59m");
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
    click(port("codex"));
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

  it("wakes for the provider whose reading ages first, not the newest one", () => {
    vi.useFakeTimers();
    const now = Date.parse(T0);
    vi.setSystemTime(new Date(now));
    seedStore(makeSettings());
    const checkedMinutesAgo = (minutes: number) => ({
      checkedAt: new Date(now - minutes * 60_000).toISOString(),
      windows: [{ id: "5h", kind: "session" as const, label: "5h session", usedPercent: 10 }],
    });
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [
        makeProvider({ usageLimits: checkedMinutesAgo(65) }),
        makeClaudeProvider({ usageLimits: checkedMinutesAgo(359) }),
      ],
    });
    render();
    click(port("claudeAgent"));
    const freshness = () =>
      inspector().querySelector<HTMLElement>("[data-quota-freshness]")!.dataset.quotaFreshness;
    expect(freshness()).toBe("live");
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(60_000));
    expect(freshness()).toBe("stale");
    expect(vi.getTimerCount()).toBe(1);
    act(() => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("closes the roster editor before the Inspector and yields Escape to voice capture", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    useCockpitStore.setState({ connectionState: "connected", providers: [makeProvider()] });
    render();
    const editor = () => container.querySelector("[data-roster-inline-editor]");
    // The path App takes for an Escape forwarded from a focused render frame.
    const forwardEscape = () => {
      let claimed = false;
      act(() => {
        claimed = dismissTopEscapeLayer();
      });
      return claimed;
    };
    click(findButtonByText(container, "Edit Roster"));
    click(port("codex"));
    expect(inspector()).not.toBeNull();

    const releaseVoice = registerVoiceBridge({
      cancelActive: () => true,
      onRuntimeReset: vi.fn(),
    });
    expect(forwardEscape()).toBe(true);
    expect(editor()).not.toBeNull();
    releaseVoice();

    expect(forwardEscape()).toBe(true);
    expect(editor()).toBeNull();
    expect(inspector()).not.toBeNull();
    expect(forwardEscape()).toBe(true);
    expect(inspector()).toBeNull();
    expect(forwardEscape()).toBe(false);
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
      container.querySelector('[data-matrix-cell="proj-1:instance:codex"]')?.textContent,
    ).toContain("3");
    const rows = () =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-index-row]")).map(
        (row) => row.dataset.indexRow,
      );
    expect(rows()[0]).toBe("t-3");
    click(container.querySelector('[data-index-sort="title"]'));
    expect(rows().slice(0, 2)).toEqual(["t-9", "t-8"]);
    click(container.querySelector('[data-index-row="t-8"] button'));
    expect(inspector().dataset.inspectorKey).toBe("t-8");
    click(container.querySelector('[data-grid-project="proj-1"]'));
    expect(inspector().dataset.gridInspector).toBe("project");
    expect(inspector().textContent).toContain("Thread G");
  });

  it("renders the always-live roster workbench, inspects slots, and saves an inline edit", async () => {
    const updateSettings = seedStore(
      makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }),
    );
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    render();

    // Always-live Roster Workbench uses compact horizontal tabs and flat 1-row footer.
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.dataset.rosterTab)).toEqual(["review-council", "security-sweep"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[0]!.textContent).toContain("Review Council");
    expect(tabs[0]!.textContent).toContain("3");
    expect(container.querySelector('[data-wave-spec-hub="review-council"]')?.textContent).toContain(
      "Parallel · 2 · Wake when all settle",
    );

    const blueprint = container.querySelector('[data-roster-blueprint="review-council"]')!;
    const critic = blueprint.querySelector('[data-roster-seat-card="seat-1"]')!;
    expect(critic.textContent).toContain("critic");
    expect(critic.textContent).toContain("Codex · GPT 6.2 Astra");
    expect(critic.textContent).toContain("Full access · Worktree");
    const planner = blueprint.querySelector('[data-roster-seat-card="seat-2"]')!;
    expect(planner.textContent).toContain("×2");
    expect(planner.textContent).toContain("Read only");
    expect(port("claudeAgent").querySelector("[data-planned-count]")?.textContent).toBe(
      "2 planned",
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
    click(sweepSeat);
    expect(inspector().textContent).toContain("Inherited from the launching thread (unresolved)");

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
    expect(container.querySelector('[data-roster-tab="security-sweep"]')?.textContent).toContain(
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

    expect(container.querySelector("[data-readiness]")?.textContent).toBe("Check 5 items");
    expect(
      container.querySelector('[data-roster-tab="big-wave"]')?.getAttribute("data-roster-fit"),
    ).toBe("blocked");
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
    expect(container.querySelector("[data-roster-architect]")?.textContent).toContain("draft");
    const useInDraft = container.querySelector<HTMLButtonElement>("[data-roster-use-in-draft]")!;
    expect(useInDraft.disabled).toBe(true);
    expect(useInDraft.title).toBe("Save or discard the roster edits first");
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
    const flagged = (slot: string) =>
      container.querySelector(`[data-roster-seat-card="${slot}"] .syn-grid-flag`)?.textContent;
    expect([flagged("left"), flagged("right"), flagged("fine")]).toEqual([
      "check",
      "check",
      "90% left",
    ]);
    expect(
      container.querySelector('[data-roster-tab="pair"] .syn-roster-fit-badge')?.textContent,
    ).toBe("2 slots blocked");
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

    const save = findButtonByText(editor, "Save roster")!;
    for (const invalidId of ["triage--pod", "Triage_Pod", "a".repeat(65)]) {
      act(() => setNativeValue(input("Roster ID"), invalidId));
      expect(save.disabled).toBe(true);
    }
    const id = "a".repeat(64);
    const name = "b".repeat(100);
    act(() => setNativeValue(input("Roster ID"), id));
    act(() => setNativeValue(input("Roster name"), name + "b"));
    expect(save.disabled).toBe(true);
    act(() => setNativeValue(input("Roster name"), name));
    expect(save.disabled).toBe(false);

    await act(async () => {
      save.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(updateSettings).toHaveBeenCalledWith({
      patch: {
        teamRosters: [
          {
            id,
            name,
            keywords: ["triage pod"],
            seats: [{ id: "seat-1", count: 1 }],
          },
        ],
      },
    });
    expect(container.querySelector(`[data-roster-blueprint="${id}"]`)).not.toBeNull();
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
    expect(container.textContent).toContain("Reconnecting");

    const release = container.querySelector("[data-service-release]")!;
    expect(release.textContent).toContain("v0.3.8");
    expect(release.textContent).toContain("7ba5353 · art-42");
    expect(release.textContent).toContain("systemd --user service");

    click(findButtonByText(guard, "Bridge"));
    click(findButtonByText(release, "General"));
    click(findButtonByText(release, "Keybindings"));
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

    const linkedChainHops = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>("[data-failover-chain] [data-chain-hop]"),
      ).map((step) => [
        step.dataset.chainHop,
        step.querySelector("[data-chain-link][data-linked]") !== null,
      ]);
    expect(linkedChainHops()).toEqual([
      ["codex", false],
      ["claudeAgent", true],
      ["codex-work", true],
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
    expect(linkedChainHops()).toEqual([
      ["codex", false],
      ["codex-work", true],
      ["claudeAgent", false],
    ]);

    act(() => {
      useCockpitStore.setState({ settings: makeSettings({ quotaFailoverMode: "manual" }) });
    });
    expect(
      container.querySelectorAll("[data-failover-chain] [data-chain-link][data-linked]"),
    ).toHaveLength(0);
    expect(container.querySelectorAll("[data-provider-card]")).toHaveLength(4);
  });

  it("renders 5h and 7d bars, tones by the tightest window, and surfaces refresh errors", () => {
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

    expect(port("codex").textContent).toContain("60%");
    expect(port("codex").textContent).toContain("5%");
    expect(
      port("codex").querySelector('[data-quota-row-window="7d"]')?.getAttribute("data-tone"),
    ).toBe("fail");
    click(port("codex"));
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

    expect(port("claudeAgent").dataset.cardState).toBe("refresh-failed");
    expect(port("claudeAgent").textContent).toContain("Refresh failed");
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

  it("keeps behind-pace windows above 20% calm with a passive pace tick and triggers Low quota at <= 20%", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    try {
      // 73% used (27% remaining) with 2h10m left is behind pace, yet still above the 20% low threshold.
      const claudeBehindPace = makeClaudeProvider({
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
      // 80% used (20% remaining) crosses the <= 20% low quota threshold.
      const codexLow = makeProvider({
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "5h",
              kind: "session",
              label: "5h session",
              usedPercent: 80,
              resetsAt: "2026-11-27T12:10:00.000Z",
            },
          ],
        },
      });
      seedStore(makeSettings());
      useCockpitStore.setState({ providers: [claudeBehindPace, codexLow] });
      render();

      expect(port("claudeAgent").dataset.cardState).toBe("healthy");
      expect(port("claudeAgent").textContent).toContain("27%");
      expect(port("claudeAgent").textContent).not.toContain("Low quota");
      expect(port("claudeAgent").querySelector("[data-pace-tick]")).not.toBeNull();
      expect(port("claudeAgent").querySelector("[data-behind-pace-note]")).toBeNull();
      click(port("claudeAgent"));
      expect(inspector().querySelector("[data-pace-advisory]")?.textContent).toContain(
        "Burn pace is ahead of window elapsed time",
      );

      expect(port("codex").dataset.cardState).toBe("low");
      expect(port("codex").textContent).toContain("Low quota");
      expect(port("codex").textContent).toContain("20%");
    } finally {
      vi.useRealTimers();
    }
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

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => [tab.dataset.rosterTab, tab.dataset.rosterSource])).toEqual([
      ["review-council", "local"],
      ["repo-audit", "repo"],
      ["review-council", "repo"],
    ]);
    expect(tabs[1]!.textContent).toContain("hobotnica.json");
    expect(tabs[2]!.textContent).toContain("shadowed");
    expect(container.textContent).toContain("2 from hobotnica.json");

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
    click(port("codex"));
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

  it.each([
    { change: "changed", teamRosters: [{ ...REVIEW_COUNCIL, maxParallel: 1 }] },
    { change: "deleted", teamRosters: [] },
  ])(
    "keeps the inline draft when Settings $change the roster during editing",
    ({ teamRosters }) => {
      const updateSettings = seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
      render();
      click(findButtonByText(container, "Edit Roster"));
      const editor = container.querySelector("[data-roster-inline-editor]")!;
      const name = editor.querySelector<HTMLInputElement>('input[aria-label="Roster name"]')!;
      act(() => setNativeValue(name, "My draft"));
      act(() => useCockpitStore.setState({ settings: makeSettings({ teamRosters }) }));
      click(findButtonByText(editor, "Save roster"));
      expect(updateSettings).not.toHaveBeenCalled();
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain("changed elsewhere");
      expect(name.value).toBe("My draft");
      expect(name.disabled).toBe(false);
    },
  );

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

  it("renders orthogonal HTTP 429 failover chain with active spillover handoff and clickable hops", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS);
    try {
      const claudeExhausted = makeClaudeProvider({
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "5h",
              kind: "session",
              label: "5h",
              usedPercent: 100,
              resetsAt: new Date(T0_MS + 78 * 60_000).toISOString(),
            },
          ],
        },
      });
      const codexHealthy = makeProvider({
        usageLimits: {
          checkedAt: T0,
          windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 22 }],
        },
      });
      const glmLow = makeProvider({
        instanceId: "glm",
        driver: "glm",
        displayName: "GLM",
        usageLimits: {
          checkedAt: T0,
          windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 86 }],
        },
      });
      seedStore(
        makeSettings({
          quotaFailoverMode: "cross-provider",
          defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          quotaFailoverChain: [
            { instanceId: "codex", model: "gpt-6.2-astra" },
            { instanceId: "glm", model: "glm-5" },
          ],
        }),
      );
      useCockpitStore.setState({
        connectionState: "connected",
        providers: [claudeExhausted, codexHealthy, glmLow],
      });
      render();

      const chain = container.querySelector("[data-failover-chain]")!;
      expect(chain.getAttribute("data-failover-mode")).toBe("cross-provider");
      expect(
        Array.from(chain.querySelectorAll<HTMLElement>("[data-chain-hop]")).map(
          (hop) => hop.dataset.chainHop,
        ),
      ).toEqual(["claudeAgent", "codex", "glm"]);
      expect(chain.querySelector("[data-spillover]")?.textContent).toContain("429 fallback");
      expect(chain.querySelector('[data-chain-hop="codex"]')?.textContent).toContain("Next on 429");
      expect(port("claudeAgent").querySelector("[data-failover-spillover]")?.textContent).toBe(
        "On 429 → #2 Codex",
      );
      expect(port("codex").querySelector("[data-failover-catching]")?.textContent).toBe(
        "Fallback for #1 on 429",
      );
      // Connectors attach to the leading edge of steps index > 0 (never dangling at step 1's end).
      const chainSteps = Array.from(chain.querySelectorAll<HTMLElement>("[data-chain-hop]"));
      expect(chainSteps[0]!.querySelector("[data-chain-link]")).toBeNull();
      expect(chainSteps[1]!.firstElementChild?.hasAttribute("data-chain-link")).toBe(true);
      expect(chainSteps[2]!.firstElementChild?.hasAttribute("data-chain-link")).toBe(true);

      // Clicking a hop in the chain selects that provider card and updates SourceInspector.
      click(chain.querySelector('[data-chain-hop="glm"] button'));
      expect(port("glm").getAttribute("aria-pressed")).toBe("true");
      expect(inspector().dataset.inspectorKey).toBe("instance:glm");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps focus on a provider card when live telemetry changes and drops it once focus leaves", async () => {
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

    port("codex").focus();
    telemetry({ c: claudeSeat, x: codexSeat });
    expect(document.activeElement).toBe(port("codex"));
    expect(port("codex").querySelector<HTMLElement>("[data-live-count]")?.dataset.liveCount).toBe(
      "1",
    );

    // A mouse click elsewhere drops focus to the page; subsequent updates never steal focus back.
    act(() => port("codex").blur());
    await flushMicrotasks();
    expect(document.activeElement).toBe(document.body);
    telemetry({});
    expect(document.activeElement).toBe(document.body);
  });

  it("highlights engaged providers when selecting a mission row in the routing matrix", () => {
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

    expect(port("codex").getAttribute("aria-pressed")).toBe("false");
    click(container.querySelector('[data-grid-consumer="root-b"]'));
    expect(port("claudeAgent").hasAttribute("data-lit")).toBe(true);
    expect(port("codex").hasAttribute("data-lit")).toBe(false);
    expect(inspector().dataset.gridInspector).toBe("consumer");
  });

  it("walks saved rosters with arrow keys from one tab stop and flags the edited one", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }));
    render();
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal");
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
    expect(container.querySelector('[data-wave-spec-hub="review-council"]')).not.toBeNull();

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
  });

  it("distinguishes connected providers from exhausted allowances, failed refreshes, shared drivers, unknown owners and prepaid accounts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 5 * 60_000);
    try {
      const sixProviders = [
        makeGridGlmProvider(),
        makeGridClaudeProvider(),
        makeGridCodexProvider({ modelRefreshError: "codex models: timed out" }),
        makeGridCodexWorkProvider({
          usageLimits: { checkedAt: T0, windows: [], unavailable: { reason: "unsupported" } },
        }),
        makeGridAntigravityProvider({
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
          windows: makeGridAntigravityQuotaWindows({
            geminiSession: 5,
            geminiWeekly: 15,
            thirdPartySession: 10,
            thirdPartyWeekly: 95,
          }),
        }),
        makeGridDeepseekProvider(),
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

      // Header distinguishes 6/6 connected from exhausted allowance and failed refresh.
      expect(container.querySelector("[data-grid-connected]")?.textContent).toBe("6/6");
      expect(container.querySelector("[data-grid-exhausted]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-refresh-failed]")?.textContent).toBe("1");
      expect(container.querySelector("[data-grid-roster-status]")?.textContent).toBe(
        "1 slot blocked",
      );

      // GLM card renders both 5H/7D horizontal bars with tighter 7D emphasized and planned seats visible.
      const glmCard = port("glm");
      expect(glmCard.querySelector('[data-quota-row-window="5h"]')?.textContent).toContain("88%");
      expect(
        glmCard.querySelector('[data-quota-row-window="7d"]')?.hasAttribute("data-tightest"),
      ).toBe(true);
      expect(glmCard.querySelector('[data-quota-row-window="7d"]')?.textContent).toContain("34%");
      expect(glmCard.querySelector("[data-planned-count]")?.textContent).toBe("4 planned");

      // DeepSeek card renders USD balance ledger with explicit No daily reading (never $0.00).
      const deepseekCard = port("deepseek");
      expect(deepseekCard.dataset.cardState).toBe("prepaid");
      expect(deepseekCard.textContent).toContain("$34.73");
      expect(deepseekCard.textContent).toContain("USD balance");
      expect(deepseekCard.textContent).toContain("No daily reading");
      expect(deepseekCard.textContent).not.toContain("$0.00");
      click(deepseekCard);
      expect(inspector().querySelector('[data-next-step="prepaid-no-daily"]')).not.toBeNull();

      // Claude card shows exhausted state with countdown and next step.
      const claudeCard = port("claudeAgent");
      expect(claudeCard.dataset.cardState).toBe("exhausted");
      expect(claudeCard.hasAttribute("data-quota-exhausted")).toBe(true);
      expect(
        claudeCard.querySelector('[data-quota-row-window="7d"]')?.hasAttribute("data-exhausted"),
      ).toBe(true);
      expect(claudeCard.textContent).toContain("Resets in 2h 40m");
      click(claudeCard);
      expect(inspector().querySelector('[data-next-step="exhausted"]')).not.toBeNull();

      // Shared driver instances and failed refresh each surface next steps; unsupported is hatched, never exhausted.
      click(port("codex"));
      expect(inspector().querySelector('[data-shared-driver="codex"]')?.textContent).toContain(
        "2 configured instances",
      );
      expect(inspector().querySelector('[data-next-step="refresh-failed"]')).not.toBeNull();

      expect(port("codex-work").dataset.cardState).toBe("unknown");
      expect(port("codex-work").hasAttribute("data-quota-exhausted")).toBe(false);
      expect(port("codex-work").textContent).toContain("CLI does not report quota windows");
      click(port("codex-work"));
      expect(inspector().querySelector('[data-next-step="quota-unsupported"]')).not.toBeNull();

      // Unknown owner keeps seats inert and offers an intelligible next step.
      click(container.querySelector('[data-grid-consumer="unloaded-root"]'));
      expect(inspector().querySelector('[data-next-step="unknown-owner"]')).not.toBeNull();

      // Live Antigravity card stays decoupled from roster preview (default Gemini family + Claude/GPT secondary pool chip),
      // while clicking the Claude/GPT roster slot scopes SlotInspector to Claude/GPT.
      expect(port("antigravity").dataset.modelFamily).toBe("Gemini");
      expect(port("antigravity").textContent).toContain("85%");
      expect(
        port("antigravity").querySelector('[data-secondary-pool="Claude/GPT"]')?.textContent,
      ).toContain("5%");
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

      // Quota warnings stay out of runtime-only Diagnostics and Compare Alternatives never writes settings.
      const exhaustedWarning = container.querySelector<HTMLElement>(
        '[data-plan-warnings] [data-warning="quota-exhausted"]',
      )!;
      expect(exhaustedWarning.dataset.warningSource).toBe("instance:claudeAgent");
      expect(exhaustedWarning.dataset.warningSlot).toBe("writing");
      expect(exhaustedWarning.dataset.warningProvider).toBe("claudeAgent");
      expect(exhaustedWarning.dataset.warningDiagnostics).toBeUndefined();
      expect(exhaustedWarning.querySelector("[data-show-diagnostics]")).toBeNull();
      expect(exhaustedWarning.dataset.warningSettingsTab).toBe("providers");
      const originalSettings = useCockpitStore.getState().settings;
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
    expect(rule(".syn-grid-hero-title")).toContain("font-family: var(--font-display);");
    expect(rule(".syn-grid-frame")).toContain("container-type: inline-size;");
    expect(rule(".syn-grid-card:focus-visible")).toContain(
      "outline: 2px solid var(--ink-primary);",
    );
  });

  it("stops treating an expired native limit as exhausted in captions and mesh entries", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [
          { id: "primary", kind: "session", label: "5h", usedPercent: 10 },
          {
            id: "monthly",
            kind: "monthly",
            label: "Monthly",
            usedPercent: 100,
            resetsAt: new Date(T0_MS + 60_000).toISOString(),
          },
        ],
      },
    });
    const now = T0_MS + 60_000;
    const entryAt = (at: number) => buildMeshEntries([provider], null, {}, at)[0]!;
    expect(entryAt(T0_MS).quota?.id).toBe("monthly");
    expect(entryAt(now).quota?.id).toBe("primary");
    expect(quotaCaption(provider, getT("grid"), now)).toBe("Quota unknown");
  });

  it("scopes SlotInspector to the slot model family, keeps live cards stable, and clears expired pace ticks", () => {
    vi.useFakeTimers();
    const expiredReset = new Date(T0_MS + 2 * 3_600_000).toISOString();
    // Advance now past the 5h window reset while still within the 6h fresh reading window.
    vi.setSystemTime(T0_MS + 3 * 3_600_000);
    try {
      const antigravity = makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        models: [
          { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
          { slug: "claude-opus", name: "Claude Opus", isCustom: false, capabilities: null },
        ],
        dashboardUsageLimits: {
          checkedAt: new Date(T0_MS + 2.5 * 3_600_000).toISOString(),
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini 5h",
              usedPercent: 10,
              windowDurationMins: 300,
              resetsAt: new Date(T0_MS + 6 * 3_600_000).toISOString(),
            },
            {
              id: "third-party-5h",
              kind: "session",
              label: "Claude/GPT 5h",
              usedPercent: 100,
              windowDurationMins: 300,
              resetsAt: new Date(T0_MS + 6 * 3_600_000).toISOString(),
            },
          ],
        },
      });
      // At T0, 75% used with 2h left of 5h was behind pace (isWarning: true), with 25% remaining (not isLowRemaining).
      // At T0 + 3h, resetsAt (T0 + 2h) has passed: pace tick must clear and card must not stay stuck in LOW.
      const codexExpiredPace = makeProvider({
        instanceId: "codex",
        displayName: "Codex",
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "5h",
              kind: "session",
              label: "5h",
              usedPercent: 75,
              windowDurationMins: 300,
              resetsAt: expiredReset,
            },
          ],
        },
      });
      const claudeLow = makeClaudeProvider({
        usageLimits: {
          checkedAt: T0,
          windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 88 }],
        },
      });
      seedStore(
        makeSettings({
          teamRosters: [
            {
              id: "family-check",
              name: "Family check",
              keywords: ["family"],
              seats: [
                {
                  id: "s-ag",
                  label: "Third party",
                  target: { providerInstanceId: "antigravity", model: "claude-opus" },
                },
                { id: "s-cl", label: "Low seat", target: { providerInstanceId: "claudeAgent" } },
                { id: "s-cx", label: "Ok seat", target: { providerInstanceId: "codex" } },
              ],
            },
          ],
        }),
      );
      useCockpitStore.setState({
        connectionState: "connected",
        providers: [antigravity, codexExpiredPace, claudeLow],
      });
      render();

      // Roster slot flags use unambiguous remaining labels ("Exhausted", "{percent}% left").
      expect(
        container.querySelector('[data-roster-seat-card="s-ag"] .syn-grid-flag')?.textContent,
      ).toBe("Exhausted");
      expect(
        container.querySelector('[data-roster-seat-card="s-cl"] .syn-grid-flag')?.textContent,
      ).toBe("12% left");
      expect(
        container.querySelector('[data-roster-seat-card="s-cx"] .syn-grid-flag')?.textContent,
      ).toBe("Unknown");

      // Live Antigravity card stays on its default Gemini pool (90%) with the exhausted Claude/GPT secondary pool chip,
      // while clicking the roster slot opens SlotInspector scoped to Claude/GPT (0%).
      expect(port("antigravity").dataset.modelFamily).toBe("Gemini");
      expect(port("antigravity").textContent).toContain("90%");
      expect(
        port("antigravity").querySelector('[data-secondary-pool="Claude/GPT"]')?.textContent,
      ).toContain("0%");
      click(container.querySelector('[data-roster-seat-card="s-ag"]'));
      expect(inspector().querySelector('[data-quota-family="Claude/GPT"]')).not.toBeNull();
      expect(
        inspector()
          .querySelector('[data-quota-window="third-party-5h"]')
          ?.hasAttribute("data-exhausted"),
      ).toBe(true);
      expect(
        inspector()
          .querySelector('[data-quota-window="gemini-5h"]')
          ?.getAttribute("data-applicable"),
      ).toBe("false");

      // The expired window no longer establishes current headroom.
      const codexCard = port("codex");
      expect(codexCard.querySelector("[data-pace-tick]")).toBeNull();
      expect(codexCard.querySelector("[data-behind-pace]")).toBeNull();
      expect(codexCard.dataset.cardState).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps failover chain draft-independent, uses valid routing matrix ARIA, and navigates 3-column matrix in 2D", () => {
    const claudeDual = makeClaudeProvider({
      models: [
        { slug: "claude-opus-4-6", name: "Opus 4.6", isCustom: false, capabilities: null },
        { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "opus-7d",
            kind: "weekly",
            label: "Weekly · Opus",
            usedPercent: 100,
            modelIds: ["claude-opus-4-6"],
          },
          {
            id: "sonnet-7d",
            kind: "weekly",
            label: "Weekly · Sonnet",
            usedPercent: 20,
            modelIds: ["claude-sonnet-4-6"],
          },
        ],
      },
    });
    const extraProviders = [
      claudeDual,
      makeProvider({ instanceId: "codex", displayName: "Codex" }),
      makeProvider({ instanceId: "gemini", driver: "gemini", displayName: "Gemini" }),
      makeProvider({ instanceId: "glm", driver: "glm", displayName: "GLM" }),
      makeProvider({ instanceId: "grok", driver: "grok", displayName: "Grok" }),
      makeProvider({ instanceId: "deepseek", driver: "deepseek", displayName: "DeepSeek" }),
    ];
    seedStore(
      makeSettings({
        quotaFailoverMode: "cross-provider",
        defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
        quotaFailoverChain: [
          { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
          { instanceId: "codex", model: "gpt-6.2-astra" },
        ],
        teamRosters: [REVIEW_COUNCIL],
      }),
    );
    useCockpitStore.setState({
      connectionState: "connected",
      providers: extraProviders,
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({ key: "s1", subagentId: "s1", owningThreadId: "root-a" }),
      },
    });
    seedThreads([makeNavThread("root-a", "proj-1", { title: "Matrix ARIA" })]);
    render();

    // Same-instance model fallback renders both Claude hops; unknown Codex never catches auto 429s.
    const chain = container.querySelector("[data-failover-chain]")!;
    const hops = Array.from(chain.querySelectorAll<HTMLElement>("[data-chain-hop]"));
    expect(hops.map((hop) => `${hop.dataset.chainHop}:${hop.dataset.chainModel}`)).toEqual([
      "claudeAgent:claude-opus-4-6",
      "claudeAgent:claude-sonnet-4-6",
      "codex:gpt-6.2-astra",
    ]);
    expect(hops[1]!.textContent).toContain("Next on 429");
    expect(hops[2]!.textContent).not.toContain("Next on 429");

    // Editing an unsaved roster draft does not alter failover hops.
    click(findButtonByText(container, "Edit Roster"));
    const draftHops = Array.from(chain.querySelectorAll<HTMLElement>("[data-chain-hop]")).map(
      (hop) => `${hop.dataset.chainHop}:${hop.dataset.chainModel}`,
    );
    expect(draftHops).toEqual([
      "claudeAgent:claude-opus-4-6",
      "claudeAgent:claude-sonnet-4-6",
      "codex:gpt-6.2-astra",
    ]);

    // Routing matrix table drops invalid aria-selected on <tr> and exposes aria-label + aria-pressed on column buttons.
    const matrix = container.querySelector("[data-routing-matrix]")!;
    const row = matrix.querySelector<HTMLTableRowElement>("tbody tr")!;
    expect(row.hasAttribute("aria-selected")).toBe(false);
    const colBtn = matrix.querySelector<HTMLButtonElement>('thead button[aria-label="Codex"]')!;
    expect(colBtn.getAttribute("aria-pressed")).toBe("false");
    click(colBtn);
    expect(colBtn.getAttribute("aria-pressed")).toBe("true");
    click(matrix.querySelector('[data-grid-consumer="root-a"]'));
    expect(row.hasAttribute("data-selected")).toBe(true);
    expect(row.hasAttribute("aria-selected")).toBe(false);
    expect(colBtn.getAttribute("aria-pressed")).toBe("false");

    // 2D keyboard navigation in a 3-column provider matrix moves vertically by column count (3).
    const cards = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-provider-card]"));
    expect(cards).toHaveLength(6);
    cards.forEach((card, idx) => {
      const col = idx % 3;
      const r = Math.floor(idx / 3);
      vi.spyOn(card, "getBoundingClientRect").mockReturnValue({
        x: col * 240,
        y: r * 140,
        top: r * 140,
        left: col * 240,
        right: col * 240 + 220,
        bottom: r * 140 + 120,
        width: 220,
        height: 120,
        toJSON: () => ({}),
      });
    });

    cards[0]!.focus();
    act(() => {
      cards[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[3]);
    act(() => {
      cards[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[4]);
    act(() => {
      cards[4]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[1]);
    act(() => {
      cards[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards[0]);
  });

  it("toggles collapsible Inspector via click, close button and Escape with focus restoration", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [makeProvider(), makeClaudeProvider()],
    });
    render();

    // Closed by default so cards span 100% width.
    expect(inspector()).toBeNull();
    expect(container.querySelector("[data-inspector-open]")).toBeNull();

    // Click opens, second click toggles closed.
    port("codex").focus();
    click(port("codex"));
    expect(inspector().dataset.inspectorKey).toBe("instance:codex");
    expect(container.querySelector('[data-inspector-open="true"]')).not.toBeNull();
    click(port("codex"));
    expect(inspector()).toBeNull();

    // Close button closes and restores focus to the trigger card.
    port("claudeAgent").focus();
    click(port("claudeAgent"));
    expect(inspector().dataset.inspectorKey).toBe("instance:claudeAgent");
    click(inspector().querySelector("[data-close-inspector]"));
    expect(inspector()).toBeNull();
    expect(document.activeElement).toBe(port("claudeAgent"));

    // Escape closes the Inspector and stops propagation so Grid itself stays open.
    port("codex").focus();
    click(port("codex"));
    expect(inspector()).not.toBeNull();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(escape);
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(inspector()).toBeNull();
    expect(document.activeElement).toBe(port("codex"));
  });

  it("deduplicates FailoverPolicy chain, opens provider settings from Configure, hides idle routing columns by default, and refreshes from command bar", async () => {
    const antigravity = makeGridAntigravityProvider();
    const deepseek = makeGridDeepseekProvider();
    const glm = makeGridGlmProvider({ instanceId: "glm-acp", displayName: "GLM" });
    const codex = makeProvider({ instanceId: "codex", displayName: "Codex" });
    const refreshProviders = vi.fn(async () => [antigravity, deepseek, glm, codex]);

    // Raw settings intentionally duplicate antigravity in quotaFailoverChain to verify deduplication.
    seedStore(
      makeSettings({
        quotaFailoverMode: "cross-provider",
        defaultModelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
        quotaFailoverChain: [
          { instanceId: "deepseek", model: "deepseek-chat" },
          { instanceId: "glm-acp", model: "glm-5" },
          { instanceId: "antigravity", model: "gemini-4-neon" },
        ],
      }),
    );
    useCockpitStore.setState({
      connectionState: "connected",
      providers: [antigravity, deepseek, glm, codex],
      refreshProviders,
      subagentTelemetryByKey: {
        s1: makeTelemetryEntry({
          key: "s1",
          subagentId: "s1",
          owningThreadId: "root-a",
          providerInstanceId: "glm-acp",
          providerDriver: "glm",
        }),
      },
    });
    seedThreads([makeNavThread("root-a", "proj-1", { title: "Subpolar specs" })]);
    const onOpenSettingsTab = vi.fn();
    render({ onOpenSettingsTab });

    // Top command bar Refresh triggers provider refresh directly from the main view.
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-grid-refresh]")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });

    // Slim Failover Strip Configure button opens Provider settings tab.
    click(container.querySelector("[data-failover-configure]"));
    expect(onOpenSettingsTab).toHaveBeenCalledWith("providers");

    // Inspector FailoverPolicy reports 1-based #3 of 3 matching the card/strip, without duplicate Antigravity.
    click(port("glm-acp"));
    const policyText = inspector().querySelector("[data-failover-policy]")?.textContent ?? "";
    expect(policyText).toContain("#3 of 3");
    expect(policyText).toContain("Antigravity → DeepSeek → GLM");
    expect(policyText.match(/Antigravity/gu)).toHaveLength(1);

    // Live Routing hides the 3 idle provider columns by default and expands/collapses on demand.
    const matrix = container.querySelector("[data-routing-matrix]")!;
    const colLabels = () =>
      Array.from(matrix.querySelectorAll<HTMLButtonElement>("thead button[aria-label]")).map(
        (btn) => btn.getAttribute("aria-label"),
      );
    expect(colLabels()).toEqual(["GLM"]);
    const idleToggle = matrix.querySelector<HTMLButtonElement>("[data-routing-toggle-idle]")!;
    expect(idleToggle.textContent).toContain("+3 idle providers");
    click(idleToggle);
    expect(colLabels()).toEqual(["Antigravity", "DeepSeek", "GLM", "Codex"]);
    expect(idleToggle.textContent).toContain("Hide idle providers");
    click(idleToggle);
    expect(colLabels()).toEqual(["GLM"]);
  });
});
