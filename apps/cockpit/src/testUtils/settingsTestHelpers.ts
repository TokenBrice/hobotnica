import type {
  WireProviderStatus,
  WireServerConfig,
  WireServerSettings,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { expect } from "vite-plus/test";

import {
  applyServerConfigEvent,
  createInitialServerConfigState,
  type ServerConfigState,
} from "../state/serverConfigReducer.ts";
import { makeProvider } from "./cockpitFixtures.ts";

export const T0 = "2026-11-27T12:00:00.000Z";

export const FORCE_REMOVE_WARNING =
  "All threads in this project (including archived and older threads) will be deleted and any running work will stop. Your project folder on disk is kept (clean thread worktrees may be cleaned up if worktree cleanup on delete is enabled).";

export function makeSettingsProvider(overrides: Partial<WireProviderStatus>): WireProviderStatus {
  return makeProvider({
    auth: { status: "authenticated", email: "dev@example.com" },
    checkedAt: T0,
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    ...overrides,
  });
}

export function makeSettings(overrides: Partial<WireServerSettings> = {}): WireServerSettings {
  return {
    favorites: [],
    providerModelPreferences: {},
    worktreeCleanup: null,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    worktreesDirectory: "/home/dev/.hobotnica/worktrees",
    previousWorktreesDirectories: [],
    responseStreamingMode: "turn",
    enableProviderUpdateChecks: true,
    continueThreadsAfterServerUpdate: true,
    keepAwakeWhileAgentsWork: false,
    enableAgentBrowserAccess: false,
    projectAgentBrowserAccessOverrides: {},
    defaultAutoPull: false,
    defaultProjectScripts: [],
    projectScriptOverrides: {},
    projectAutoPullOverrides: {},
    defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
    fallbackModelSelection: null,
    quotaFailoverMode: "manual",
    quotaFailoverChain: [],
    defaultRuntimeMode: "auto",
    projectSettingsOverrides: {},
    projectSettingsFolded: false,
    sidebarAutoSettleAfterDays: 7,
    compactIdleThreads: false,
    autoResumeLimitedThreads: false,
    sidebarAutoSettleKeepPullRequests: true,
    sidebarAutoSettleOnMerge: true,
    backgroundActivity: {
      schemaVersion: 1,
      profile: "balanced",
      overrides: {},
    },
    automaticGitFetchInterval: 300_000,
    providerHealthRefreshInterval: 300_000,
    backgroundActivityProfile: "balanced",
    environmentIcon: null,
    defaultThreadEnvMode: "local",
    newWorktreesStartFromOrigin: true,
    worktreeSubmodules: null,
    addProjectBaseDirectory: "/home/dev/git",
    textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.4" },
    threadTitleInstructions: "",
    branchNamingMode: "semantic",
    branchNamePrefix: "",
    branchNameInstructions: "",
    removeAgentCreditsOnMerge: false,
    sourceControlWritingStyle: "conventional_commits",
    sourceControlWriterModelSelection: null,
    providerInstances: {
      "glm-acp": {
        driver: "acpRegistry",
        displayName: "GLM",
        enabled: true,
        config: {
          source: "local",
          commandPath: "/opt/bin/glm-acp-agent",
          commandArgs: ["--stdio"],
        },
      },
    },
    observability: {
      otlpTracesUrl: "",
      otlpMetricsUrl: "",
      otlpLogsUrl: "",
    },
    sourceControlHosts: {},
    textGenerators: {},
    ...overrides,
  };
}

export function makeServerConfig(
  settings: WireServerSettings,
  providers: ReadonlyArray<WireProviderStatus>,
  overrides: Partial<WireServerConfig> = {},
): WireServerConfig {
  return {
    environment: {
      environmentId: "env-local",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.1.0",
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "hobotnica_session_13873",
    },
    cwd: "/home/dev/git/hobotnica",
    settingsPath: "/home/dev/.hobotnica/userdata/settings.json",
    providers,
    availableEditors: ["vscode", "file-manager"],
    observability: {
      logsDirectoryPath: "/home/dev/.hobotnica/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings,
    newProjectsRoot: "/home/dev/projects",
    ...overrides,
  };
}

export function makeServerConfigState(
  settings: WireServerSettings,
  providers: ReadonlyArray<WireProviderStatus>,
  overrides: Partial<WireServerConfig> = {},
): ServerConfigState {
  const config = makeServerConfig(settings, providers, overrides);
  return applyServerConfigEvent(createInitialServerConfigState(), {
    version: 1,
    type: "snapshot",
    config,
  });
}

export function makeTelemetryEntry(
  overrides: Partial<WireSubagentTelemetryEntry>,
): WireSubagentTelemetryEntry {
  return {
    key: "sub-1",
    subagentId: "sub-1",
    owningThreadId: "thread-1",
    parentThreadId: "thread-1",
    childThreadId: "child-1",
    origin: "app_owned",
    waveId: null,
    role: "worker",
    title: "Worker 1",
    providerDriver: "codex",
    providerInstanceId: "codex",
    model: "gpt-5.4",
    nativeSessionId: null,
    cwd: "/home/dev/git/hobotnica",
    projectName: "hobotnica",
    phase: "thinking",
    activeToolName: null,
    currentActivityLabel: null,
    latestSnippet: null,
    workingSet: [],
    planProgress: null,
    tokenUsage: null,
    pendingActions: [],
    startedAtMs: 1_000,
    updatedAtMs: 2_000,
    completedAtMs: null,
    ...overrides,
  };
}

export function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

export function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

export function findButtonByText(
  root: ParentNode,
  text: string | RegExp,
): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
  return (
    buttons.find((button) => {
      const content = button.textContent?.trim() ?? "";
      return typeof text === "string" ? content.includes(text) : text.test(content);
    }) ?? null
  );
}

export function primarySettingsTabs(root: ParentNode): HTMLButtonElement[] {
  return Array.from(
    root.querySelectorAll<HTMLButtonElement>(
      '[role="tablist"][aria-label="Settings tabs"] [role="tab"]',
    ),
  );
}

export function sectionTab(root: ParentNode, label: string): HTMLButtonElement {
  const tab = Array.from(
    root.querySelectorAll<HTMLButtonElement>(
      '[role="tablist"]:not([aria-label="Settings tabs"]) [role="tab"]',
    ),
  ).find((candidate) => candidate.textContent?.includes(label));
  if (tab === undefined) throw new Error(`missing settings section tab ${label}`);
  return tab;
}

/** Selects a General or Providers sub-section and returns its now-visible panel. */
export function openSection(root: HTMLElement, label: string): HTMLElement {
  const tab = sectionTab(root, label);
  act(() => {
    tab.click();
  });
  const panel = root.querySelector<HTMLElement>(`#${tab.getAttribute("aria-controls")}`)!;
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(panel.hidden).toBe(false);
  return panel;
}
