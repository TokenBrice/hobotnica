import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireServerConfig } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { createInitialServerConfigState } from "../../state/serverConfigReducer.ts";
import {
  findButtonByText,
  flushMicrotasks,
  makeClaudeProvider,
  makeProvider,
  T0,
  T0_MS,
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
import {
  makeGridAntigravityProvider,
  makeGridClaudeProvider,
  makeGridCodexProvider,
  makeGridCodexWorkProvider,
  makeGridDeepseekProvider,
  makeGridGrokProvider,
  makeGridSettings as makeSettings,
} from "../../testUtils/neuralGridFixtures.ts";
import {
  clearProviderSettingsTarget,
  consumeProviderSettingsTarget,
} from "../providerSettingsTarget.ts";
import { GridDiagnostics } from "./NeuralGridDiagnostics.tsx";
import { buildMeshEntries } from "./NeuralGridParts.tsx";

const DIAG_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-diagnostics.css"),
  "utf8",
);

describe("GridDiagnostics control terminal", () => {
  let root: Root;
  let container: HTMLDivElement;

  useCockpitTestRoot(({ root: mountedRoot, container: mountedContainer }) => {
    root = mountedRoot;
    container = mountedContainer;
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearProviderSettingsTarget();
    await act(async () => {
      await setLanguage("en");
    });
  });

  it("omits quota bars, balances, capacity alerts, and Limits CTAs while tracking runtime health only", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 5 * 60_000);

    const settings = makeSettings({ waylandPresence: false });
    const providers = [
      makeGridClaudeProvider({
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 100,
            windowDurationMins: 10080,
            resetsAt: "2026-11-27T12:45:00.000Z",
          },
        ],
      }),
      makeGridCodexProvider({ displayName: "Codex Personal" }),
      makeGridCodexWorkProvider(),
      makeGridDeepseekProvider({
        dashboardBalance: {
          checkedAt: T0,
          balance: 34.73,
          currency: "USD",
          spentToday: 2.19,
        },
      }),
      makeGridAntigravityProvider({
        windows: [
          {
            id: "gemini-5h",
            label: "Gemini 5h",
            kind: "session",
            usedPercent: 10,
            windowDurationMins: 300,
          },
          {
            id: "third-party-weekly",
            label: "Claude/GPT weekly",
            kind: "weekly",
            usedPercent: 95,
            windowDurationMins: 10080,
          },
        ],
      }),
      makeGridGrokProvider(),
    ];

    const onOpenTab = vi.fn(useCockpitStore.getState().openSettingsModal);
    useCockpitStore.setState({
      connectionState: "connected",
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
      bundleBuildInfo: { commitSha: "033f300aaaa", artifactId: "art-1", serviceManaged: true },
      serverConfig: {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "loopback-browser" },
          environment: { serverVersion: "0.4.6" },
          buildInfo: { commitSha: "033f300aaaa", artifactId: "art-1", serviceManaged: true },
          observability: {
            logsDirectoryPath: "/tmp/logs",
            localTracingEnabled: true,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          settings,
        } as unknown as WireServerConfig,
      },
    });

    act(() => {
      root.render(
        <GridDiagnostics
          entries={buildMeshEntries(providers, settings, {}, T0_MS)}
          onOpenTab={onOpenTab}
        />,
      );
    });

    const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    // All 6 CLIs are operationally healthy: capacity/quota state never flips Diagnostics to attention.
    expect(terminal.dataset.diagPosture).toBe("nominal");
    expect(terminal.querySelector("summary")?.textContent).toContain("6/6");
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).toBe(
      "No reported issues",
    );
    expect(terminal.textContent).not.toContain("capacity alert");
    expect(terminal.textContent).not.toContain("allowance exhausted");
    expect(terminal.textContent).not.toContain("Low quota");
    expect(terminal.textContent).not.toContain("$34.73");
    expect(terminal.textContent).not.toContain("% left");
    expect(terminal.querySelector('[data-diag-nav="limits"]')).toBeNull();

    // Every summary LED is ok (strictly runtime health).
    const summaryLeds = Array.from(
      terminal.querySelectorAll<SVGRectElement>("summary [data-led-provider]"),
    ).map((rect) => rect.dataset.ledTone);
    expect(summaryLeds).toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);

    // Wayland presence off uses neutral tone (not warn).
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="CLAUDEVILLE BRIDGE"]')?.dataset.rowTone,
    ).toBe("neutral");

    // Shared-driver instances still surface distinct instance IDs with Connection navigation.
    const codexWorkRow = terminal.querySelector('[data-diag-provider="codex-work"]')!;
    expect(codexWorkRow.querySelector("[data-diag-instance-id]")?.textContent).toBe("codex-work");

    // Synced release stays compact (no ReleaseStack isometric graphic until build drift).
    const release = terminal.querySelector("[data-service-release]")!;
    expect(release.textContent).toContain("Synced");
    expect(release.textContent).toContain("Cockpit 033f300 = Server 033f300");
    expect(release.querySelector(".syn-build-stack")).toBeNull();

    // Per-provider Connection button targets Settings -> Providers connections section.
    act(() => {
      codexWorkRow.querySelector<HTMLButtonElement>('[data-diag-nav="connections"]')!.click();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsModalTab).toBe("providers");
    expect(consumeProviderSettingsTarget()).toMatchObject({
      instanceId: "codex-work",
      section: "connections",
    });

    onOpenTab.mockClear();
    act(() => {
      findButtonByText(terminal, "Configure Providers")!.click();
      findButtonByText(terminal, "General")!.click();
    });
    expect(onOpenTab).toHaveBeenNthCalledWith(1, "providers");
    expect(onOpenTab).toHaveBeenNthCalledWith(2, "general");

    // Live Serbian Cyrillic switch localizes runtime rows, policies footer, and synced release.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).toBe(
      "Нема пријављених проблема",
    );
    expect(terminal.textContent).toContain("Извршавање провајдера");
    expect(codexWorkRow.querySelector('[data-diag-nav="connections"]')?.textContent).toBe("Веза");
    expect(release.textContent).toContain("Усклађено");
  });

  it("distinguishes measured probes from collapsed build-time policies and expands ReleaseStack on build drift", () => {
    const settings = makeSettings({ waylandPresence: false });
    const providers = [
      makeProvider({ version: "0.4.2" }),
      makeClaudeProvider({
        auth: { status: "unauthenticated", type: "unknown" },
      }),
      makeProvider({
        instanceId: "gemini",
        driver: "gemini",
        displayName: "Gemini",
        installed: false,
        availability: "unavailable",
      }),
    ];
    const entries = buildMeshEntries(
      providers,
      settings,
      {
        codex: "codex models: timed out",
      },
      T0_MS,
    );

    useCockpitStore.setState({
      connectionState: "connected",
      settings,
      providers,
      bundleBuildInfo: { commitSha: "1111111aaaa", artifactId: "art-1", serviceManaged: true },
      serverConfig: {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "loopback-browser" },
          environment: { serverVersion: "0.4.0" },
          buildInfo: {
            commitSha: "2222222bbbb",
            artifactId: "art-2",
            serviceManaged: true,
            stagedCommitSha: "3333333cccc",
          },
          observability: {
            logsDirectoryPath: "/tmp/logs",
            localTracingEnabled: true,
            otlpTracesEnabled: true,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          settings,
        } as unknown as WireServerConfig,
      },
    });

    act(() => {
      root.render(<GridDiagnostics entries={entries} onOpenTab={vi.fn()} />);
    });

    const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    expect(terminal.open).toBe(false);
    expect(terminal.dataset.diagPosture).toBe("fault");
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).toBe("3 issues");

    // Collapsed summary reflects real operational LED states and stale bundle status.
    const summaryLeds = Array.from(
      terminal.querySelectorAll<SVGRectElement>("summary [data-led-provider]"),
    ).map((rect) => [rect.dataset.ledProvider, rect.dataset.ledTone]);
    expect(summaryLeds).toEqual([
      ["codex", "fail"],
      ["claudeAgent", "warn"],
      ["gemini", "fail"],
    ]);
    expect(terminal.querySelector("summary")?.textContent).toContain("1/3");
    expect(terminal.querySelector("summary")?.textContent).toContain("v0.4.0");
    expect(terminal.querySelector("summary")?.textContent).toContain("Bundle stale");

    // Measured rows vs policy rows stay explicitly separated and honest (policies collapsed by default).
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="ENDPOINT"]')?.dataset.rowKind,
    ).toBe("measured");
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="CLAUDEVILLE BRIDGE"]')?.dataset.rowKind,
    ).toBe("measured");
    const policiesDisclosure = terminal.querySelector<HTMLDetailsElement>("[data-diag-policies]")!;
    expect(policiesDisclosure.open).toBe(false);
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="OUTBOUND POLICY"]')?.dataset.rowKind,
    ).toBe("policy");
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="STATE ISOLATION"]')?.dataset.rowKind,
    ).toBe("policy");
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="MCP AUTH"]')?.dataset.rowKind,
    ).toBe("policy");
    expect(terminal.querySelector('[data-guard-row="DRAIN STATE"]')).toBeNull();
    expect(terminal.querySelector('[data-guard-row="EVENT LOOP"]')).toBeNull();
    expect(terminal.textContent).not.toContain("VERIFIED");
    expect(terminal.textContent).not.toContain("guard active");

    // Per-provider telemetry shows real refresh error, version, and primary Connection step.
    const codexRow = terminal.querySelector('[data-diag-provider="codex"]')!;
    expect(codexRow.textContent).toContain("0.4.2");
    expect(codexRow.textContent).toContain("Refresh failed");
    expect(codexRow.textContent).toContain("codex models: timed out");
    expect(
      codexRow.querySelector<HTMLButtonElement>('[data-diag-nav="connections"]')?.dataset
        .primaryStep,
    ).toBe("true");

    // Service release expands ReleaseStack diff on real build drift/staged release.
    const release = terminal.querySelector("[data-service-release]")!;
    expect(release.textContent).toContain("Bundle 1111111 → Server 2222222");
    expect(release.textContent).toContain("Staged 3333333");
    expect(release.querySelector("[data-build-drift] .syn-stack-ui dd")?.textContent).toBe(
      "1111111",
    );
    expect(release.querySelector("[data-build-drift] .syn-stack-server dd")?.textContent).toBe(
      "2222222",
    );
    expect(release.textContent).toContain("Local tracing on · OTLP active");
  });

  it("shows operational error, auth, disabled, and missing CLI details without cached quota clutter", async () => {
    const settings = makeSettings({ waylandPresence: false });
    const providers = [
      makeProvider({
        instanceId: "deepseek",
        driver: "deepseek",
        displayName: "DeepSeek",
        status: "error",
        message: "API key rejected",
        dashboardBalance: { balance: 24.5, currency: "USD", checkedAt: T0 },
      }),
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        availability: "unavailable",
        unavailableReason: "CLI binary missing",
      }),
      makeClaudeProvider({
        auth: { status: "unauthenticated", type: "unknown" },
      }),
      makeProvider({
        instanceId: "gemini-disabled",
        driver: "gemini",
        displayName: "Gemini Off",
        enabled: false,
        status: "disabled",
      }),
      makeProvider({
        instanceId: "gemini-missing",
        driver: "gemini",
        displayName: "Gemini Missing",
        installed: false,
        availability: "unavailable",
      }),
    ];

    useCockpitStore.setState({ connectionState: "connected", settings, providers });
    act(() => {
      root.render(
        <GridDiagnostics
          entries={buildMeshEntries(providers, settings, {}, T0_MS)}
          onOpenTab={vi.fn()}
        />,
      );
    });

    const deepseekRow = container.querySelector('[data-diag-provider="deepseek"]')!;
    expect(deepseekRow.textContent).toContain("API key rejected");
    expect(deepseekRow.textContent).not.toContain("$24.50");

    const codexRow = container.querySelector('[data-diag-provider="codex"]')!;
    expect(codexRow.textContent).toContain("CLI binary missing");

    const claudeRow = container.querySelector('[data-diag-provider="claudeAgent"]')!;
    expect(claudeRow.textContent).toContain("Not authenticated");

    const disabledRow = container.querySelector('[data-diag-provider="gemini-disabled"]')!;
    expect(disabledRow.textContent).toContain("Disabled");

    const missingRow = container.querySelector('[data-diag-provider="gemini-missing"]')!;
    expect(missingRow.textContent).toContain("Not installed");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(claudeRow.textContent).toContain("Није пријављено");
    expect(disabledRow.textContent).toContain("Искључено");
    expect(missingRow.textContent).toContain("Није инсталиран");
  });

  it("surfaces real drain and event-loop stall probes, quiet Focus mode, and refresh failures", async () => {
    const settings = makeSettings({ waylandPresence: false });
    const entries = buildMeshEntries([makeProvider()], settings, {}, T0_MS);
    const refreshProviders = vi.fn(async () => {
      throw new Error("rpc timed out");
    });

    useCockpitStore.setState({
      connectionState: "connected",
      settings,
      refreshProviders: refreshProviders as never,
      workspace: { ...useCockpitStore.getState().workspace, focus: true },
      serverConfig: {
        ...createInitialServerConfigState(),
        config: {
          auth: { policy: "desktop-managed-local" },
          environment: { serverVersion: "0.4.0" },
          drainState: {
            draining: true,
            requestedAt: "2026-12-13T10:00:00.000Z",
            deadlineAt: null,
            stagedRelease: null,
            activeCount: 2,
            blockers: [],
            reason: "Applying release",
          },
          lastEventLoopStall: {
            detectedAt: "2026-12-13T10:00:00.000Z",
            durationMs: 245,
            cpuCount: 16,
          },
          settings,
        } as unknown as WireServerConfig,
      },
    });

    act(() => {
      root.render(<GridDiagnostics entries={entries} onOpenTab={vi.fn()} />);
    });

    const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    expect(terminal.dataset.focusMode).toBe("true");
    expect(terminal.dataset.diagPosture).toBe("attention");
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).not.toBe(
      "No reported issues",
    );
    expect(terminal.querySelector('[data-guard-row="DRAIN STATE"]')?.textContent).toContain(
      "Draining · 2 active",
    );
    expect(terminal.querySelector('[data-guard-row="DRAIN STATE"]')?.textContent).toContain(
      "Applying release",
    );
    expect(terminal.querySelector('[data-guard-row="EVENT LOOP"]')?.textContent).toContain(
      "245ms stall · 16 CPU",
    );

    await act(async () => {
      findButtonByText(terminal, "Refresh All")!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(refreshProviders).toHaveBeenCalledWith({ fresh: true, refreshModels: true });
    expect(terminal.querySelector('[role="alert"]')?.textContent).toBe("rpc timed out");
    expect(terminal.dataset.diagPosture).toBe("fault");

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(terminal.textContent).toContain("Мерења уживо");
    expect(terminal.textContent).toContain("Примењене политике");
    expect(terminal.textContent).toContain("ПРАЖЊЕЊЕ СЕРВЕРА");
    expect(terminal.textContent).toContain("ПЕТЉА ДОГАЂАЈА");
  });

  it.each([6, 12])(
    "renders %i/%i runtime provider strips cleanly in English and Serbian Cyrillic",
    async (count) => {
      const settings = makeSettings({ waylandPresence: false });
      const providers = Array.from({ length: count }, (_, index) =>
        makeProvider({
          instanceId: `provider-${index + 1}`,
          driver: index % 2 === 0 ? "codex" : "claudeAgent",
          displayName: `Provider ${index + 1}`,
          version: `1.${index}.0`,
        }),
      );
      useCockpitStore.setState({ connectionState: "connected", settings, providers });

      act(() => {
        root.render(
          <GridDiagnostics
            entries={buildMeshEntries(providers, settings, {}, T0_MS)}
            onOpenTab={vi.fn()}
          />,
        );
      });

      const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
      const summaryLed = terminal.querySelector<SVGSVGElement>(
        "summary [data-provider-led-array]",
      )!;
      expect(Number(summaryLed.getAttribute("width"))).toBeLessThanOrEqual(64);
      expect(summaryLed.querySelectorAll("[data-led-provider]")).toHaveLength(count);
      expect(terminal.querySelector("summary")?.textContent).toContain(`${count}/${count}`);
      expect(terminal.querySelectorAll("[data-diag-provider]")).toHaveLength(count);

      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(terminal.querySelector("summary")?.textContent).toContain(`${count}/${count}`);
      expect(terminal.textContent).toContain("Извршавање провајдера");
    },
  );

  it("keeps diagnostics stylesheet free of forbidden effects, rgba colors, and horizontal scroll", () => {
    expect(DIAG_CSS).not.toMatch(/overflow-x:\s*auto/);
    expect(DIAG_CSS).not.toMatch(/rgba\(|@keyframes|backdrop/);
    expect(DIAG_CSS).toContain("prefers-reduced-motion: reduce");
    expect(DIAG_CSS).toContain("forced-colors: active");
    expect(DIAG_CSS).toContain('[data-hud="stealth"]');
  });
});
