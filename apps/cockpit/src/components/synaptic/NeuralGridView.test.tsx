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
import {
  findButtonByText,
  flushMicrotasks,
  makeClaudeProvider,
  makeProvider,
  setNativeValue,
  T0,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import { NeuralGridView } from "./NeuralGridView.tsx";

const RING_CIRCUMFERENCE = 2 * Math.PI * 26;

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

  it("renders provider cards with SVG quota rings, failover conduits, and a refresh trigger", async () => {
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

    const codexCard = cards[0]!;
    const fill = codexCard.querySelector("circle.syn-mesh-ring-fill")!;
    expect(fill.getAttribute("stroke-dasharray")).toBe(RING_CIRCUMFERENCE.toFixed(2));
    expect(fill.getAttribute("stroke-dashoffset")).toBe((RING_CIRCUMFERENCE * 0.88).toFixed(2));
    expect(codexCard.querySelector("svg.syn-mesh-ring")?.getAttribute("data-tone")).toBe("warn");
    expect(codexCard.textContent).toContain("12%");
    expect(codexCard.textContent).toContain("CLI OK");
    expect(codexCard.textContent).toContain("resets in 2h 10m");
    expect(codexCard.textContent).toContain("Primary");

    const claudeCard = cards[1]!;
    expect(claudeCard.querySelector("svg.syn-mesh-ring")?.getAttribute("data-quota-ring")).toBe(
      "ready",
    );
    expect(claudeCard.textContent).toContain("READY");
    expect(claudeCard.textContent).toContain("Failover 1");

    const geminiCard = cards[2]!;
    expect(geminiCard.textContent).toContain("Needs Auth");
    expect(geminiCard.querySelector("svg.syn-mesh-ring")?.getAttribute("data-quota-ring")).toBe(
      "auth",
    );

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
});
