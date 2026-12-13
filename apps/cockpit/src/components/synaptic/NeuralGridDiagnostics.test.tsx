// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test with static stylesheet checks.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireServerConfig, WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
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
  clearProviderSettingsTarget,
  consumeProviderSettingsTarget,
} from "../providerSettingsTarget.ts";
import { GridDiagnostics } from "./NeuralGridDiagnostics.tsx";
import { buildMeshEntries } from "./NeuralGridParts.tsx";

const DIAG_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-diagnostics.css"),
  "utf8",
);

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

  it("puts both DeepSeek amounts in the provider row, including a zero-spend day", () => {
    const provider = makeProvider({
      driver: "deepseek",
      instanceId: "deepseek",
      displayName: "DeepSeek",
      dashboardBalance: {
        balance: 34.73,
        currency: "USD",
        checkedAt: "2026-12-12T12:00:00.000Z",
        since: "2026-12-12T00:00:00.000Z",
        spentToday: 0,
      },
    });
    act(() =>
      root.render(
        <GridDiagnostics
          entries={buildMeshEntries([provider], makeSettings(), {})}
          onOpenTab={vi.fn()}
        />,
      ),
    );
    const row = container.querySelector('[data-diag-provider="deepseek"]');
    expect(row?.textContent).toContain("$34.73");
    expect(row?.textContent).toContain("$0.00 today");
  });

  it("distinguishes measured probes from enforced policies and renders real telemetry without fake data", () => {
    const settings = makeSettings();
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
    const entries = buildMeshEntries(providers, settings, {
      codex: "codex models: timed out",
    });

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

    // Collapsed summary reflects real provider LED states and stale bundle status.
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

    // Measured rows vs policy rows stay explicitly separated and honest.
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="ENDPOINT"]')?.dataset.rowKind,
    ).toBe("measured");
    expect(
      terminal.querySelector<HTMLElement>('[data-guard-row="CLAUDEVILLE BRIDGE"]')?.dataset.rowKind,
    ).toBe("measured");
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

    // Per-provider telemetry shows real refresh error and version.
    const codexRow = terminal.querySelector('[data-diag-provider="codex"]')!;
    expect(codexRow.textContent).toContain("0.4.2");
    expect(codexRow.textContent).toContain("Refresh failed");
    expect(codexRow.textContent).toContain("codex models: timed out");

    // Service release reports real commit delta, staged commit, and tracing state.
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

  it("surfaces real drain and event-loop stall probes, quiet Focus mode, and refresh failures", async () => {
    const settings = makeSettings();
    const entries = buildMeshEntries([makeProvider()], settings, {});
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

    // Switching live to Serbian Cyrillic localizes the new control-terminal labels.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(terminal.textContent).toContain("Мерења уживо");
    expect(terminal.textContent).toContain("Примењене политике");
    expect(terminal.textContent).toContain("ПРАЖЊЕЊЕ СЕРВЕРА");
    expect(terminal.textContent).toContain("ПЕТЉА ДОГАЂАЈА");
  });

  it("distinguishes 6/6 connected health from capacity alerts, probes, shared drivers, prepaid states, and keyboard navigation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0_MS + 5 * 60_000);

    const settings = makeSettings();
    const providers = [
      makeClaudeProvider({
        usageLimits: {
          checkedAt: T0,
          windows: [
            {
              id: "session",
              label: "5h",
              kind: "session",
              usedPercent: 12,
              windowDurationMins: 300,
              resetsAt: "2026-11-27T14:00:00.000Z",
            },
            {
              id: "weekly",
              label: "Weekly",
              kind: "weekly",
              usedPercent: 100,
              windowDurationMins: 10080,
              resetsAt: "2026-11-27T12:45:00.000Z",
            },
          ],
        },
      }),
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex Personal",
        usageLimits: {
          checkedAt: T0,
          windows: [],
          unavailable: { reason: "probeFailed" },
        },
      }),
      makeProvider({
        instanceId: "codex-work",
        driver: "codex",
        displayName: "Codex Work",
        usageLimits: {
          checkedAt: T0,
          lastProbeFailed: true,
          windows: [
            {
              id: "session",
              label: "5h",
              kind: "session",
              usedPercent: 25,
              windowDurationMins: 300,
              resetsAt: "2026-11-27T15:00:00.000Z",
            },
          ],
        },
      }),
      makeProvider({
        instanceId: "deepseek",
        driver: "deepseek",
        displayName: "DeepSeek",
        dashboardBalance: {
          balance: 34.73,
          currency: "USD",
          checkedAt: T0,
        },
      }),
      makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        displayName: "Antigravity",
        dashboardUsageLimits: {
          checkedAt: T0,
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
              usedPercent: 40,
              windowDurationMins: 10080,
            },
          ],
        },
      }),
      makeProvider({
        instanceId: "grok",
        driver: "grok",
        displayName: "Grok",
        usageLimits: {
          checkedAt: T0,
          windows: [],
          unavailable: { reason: "unsupported" },
        },
      }),
    ];

    const onOpenTab = vi.fn();
    useCockpitStore.setState({
      connectionState: "connected",
      settings,
      providers,
      settingsModalOpen: false,
      settingsModalTab: "general",
    });

    act(() => {
      root.render(
        <GridDiagnostics
          entries={buildMeshEntries(providers, settings, {})}
          onOpenTab={onOpenTab}
        />,
      );
    });

    const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
    // All 6 providers are operationally connected while capacity alerts remain explicit.
    expect(terminal.dataset.diagPosture).toBe("attention");
    expect(terminal.querySelector("summary")?.textContent).toContain("6/6");
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).toBe("Links OK");
    expect(terminal.querySelector("[data-capacity-exhausted]")?.textContent).toBe(
      "1 allowance exhausted",
    );
    expect(terminal.querySelector("[data-capacity-other]")?.textContent).toBe("2 capacity alerts");
    expect(
      terminal.querySelector<SVGRectElement>('summary [data-led-provider="claudeAgent"]')?.dataset
        .ledTone,
    ).toBe("warn");
    expect(
      terminal.querySelector<SVGRectElement>('summary [data-led-provider="claudeAgent"]')?.dataset
        .ledCapacity,
    ).toBe("exhausted");

    // Exhausted provider shows CLI OK alongside Exhausted, both windows, reset countdown, and Limits as next step.
    const claudeRow = terminal.querySelector('[data-diag-provider="claudeAgent"]')!;
    expect(claudeRow.textContent).toContain("CLI OK");
    expect(claudeRow.textContent).toContain("Exhausted");
    expect(claudeRow.textContent).toContain("5h");
    expect(claudeRow.textContent).toContain("88% left");
    expect(claudeRow.textContent).toContain("Weekly");
    expect(claudeRow.textContent).toContain("0% left");
    expect(claudeRow.textContent).toContain("7d resets in 2h 40m");
    expect(claudeRow.textContent).toContain("Checked 5m ago · provider report");
    expect(
      claudeRow.querySelector<HTMLElement>('[data-diag-window="weekly"]')?.dataset.tightest,
    ).toBe("true");
    const claudeLimitsBtn = claudeRow.querySelector<HTMLButtonElement>('[data-diag-nav="limits"]')!;
    expect(claudeLimitsBtn.dataset.primaryStep).toBe("true");

    // Shared-driver instances show distinct instance IDs and distinct probe states (failed vs stale).
    const codexRow = terminal.querySelector('[data-diag-provider="codex"]')!;
    const codexWorkRow = terminal.querySelector('[data-diag-provider="codex-work"]')!;
    expect(codexRow.querySelector("[data-diag-instance-id]")?.textContent).toBe("codex");
    expect(codexWorkRow.querySelector("[data-diag-instance-id]")?.textContent).toBe("codex-work");
    expect(codexRow.textContent).toContain("Quota probe failed");
    expect(codexRow.textContent).toContain("Quota refresh failed. No window to show.");
    expect(codexWorkRow.textContent).toContain("Stale reading");
    expect(codexWorkRow.textContent).toContain("latest refresh failed");
    expect(
      codexWorkRow.querySelector<HTMLButtonElement>('[data-diag-nav="connections"]')?.dataset
        .primaryStep,
    ).toBe("true");

    // Prepaid DeepSeek without daily reading shows balance + waiting message distinctly.
    const deepseekRow = terminal.querySelector('[data-diag-provider="deepseek"]')!;
    expect(deepseekRow.textContent).toContain("Balance $34.73");
    expect(deepseekRow.textContent).toContain("Waiting for comparable readings today.");
    expect(deepseekRow.textContent).toContain("Checked 5m ago");

    // Dashboard-cached Antigravity labels model families and marks dashboard cache source.
    const agyRow = terminal.querySelector('[data-diag-provider="antigravity"]')!;
    expect(agyRow.textContent).toContain("Gemini 5h");
    expect(agyRow.textContent).toContain("Claude/GPT weekly");
    expect(agyRow.textContent).toContain("dashboard cache");

    // Unsupported CLI reports clearly without counting as an issue or capacity alert.
    const grokRow = terminal.querySelector('[data-diag-provider="grok"]')!;
    expect(grokRow.textContent).toContain("Not reported by this CLI");

    // Explicit per-provider navigation targets Settings -> Providers with the exact instance & section.
    act(() => {
      codexWorkRow.querySelector<HTMLButtonElement>('[data-diag-nav="connections"]')!.click();
    });
    expect(useCockpitStore.getState().settingsModalOpen).toBe(true);
    expect(useCockpitStore.getState().settingsModalTab).toBe("providers");
    expect(consumeProviderSettingsTarget()).toMatchObject({
      instanceId: "codex-work",
      section: "connections",
    });

    act(() => {
      claudeLimitsBtn.click();
    });
    expect(consumeProviderSettingsTarget()).toMatchObject({
      instanceId: "claudeAgent",
      section: "limits",
    });

    // Generic configure and general jumps keep using onOpenTab.
    act(() => {
      findButtonByText(terminal, "Configure Providers")!.click();
      findButtonByText(terminal, "General")!.click();
    });
    expect(onOpenTab).toHaveBeenNthCalledWith(1, "providers");
    expect(onOpenTab).toHaveBeenNthCalledWith(2, "general");

    // Live Serbian Cyrillic switch localizes capacity alerts, windows, and navigation controls.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(terminal.querySelector("[data-diagnostics-issues]")?.textContent).toBe("Везе у реду");
    expect(terminal.querySelector("[data-capacity-exhausted]")?.textContent).toBe(
      "1 квота исцрпљена",
    );
    expect(terminal.querySelector("[data-capacity-other]")?.textContent).toBe(
      "2 упозорења о капацитету",
    );
    expect(claudeRow.textContent).toContain("Исцрпљено");
    expect(claudeRow.textContent).toContain("Недељно");
    expect(claudeRow.querySelector('[data-diag-nav="connections"]')?.textContent).toBe("Веза");
    expect(claudeRow.querySelector('[data-diag-nav="limits"]')?.textContent).toBe("Ограничења");
    expect(deepseekRow.textContent).toContain("Чекају се упоредива данашња очитавања.");
  });

  it("distinguishes prepaid top-up, empty balance, and unavailable balance states", () => {
    const settings = makeSettings();
    const providers = [
      makeProvider({
        instanceId: "ds-topup",
        driver: "deepseek",
        displayName: "DeepSeek TopUp",
        dashboardBalance: { balance: 50, currency: "USD", checkedAt: T0, topUp: true },
      }),
      makeProvider({
        instanceId: "ds-empty",
        driver: "deepseek",
        displayName: "DeepSeek Empty",
        dashboardBalance: { balance: 0, currency: "USD", checkedAt: T0 },
      }),
      makeProvider({
        instanceId: "ds-unavail",
        driver: "deepseek",
        displayName: "DeepSeek Missing",
      }),
    ];

    act(() => {
      root.render(
        <GridDiagnostics entries={buildMeshEntries(providers, settings, {})} onOpenTab={vi.fn()} />,
      );
    });

    const topUpRow = container.querySelector('[data-diag-provider="ds-topup"]')!;
    expect(topUpRow.textContent).toContain("Top-up detected. Today's spend cannot be estimated.");

    const emptyRow = container.querySelector('[data-diag-provider="ds-empty"]')!;
    expect(emptyRow.textContent).toContain("Balance empty");
    expect(
      emptyRow.querySelector<HTMLButtonElement>('[data-diag-nav="connections"]')?.dataset
        .primaryStep,
    ).toBe("true");

    const unavailRow = container.querySelector('[data-diag-provider="ds-unavail"]')!;
    expect(unavailRow.textContent).toContain("Balance unavailable");
    expect(container.querySelector("[data-capacity-exhausted]")?.textContent).toBe(
      "1 allowance exhausted",
    );
  });

  it.each([6, 12])(
    "renders compact and expanded %i/%i provider strips cleanly in English and Serbian Cyrillic",
    async (count) => {
      const settings = makeSettings();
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
            entries={buildMeshEntries(providers, settings, {})}
            onOpenTab={vi.fn()}
          />,
        );
      });

      const terminal = container.querySelector<HTMLDetailsElement>("[data-grid-diagnostics]")!;
      const summaryLed = terminal.querySelector<SVGSVGElement>(
        "summary [data-provider-led-array]",
      )!;
      const heroLed = terminal.querySelector<SVGSVGElement>(
        "[data-provider-health] [data-provider-led-array]",
      )!;
      expect(Number(summaryLed.getAttribute("width"))).toBeLessThanOrEqual(64);
      expect(Number(heroLed.getAttribute("width"))).toBeLessThanOrEqual(128);
      expect(summaryLed.querySelectorAll("[data-led-provider]")).toHaveLength(count);
      expect(terminal.querySelector("summary")?.textContent).toContain(`${count}/${count}`);
      expect(terminal.querySelector("[data-provider-health]")?.textContent).toContain(
        `${count}/${count}ready`,
      );
      expect(terminal.querySelectorAll("[data-diag-provider]")).toHaveLength(count);

      await act(async () => {
        await setLanguage("sr-Cyrl");
      });
      expect(terminal.querySelector("summary")?.textContent).toContain(`${count}/${count}`);
      expect(terminal.querySelector("[data-provider-health]")?.textContent).toContain(
        `${count}/${count}спремно`,
      );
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
