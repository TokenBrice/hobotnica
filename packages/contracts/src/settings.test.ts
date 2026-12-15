import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { VoiceCaptureError, VoiceTranscriptionError, isValidLoopbackSttBaseUrl } from "./voice.ts";
import { ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  PersistedDelegationGuidance,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  TeamRoster,
  withIdleCompaction,
} from "./settings.ts";

const encodeVoiceCaptureError = Schema.encodeSync(Schema.toCodecJson(VoiceCaptureError));
const encodeVoiceTranscriptionError = Schema.encodeSync(
  Schema.toCodecJson(VoiceTranscriptionError),
);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it("decodes legacy settings.json keys this build no longer reads without dropping the rest", () => {
  const legacy = {
    worktreesDirectory: "/work",
    defaultTheme: "grove",
    defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
    guestSharingEnabled: true,
    workflowsEnabled: true,
    enableDeviceSupport: true,
    reviewGuideModelSelection: null,
    usageModelFilter: { include: [{ provider: "newer-provider", model: "orbit-1" }] },
    usageHistoryRetentionDays: "unlimited",
    secretProviders: {
      vault: { kind: "one_password", label: "Personal", config: { account: "my" } },
    },
  };
  const decoded = decodeServerSettings(legacy);
  expect(decoded.worktreesDirectory).toBe("/work");
  const encoded = encodeServerSettings(decoded);
  for (const key of Object.keys(legacy).filter((key) => key !== "worktreesDirectory")) {
    expect(encoded).not.toHaveProperty(key);
  }
  expect(decodeServerSettingsPatch({ defaultTheme: "grove", secretProviders: {} })).toEqual({});
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings legacy secret references", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const codex = ProviderDriverKind.make("codex");
    const grok = ProviderDriverKind.make("grok");
    expect(resolveProviderInstanceEnabled({ driver: grok })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: grok, enabled: true })).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: antigravity, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: antigravity, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: antigravity, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({
        driver: antigravity,
        enabled: true,
        config: { enabled: false },
      }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults the thread env mode to inherit and keeps stored values", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect("defaultThreadEnvMode" in encode(decodeServerSettings({}))).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("TeamRoster wake policy", () => {
  const decodeRoster = Schema.decodeUnknownExit(TeamRoster);
  const roster = (count: number, wakePolicy?: string) => ({
    id: "review",
    name: "Review",
    keywords: ["review"],
    seats: [{ id: "seat", count }],
    ...(wakePolicy === undefined ? {} : { wakePolicy }),
  });

  it("allows one wake per seat only up to twenty expanded seats", () => {
    expect(decodeRoster(roster(20, "each"))._tag).toBe("Success");
    const rejected = decodeRoster(roster(21, "each"));
    expect(rejected._tag).toBe("Failure");
    expect(String(rejected)).toContain('wakePolicy "each" allows at most 20 expanded seats.');
    expect(decodeRoster(roster(100, "all_settled"))._tag).toBe("Success");
    expect(decodeRoster(roster(100))._tag).toBe("Success");
  });
});

describe("delegation guidance", () => {
  const decodePatch = Schema.decodeUnknownExit(ServerSettingsPatch);
  const decodePersistedGuidance = Schema.decodeUnknownSync(PersistedDelegationGuidance);

  it("defaults to empty and caps the write side at 1,000 characters", () => {
    expect(decodeServerSettings({}).delegationGuidance).toBe("");
    expect(
      decodeServerSettingsPatch({ delegationGuidance: "r".repeat(1_000) }).delegationGuidance,
    ).toHaveLength(1_000);
    expect(decodePatch({ delegationGuidance: "r".repeat(1_001) })._tag).toBe("Failure");
  });

  it("trims and cuts a hand-edited value on read without splitting a surrogate pair", () => {
    expect(decodePersistedGuidance(`  ${"r".repeat(1_001)}  `)).toBe("r".repeat(1_000));
    expect(decodePersistedGuidance(`${"r".repeat(999)}\u{1F600}`)).toBe("r".repeat(999));
    expect(decodePersistedGuidance("   ")).toBe("");
  });
});

describe("voice settings", () => {
  it("preserves bridge opt-in independently when upgrading old settings", () => {
    expect(decodeServerSettings({ voice: { externalDictationBridgeEnabled: true } }).voice).toEqual(
      {
        enabled: false,
        externalDictationBridgeEnabled: true,
        shortcut: {
          code: "KeyV",
          key: "v",
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
          metaKey: false,
        },
        shortcutMode: "auto",
        customWords: [],
        cleanup: { enabled: false, consentedAt: null, modelSelection: null, correctionCue: "" },
        deviceId: null,
        language: "auto",
        maxDurationMs: 300000,
        local: { baseUrl: "http://127.0.0.1:8000", model: "Systran/faster-whisper-small" },
      },
    );
    for (const maxDurationMs of [4999, 5000.5, 300001]) {
      expect(() => decodeServerSettingsPatch({ voice: { maxDurationMs } })).toThrow();
    }
  });
  it("validates dictionary and shortcut bounds and decodes partial cleanup settings", () => {
    expect(
      decodeServerSettings({ voice: { cleanup: { correctionCue: "  исправка  " } } }).voice.cleanup,
    ).toEqual({
      enabled: false,
      consentedAt: null,
      modelSelection: null,
      correctionCue: "исправка",
    });
    for (const voice of [
      { customWords: Array.from({ length: 101 }, () => ({ term: "word" })) },
      { customWords: [{ term: "word", aliases: Array(9).fill("word") }] },
      { customWords: [{ term: "x".repeat(129) }] },
      { customWords: [{ term: "word", aliases: [" "] }] },
      { shortcutMode: "invalid" },
      { cleanup: { correctionCue: "x".repeat(65) } },
    ])
      expect(() => decodeServerSettingsPatch({ voice })).toThrow();
  });
  it("accepts literal loopback hosts with optional ports and paths", () => {
    for (const url of ["http://127.255.0.1:8080", "https://localhost/stt/", "http://[::1]:8000"]) {
      expect(isValidLoopbackSttBaseUrl(url)).toBe(true);
    }
  });
  it.each([
    "http://user:pass@localhost",
    "http://localhost?query",
    "http://localhost#fragment",
    "http://localhost?",
    "file://localhost",
    "http://127.1",
    "http://127.000.0.1",
    "http://127.0.0.256",
    "http://0.0.0.0",
    "http://[::]",
    "http://192.168.1.1",
    "http://169.254.169.254",
    "https://example.org",
    "http://127.0.0.1.example.org",
    "not a URL",
  ])("rejects %s", (baseUrl) => {
    expect(isValidLoopbackSttBaseUrl(baseUrl)).toBe(false);
    expect(() => decodeServerSettingsPatch({ voice: { local: { baseUrl } } })).toThrow();
  });
  it("omits internal causes from both RPC errors", () => {
    const cause = new Error("private");
    const capture = new VoiceCaptureError({ code: "busy", detail: "Busy", cause });
    const transcription = new VoiceTranscriptionError({
      code: "timeout",
      detail: "Timeout",
      cause,
    });
    expect(capture.cause).toBe(cause);
    expect(transcription.cause).toBe(cause);
    expect(encodeVoiceCaptureError(capture)).toEqual({
      _tag: "VoiceCaptureError",
      code: "busy",
      detail: "Busy",
    });
    expect(encodeVoiceTranscriptionError(transcription)).toEqual({
      _tag: "VoiceTranscriptionError",
      code: "timeout",
      detail: "Timeout",
    });
  });
});
