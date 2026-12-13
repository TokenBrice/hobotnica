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
  useCockpitTestRoot,
} from "../../testUtils/cockpitFixtures.ts";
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

  it("keeps diagnostics stylesheet free of forbidden effects, rgba colors, and horizontal scroll", () => {
    expect(DIAG_CSS).not.toMatch(/overflow-x:\s*auto/);
    expect(DIAG_CSS).not.toMatch(/rgba\(|@keyframes|backdrop/);
    expect(DIAG_CSS).toContain("prefers-reduced-motion: reduce");
    expect(DIAG_CSS).toContain("forced-colors: active");
    expect(DIAG_CSS).toContain('[data-hud="stealth"]');
  });
});
