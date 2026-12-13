// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WireServerConfig,
  WireServerSettings,
  WireTeamRoster,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../../state/serverConfigReducer.ts";
import { NEW_THREAD_DRAFT_KEY } from "../../state/store/pendingLaunch.ts";
import {
  findButtonByText,
  flushMicrotasks,
  makeClaudeProvider,
  makeProject,
  makeProvider,
  makeTelemetryEntry,
  setNativeValue,
  T0,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { NeuralGridView } from "./NeuralGridView.tsx";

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

describe("NeuralGridView", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const render = (onOpenSettingsTab?: (tab: string) => void) =>
    act(() => {
      root.render(<NeuralGridView onOpenSettingsTab={onOpenSettingsTab} />);
    });

  it("renders chamfered provider cards with dual-track quota dials, conduits, and a refresh trigger", async () => {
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

    const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-provider-card]"));
    expect(cards.map((card) => card.dataset.providerCard)).toEqual([
      "codex",
      "claudeAgent",
      "gemini",
    ]);

    expect(cards.every((card) => card.classList.contains("hud-chamfer"))).toBe(true);
    const codexCard = cards[0]!;
    const dial = codexCard.querySelector<HTMLElement>(".syn-mesh-dial")!;
    expect(dial.dataset.quotaRing).toBe("quota");
    expect(dial.dataset.tone).toBe("warn");
    expect(dial.title).toBe("12% of 5h session quota remaining");
    const dialSvg = dial.querySelector("svg")!;
    // Remaining fuel, like the topbar and composer: 88% used reads as 12% left.
    expect(dialSvg.getAttribute("aria-label")).toContain("5h left 12%");
    expect(dialSvg.querySelector('[data-track="primary"]')?.getAttribute("data-lit")).toBe("3");
    expect(litTrackStrokes(dialSvg, "primary")).toEqual(Array(3).fill("var(--status-needs-you)"));
    // A single reported window leaves the inner 7d track off.
    expect(dialSvg.querySelector('[data-track="secondary"]')).toBeNull();
    expect(codexCard.textContent).toContain("12%");
    expect(codexCard.textContent).not.toContain("88%");
    expect(codexCard.textContent).toContain("5H LEFT");
    expect(codexCard.textContent).toContain("CLI OK");
    expect(codexCard.textContent).toContain("5h resets in 2h 10m");
    expect(codexCard.textContent).toContain("Primary");

    const claudeCard = cards[1]!;
    expect(claudeCard.querySelector<HTMLElement>(".syn-mesh-dial")?.dataset.quotaRing).toBe(
      "ready",
    );
    expect(claudeCard.textContent).toContain("READY");
    expect(claudeCard.textContent).toContain("Failover 1");

    const geminiCard = cards[2]!;
    expect(geminiCard.textContent).toContain("Needs Auth");
    expect(geminiCard.querySelector<HTMLElement>(".syn-mesh-dial")?.dataset.quotaRing).toBe("auth");

    const conduits = container.querySelectorAll("[data-failover-conduit]");
    expect(conduits).toHaveLength(1);
    expect(conduits[0]!.textContent).toContain("on 429");

    await act(async () => {
      findButtonByText(container, "Refresh All")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });

    act(() => {
      findButtonByText(container, "Configure Providers")!.click();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsModalTab).toBe("providers");
  });

  it("shows an informative empty mesh card while no providers are reported", () => {
    seedStore(makeSettings());
    useCockpitStore.setState({ providers: [], connectionState: "connecting" });
    render();

    expect(container.querySelector("[data-provider-card]")).toBeNull();
    const empty = container.querySelector("[data-provider-mesh-empty]");
    expect(empty?.textContent).toContain("Scanning local CLIs");
  });

  it("renders the roster tentacle blueprint, switches rosters, and saves an inline edit", async () => {
    const updateSettings = seedStore(
      makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }),
    );
    useCockpitStore.setState({ providers: [makeProvider(), makeClaudeProvider()] });
    render();

    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.dataset.rosterTab)).toEqual(["review-council", "security-sweep"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    const blueprint = container.querySelector('[data-roster-blueprint="review-council"]')!;
    expect(blueprint.querySelector('[data-wave-spec-hub="review-council"]')?.textContent).toContain(
      "3 seats · 2 slots",
    );
    expect(blueprint.querySelectorAll("[data-tentacle]")).toHaveLength(2);
    const critic = blueprint.querySelector('[data-roster-seat-card="seat-1"]')!;
    expect(critic.textContent).toContain("critic");
    expect(critic.textContent).toContain("Codex · GPT 6.2 Astra");
    expect(critic.textContent).toContain("Full Access");
    expect(critic.textContent).toContain("Worktree");
    const planner = blueprint.querySelector('[data-roster-seat-card="seat-2"]')!;
    expect(planner.textContent).toContain("×2");
    expect(planner.textContent).toContain("Read-Only");

    act(() => {
      tabs[1]!.click();
    });
    expect(container.querySelector('[data-roster-blueprint="review-council"]')).toBeNull();
    const sweepSeat = container.querySelector(
      '[data-roster-blueprint="security-sweep"] [data-roster-seat-card="seat-1"]',
    )!;
    expect(sweepSeat.textContent).toContain("Inherit provider · Default model");
    expect(sweepSeat.textContent).toContain("Inherit");

    act(() => {
      findButtonByText(container, "Edit Roster")!.click();
    });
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

  it("creates the first roster from the empty state through the shared validation rules", async () => {
    const updateSettings = seedStore(makeSettings({ teamRosters: [] }));
    render();

    expect(container.querySelector("[data-roster-empty]")).not.toBeNull();
    act(() => {
      findButtonByText(container, "Create First Roster")!.click();
    });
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

  it("renders the local runtime guard from live state and routes Settings tab navigation", () => {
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
    render(onOpenSettingsTab);

    const guard = container.querySelector('[aria-label="Local runtime guard"]')!;
    const endpoint = guard.querySelector('[data-guard-row="ENDPOINT"]')!;
    expect(endpoint.textContent).toContain(window.location.host || "127.0.0.1:3873");
    expect(endpoint.textContent).toContain("Live");
    expect(endpoint.textContent).toContain("Auth policy · loopback-browser");
    expect(endpoint.querySelector("[data-connection-state]")?.getAttribute("data-tone")).toBe("ok");
    expect(guard.textContent).toContain("0 outbound telemetry · VERIFIED");
    expect(guard.textContent).toContain("Hard-fail guard active");
    expect(guard.textContent).toContain("Per-thread bearer · Subagent ceiling");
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

    const release = container.querySelector("[data-service-release]")!;
    expect(release.textContent).toContain("v0.3.8");
    expect(release.textContent).toContain("7ba5353 · art-42");
    expect(release.textContent).toContain("systemd --user service");

    act(() => {
      findButtonByText(guard, "Bridge")!.click();
    });
    act(() => {
      findButtonByText(release, "General")!.click();
    });
    act(() => {
      findButtonByText(release, "Keybindings")!.click();
    });
    act(() => {
      findButtonByText(container, "Manage in Settings")!.click();
    });
    expect(onOpenSettingsTab.mock.calls.map(([tab]) => tab)).toEqual([
      "bridge",
      "general",
      "keybindings",
      "teams",
    ]);
    expect(useCockpitStore.getState().settingsModalOpen).toBe(false);
  });
  it("draws on-429 conduits only between hops the failover rules actually link", () => {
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
      Array.from(container.querySelector("[data-provider-mesh]")!.children).map((wrapper) => [
        wrapper.querySelector<HTMLElement>("[data-provider-card]")!.dataset.providerCard,
        wrapper.querySelector("[data-failover-conduit]") !== null,
      ]);
    expect(hops()).toEqual([
      ["codex", true],
      ["claudeAgent", true],
      ["codex-work", false],
      ["gemini", false],
    ]);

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
    useCockpitStore.setState({
      providers: [codex, makeClaudeProvider(), gemini],
      modelRefreshErrors: { claudeAgent: "claude models: timed out" },
    });
    render();

    const card = (id: string) => container.querySelector(`[data-provider-card="${id}"]`)!;
    const dial = card("codex").querySelector<HTMLElement>(".syn-mesh-dial")!;
    expect(dial.title).toBe("5% of Weekly quota remaining");
    expect(dial.dataset.tone).toBe("fail");
    const label = dial.querySelector("svg")!.getAttribute("aria-label")!;
    expect(label).toContain("5h left 60%");
    expect(label).toContain("7d left 5%");
    expect(dial.querySelector('[data-track="secondary"]')).not.toBeNull();
    // The tightest window tones both tracks, so the roomy 5h ring still reads critical.
    expect(litTrackStrokes(dial, "primary")).toEqual(Array(14).fill("var(--status-failed)"));
    expect(litTrackStrokes(dial, "secondary")).toEqual(["var(--status-failed)"]);
    expect(card("codex").textContent).toContain("5h resets in 2h 10m");
    expect(card("codex").textContent).toContain("7d resets in");
    expect(card("codex").querySelector("[data-model-refresh-error]")).toBeNull();

    expect(card("claudeAgent").querySelector("[data-model-refresh-error]")?.textContent).toBe(
      "Model refresh failed: claude models: timed out",
    );
    expect(card("gemini").querySelector("[data-model-refresh-error]")?.textContent).toBe(
      "Model refresh failed: gemini models: exit 2",
    );
    expect(container.querySelector('[aria-label="Provider neural mesh"]')?.textContent).toContain(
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

    const dial = container.querySelector<HTMLElement>(
      '[data-provider-card="claudeAgent"] .syn-mesh-dial',
    )!;
    expect(dial.title).toBe("27% of 5h session quota remaining");
    expect(dial.dataset.tone).toBe("warn");
    const svg = dial.querySelector("svg")!;
    expect(svg.getAttribute("aria-label")).toContain("5h left 27%");
    // Used-percent auto toning left 73% used cyan; the forwarded warning tone wins now.
    expect(litTrackStrokes(svg, "primary")).toEqual(Array(6).fill("var(--status-needs-you)"));
    expect(svg.textContent).toContain("27%");
  });

  it("lists repository rosters from hobotnica.json as read-only blueprints", () => {
    seedStore(makeSettings({ teamRosters: [REVIEW_COUNCIL] }));
    useCockpitStore.setState((state) => ({
      providers: [makeProvider()],
      shell: {
        ...state.shell,
        projectsById: {
          "proj-1": makeProject({ repoTeamRosters: [REPO_AUDIT] }),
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
    ]);
    expect(tabs[1]!.textContent).toContain("hobotnica.json");
    expect(container.textContent).toContain("1 saved roster · 1 from hobotnica.json");

    act(() => {
      tabs[1]!.click();
    });
    const blueprint = container.querySelector('[data-roster-blueprint="repo-audit"]')!;
    expect(blueprint.parentElement?.classList.contains("syn-blueprint-wrap")).toBe(true);
    expect(blueprint.querySelector("[data-roster-read-only]")?.textContent).toBe(
      "hobotnica.json · read-only",
    );
    expect(findButtonByText(blueprint, "Edit Roster")).toBeUndefined();
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
  });

  it("jumps from saved and repo rosters into a pre-tagged mission draft", () => {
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
    act(() => useInDraft().click());
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "review council: ",
    );
    expect(selectThread).toHaveBeenLastCalledWith(null);
    expect(useCockpitStore.getState().selectedProjectFilterId).toBeNull();

    act(() => tab("repo-audit").click());
    act(() => useInDraft().click());
    // Repo rosters only match inside their project, so the draft pins it.
    expect(useCockpitStore.getState().selectedProjectFilterId).toBe("proj-1");
    expect(useCockpitStore.getState().draftsByThreadId[NEW_THREAD_DRAFT_KEY]?.text).toBe(
      "repo audit: review council: ",
    );

    act(() => tab("security-sweep").click());
    expect(useInDraft().disabled).toBe(true);
  });

  it("counts live seats per provider, filters them from a card, and jumps to a seat", () => {
    seedStore(makeSettings());
    const spies = {
      selectThread: vi.fn(),
      setFleetRailOpen: vi.fn(),
      inspectSubagent: vi.fn(),
    };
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
        c: makeTelemetryEntry({
          key: "c",
          subagentId: "c",
          owningThreadId: "t-1",
          title: "Done",
          phase: "completed",
          completedAtMs: Date.parse(T0) + 5,
        }),
        d: makeTelemetryEntry({
          key: "d",
          subagentId: "d",
          owningThreadId: "t-1",
          title: "Claude critic",
          providerInstanceId: "claudeAgent",
          providerDriver: "claudeAgent",
        }),
      },
    });
    render();
    const card = (id: string) =>
      container.querySelector<HTMLElement>(`[data-provider-card="${id}"]`)!;
    const chips = (scope: Element) =>
      Array.from(scope.querySelectorAll<HTMLElement>("[data-provider-live-seat]")).map(
        (chip) => chip.dataset.providerLiveSeat,
      );

    expect(card("codex").querySelector("[data-live-count]")?.textContent).toBe("2");
    expect(chips(card("codex"))).toEqual(["a", "b"]);
    expect(chips(card("claudeAgent"))).toEqual(["d"]);
    expect(container.querySelector("[data-live-seat-strip]")).toBeNull();

    const toggle = card("codex").querySelector<HTMLButtonElement>("[data-provider-live-toggle]")!;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(card("codex").dataset.focused).toBe("true");
    expect(card("claudeAgent").dataset.dimmed).toBe("true");
    const strip = container.querySelector<HTMLElement>('[data-live-seat-strip="codex"]')!;
    expect(chips(strip)).toEqual(["a", "b"]);

    act(() => strip.querySelector<HTMLButtonElement>('[data-provider-live-seat="b"]')!.click());
    expect(spies.selectThread).toHaveBeenCalledWith("t-2");
    expect(spies.setFleetRailOpen).toHaveBeenCalledWith("t-2", true);
    expect(spies.inspectSubagent).toHaveBeenCalledWith({
      key: "b",
      owningThreadId: "t-2",
      subagentId: "b",
      childThreadId: "b",
      origin: "app_owned",
    });

    act(() => toggle.click());
    expect(container.querySelector("[data-live-seat-strip]")).toBeNull();
    expect(card("claudeAgent").dataset.dimmed).toBeUndefined();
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

    act(() => {
      findButtonByText(container, "Edit Roster")!.click();
    });
    expect(escape(nameInput()).defaultPrevented).toBe(true);
    expect(editor()).toBeNull();

    act(() => {
      findButtonByText(container, "Edit Roster")!.click();
    });
    act(() => {
      setNativeValue(nameInput(), "Review Council Prime");
    });
    escape(nameInput());
    expect(editor()).not.toBeNull();
    expect(prompt()?.textContent).toContain("Discard unsaved roster edits?");
    expect(document.activeElement?.textContent).toBe("Keep editing");

    escape(prompt()!);
    expect(prompt()).toBeNull();
    expect(nameInput().value).toBe("Review Council Prime");

    act(() => {
      findButtonByText(editor()!, "Cancel")!.click();
    });
    act(() => {
      findButtonByText(prompt()!, "Discard")!.click();
    });
    expect(editor()).toBeNull();
    expect(useCockpitStore.getState().settings?.teamRosters).toEqual([REVIEW_COUNCIL]);
  });

  it("upserts an inline edit whose roster was deleted while the editor was open", async () => {
    const updateSettings = seedStore(
      makeSettings({ teamRosters: [REVIEW_COUNCIL, SECURITY_SWEEP] }),
    );
    render();
    act(() => {
      container.querySelector<HTMLElement>('[data-roster-tab="security-sweep"]')!.click();
    });
    act(() => {
      findButtonByText(container, "Edit Roster")!.click();
    });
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
    act(() => {
      reload.click();
    });
    expect(reloadUi).toHaveBeenCalledTimes(1);
  });

  it("keeps seat pills wrapping and stacks the blueprint by container width", () => {
    const rule = (selector: string) => GRID_CSS.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
    expect(rule(".syn-blueprint-wrap")).toContain("container-type: inline-size;");
    expect(rule(".syn-seat-pills")).toContain("flex-wrap: wrap;");
    expect(rule(".syn-seat-pills")).not.toContain("overflow: hidden;");
    expect(rule(".syn-seat-pills > .syn-grid-pill")).toContain("min-width: 0;");
    expect(GRID_CSS).toMatch(/@container \(max-width: 680px\) \{\s*\.syn-blueprint \{/);
    expect(GRID_CSS).not.toMatch(/rgba\(/);
  });
});
