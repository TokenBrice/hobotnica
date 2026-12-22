import type {
  WireProviderStatus,
  WireProviderStatusDelta,
  WireServerConfig,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderStatusDeltas,
  applyRefreshedProviders,
  applyServerConfigEvent,
  clearRecoveredModelRefreshErrors,
  createInitialServerConfigState,
} from "./serverConfigReducer.ts";
import { makeProvider } from "../testUtils/cockpitDataFixtures.ts";

function makeConfigProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return makeProvider({
    version: "0.159.0",
    auth: { status: "authenticated", email: "dev@example.com" },
    models: [
      {
        slug: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [{ name: "review", description: "Review changes" }],
    skills: [
      {
        name: "test-hobotnica-app",
        path: "/repo/.agents/skills/test-hobotnica-app/SKILL.md",
        enabled: true,
      },
    ],
    ...overrides,
  });
}

function makeConfig(providers: ReadonlyArray<WireProviderStatus>): WireServerConfig {
  return {
    environment: {
      environmentId: "env-local",
      label: "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      orchestrationProtocolVersion: 2,
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "hobotnica_session_13873",
    },
    cwd: "/workspace/hobotnica",
    settingsPath: "/home/dev/.hobotnica/settings.json",
    providers,
    availableEditors: ["vscode"],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: true,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: { defaultRuntimeMode: "full-access" } as unknown as WireServerSettings,
  };
}

describe("serverConfigReducer", () => {
  it("folds snapshot, settingsUpdated, and providerStatuses, and ignores unknown events", () => {
    const codex = makeConfigProvider();
    const claude = makeConfigProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
    });

    let state = applyServerConfigEvent(createInitialServerConfigState(), {
      version: 1,
      type: "snapshot",
      config: makeConfig([codex, claude]),
    });

    expect(state.environment?.environmentId).toBe("env-local");
    expect(state.providers).toHaveLength(2);
    expect(state.settings?.defaultRuntimeMode).toBe("full-access");

    state = applyServerConfigEvent(state, {
      version: 1,
      type: "settingsUpdated",
      payload: {
        settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
      },
    });
    expect(state.settings?.defaultRuntimeMode).toBe("auto");
    expect(state.config?.settings.defaultRuntimeMode).toBe("auto");

    const updatedCodex = makeConfigProvider({ status: "warning", message: "Low quota" });
    state = applyServerConfigEvent(state, {
      version: 1,
      type: "providerStatuses",
      payload: { providers: [updatedCodex, claude] },
    });
    expect(state.providers[0]?.status).toBe("warning");
    expect(state.providers[0]?.message).toBe("Low quota");

    // Older servers still send `keybindingsUpdated`.
    const legacyEvent = {
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings: [], issues: [] },
    } as unknown as Parameters<typeof applyServerConfigEvent>[1];
    expect(applyServerConfigEvent(state, legacyEvent)).toBe(state);
  });

  it("merges providerStatusDeltas by instanceId without dropping untouched models, slashCommands, skills, or workspaceSnapshots", () => {
    const codex = makeConfigProvider({
      status: "warning",
      message: "Temporary issue",
      workspaceSnapshots: [
        {
          cwd: "/workspace/hobotnica",
          checkedAt: "2026-11-27T10:00:00.000Z",
          slashCommands: [{ name: "local-cmd" }],
          skills: [],
        },
      ],
    });
    const claude = makeConfigProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false, capabilities: null },
      ],
    });

    let state = applyServerConfigEvent(createInitialServerConfigState(), {
      version: 1,
      type: "snapshot",
      config: makeConfig([codex, claude]),
    });

    const codexDelta: WireProviderStatusDelta = {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "0.160.0",
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
      checkedAt: "2026-11-27T10:05:00.000Z",
      usageLimits: {
        checkedAt: "2026-11-27T10:05:00.000Z",
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 42 }],
      },
    };
    const claudeDelta: WireProviderStatusDelta = {
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "2.1.301",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-27T10:05:00.000Z",
    };

    state = applyServerConfigEvent(state, {
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers: [codexDelta, claudeDelta] },
    });

    const nextCodex = state.providers.find((p) => p.instanceId === "codex")!;
    expect(nextCodex.version).toBe("0.160.0");
    expect(nextCodex.status).toBe("ready");
    expect(nextCodex.message).toBeUndefined();
    expect(nextCodex.models).toEqual(codex.models);
    expect(nextCodex.slashCommands).toEqual(codex.slashCommands);
    expect(nextCodex.skills).toEqual(codex.skills);
    expect(nextCodex.workspaceSnapshots).toEqual(codex.workspaceSnapshots);
    expect(nextCodex.usageLimits?.windows[0]?.usedPercent).toBe(42);

    // Unknown provider delta lacking required lists is dropped safely.
    const orphanOnly = applyProviderStatusDeltas(state.providers, [
      {
        instanceId: "unknown-provider",
        driver: "unknown",
        enabled: true,
        installed: false,
        version: null,
        status: "disabled",
        auth: { status: "unknown" },
        checkedAt: "2026-11-27T10:06:00.000Z",
      },
    ]);
    expect(orphanOnly).toEqual([]);
  });

  it("preserves machine catalog when applyRefreshedProviders receives cwd-only workspaceSnapshots", () => {
    const codex = makeConfigProvider();
    let state = applyServerConfigEvent(createInitialServerConfigState(), {
      version: 1,
      type: "snapshot",
      config: makeConfig([codex]),
    });

    state = applyRefreshedProviders(state, [
      makeConfigProvider({
        models: [],
        slashCommands: [],
        skills: [],
        workspaceSnapshots: [
          {
            cwd: "/workspace/project-a",
            checkedAt: "2026-11-27T10:10:00.000Z",
            slashCommands: [{ name: "deploy" }],
            skills: [],
          },
        ],
      }),
    ]);

    expect(state.providers[0]?.models).toEqual(codex.models);
    expect(state.providers[0]?.slashCommands).toEqual(codex.slashCommands);
    expect(state.providers[0]?.workspaceSnapshots?.[0]?.cwd).toBe("/workspace/project-a");
  });

  it("keeps the machine catalog of a provider without models through a cwd-only refresh", () => {
    const bare = makeConfigProvider({ models: [] });
    const state = applyRefreshedProviders(
      applyServerConfigEvent(createInitialServerConfigState(), {
        version: 1,
        type: "snapshot",
        config: makeConfig([bare]),
      }),
      [
        makeConfigProvider({
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [
            {
              cwd: "/workspace/project-a",
              checkedAt: "2026-11-27T10:10:00.000Z",
              slashCommands: [{ name: "deploy" }],
              skills: [],
            },
          ],
        }),
      ],
    );
    expect(state.providers[0]).toMatchObject({
      models: [],
      slashCommands: bare.slashCommands,
      skills: bare.skills,
      workspaceSnapshots: [{ cwd: "/workspace/project-a" }],
    });
  });

  it("replaces providers with empty list on authoritative snapshot or providerStatuses while applyRefreshedProviders keeps partial semantics", () => {
    const codex = makeConfigProvider();
    let state = applyServerConfigEvent(createInitialServerConfigState(), {
      version: 1,
      type: "snapshot",
      config: makeConfig([codex]),
    });
    expect(state.providers).toHaveLength(1);

    // Partial refresh with [] preserves existing providers.
    const afterEmptyRefresh = applyRefreshedProviders(state, []);
    expect(afterEmptyRefresh.providers).toHaveLength(1);

    // Authoritative snapshot with providers: [] MUST clear removed providers.
    const afterEmptySnapshot = applyServerConfigEvent(state, {
      version: 1,
      type: "snapshot",
      config: makeConfig([]),
    });
    expect(afterEmptySnapshot.providers).toEqual([]);
    expect(afterEmptySnapshot.config?.providers).toEqual([]);

    // Authoritative providerStatuses with providers: [] MUST also clear removed providers.
    state = applyServerConfigEvent(state, {
      version: 1,
      type: "providerStatuses",
      payload: { providers: [] },
    });
    expect(state.providers).toEqual([]);
  });

  it("clears only recovered providers' stale model refresh errors on pushed provider state", () => {
    const errors = { codex: "boom", claudeAgent: "nope" };
    const claude = makeConfigProvider({ instanceId: "claudeAgent", driver: "claudeAgent" });
    expect(
      clearRecoveredModelRefreshErrors(errors, {
        version: 1,
        type: "snapshot",
        config: makeConfig([makeConfigProvider(), { ...claude, modelRefreshError: "still down" }]),
      }),
    ).toEqual({ claudeAgent: "nope" });
    expect(
      clearRecoveredModelRefreshErrors(errors, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: [makeConfigProvider({ instanceId: "other" })] },
      }),
    ).toBe(errors);
    expect(
      clearRecoveredModelRefreshErrors(errors, {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: {} as WireServerSettings },
      }),
    ).toBe(errors);
  });
});
