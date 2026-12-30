import { describe, it, assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@hobotnica/contracts";
import { createModelCapabilities } from "@hobotnica/shared/model";
import type { ProviderWorkspaceSnapshot } from "@hobotnica/provider-core/server/driver";
import { COMPACT_SLASH_COMMAND } from "@hobotnica/provider-core/server/snapshotProbe";

import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  booleanDescriptor,
  codexModelCapabilities,
  lifecycleSnapshot,
  makeProviderInstance,
  selectDescriptor,
} from "./ProviderRegistry.testkit.ts";

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const encodeServerProvider = Schema.encodeSync(ServerProvider);

it.effect("limits-only refresh selects enabled instances with a dedicated probe", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const instance = (id: string, enabled = true, probe = true) =>
      makeProviderInstance(
        ProviderInstanceId.make(id),
        ProviderDriverKind.make("codex"),
        id,
        Effect.die("health probe"),
        {
          enabled,
          snapshot: {
            refreshUsage: Effect.sync(() => calls.push("legacy")).pipe(Effect.asVoid),
            ...(probe
              ? { refreshLimitsOnly: Effect.sync(() => calls.push(id)).pipe(Effect.asVoid) }
              : {}),
          },
        },
      );
    const instances = [
      instance("a"),
      instance("b"),
      instance("disabled", false),
      instance("unsupported", true, false),
    ];
    yield* ProviderRegistry.refreshUsageLimits(instances, ProviderInstanceId.make("b"));
    assert.deepStrictEqual(calls, ["b"]);
    yield* ProviderRegistry.refreshUsageLimits(instances);
    assert.deepStrictEqual(calls.toSorted(), ["a", "b", "b"]);
  }),
);

describe("ProviderRegistry snapshot merging", () => {
  it("marks folder catalogs pending when a machine refresh changes the machine models", () => {
    const machineModel = {
      slug: "opencode/big-pickle",
      name: "Big Pickle",
      isCustom: false,
      capabilities: null,
    } satisfies ServerProvider["models"][number];
    const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
    const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
    const provider = {
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-03-25T00:00:00.000Z",
      version: "2.0.0",
      models: [machineModel],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;
    const withCatalog = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, "/project", {
        ...provider,
        workspaceModels: [machineModel, projectModel],
      }),
      "/plain",
      provider,
    );

    const unchanged = ProviderRegistry.mergeProviderSnapshot(withCatalog, provider);
    assert.deepStrictEqual(
      unchanged.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
      ["/project", "/plain"],
    );
    // A machine health refresh must not read as a rescan, nor erase the last one.
    const rescanned = { ...withCatalog, workspaceRescannedAt: "2026-03-25T00:01:00.000Z" };
    assert.equal(
      ProviderRegistry.mergeProviderSnapshot(rescanned, provider).workspaceRescannedAt,
      "2026-03-25T00:01:00.000Z",
    );
    assert.equal(
      ProviderRegistry.mergeProviderSnapshot(rescanned, {
        ...provider,
        workspaceRescannedAt: "2026-03-25T00:02:00.000Z",
      }).workspaceRescannedAt,
      "2026-03-25T00:02:00.000Z",
    );
    assert.equal(unchanged.workspaceRescannedAt, undefined);
    const changed = ProviderRegistry.mergeProviderSnapshot(withCatalog, {
      ...provider,
      models: [machineModel, addedModel],
    });
    assert.deepStrictEqual(
      changed.workspaceSnapshots?.map(({ cwd, models, modelsPending }) => ({
        cwd,
        models,
        modelsPending,
      })),
      [
        { cwd: "/project", models: [machineModel, projectModel], modelsPending: true },
        // Its folder may define a model the machine catalog just dropped.
        { cwd: "/plain", models: undefined, modelsPending: true },
      ],
    );
  });

  it("stores workspace skills, commands and options without changing machine metadata", () => {
    const provider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-03-25T00:00:00.000Z",
      version: "1.0.0",
      models: [],
      slashCommands: [{ name: "global" }],
      skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
    } satisfies ServerProvider;
    const projectModels = [
      { slug: "project-model", name: "Project Model", isCustom: false, capabilities: null },
    ] satisfies ServerProvider["models"];
    const scopedSnapshot = {
      ...provider,
      checkedAt: "2026-03-25T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
      workspaceModels: projectModels,
      optionDescriptors: [
        {
          id: "agent",
          label: "Agent",
          type: "select",
          options: [{ id: "readonly", label: "Readonly" }],
        },
      ],
    } satisfies ProviderWorkspaceSnapshot;

    const result = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      provider,
      "/project",
      scopedSnapshot,
    );

    assert.deepStrictEqual(result.slashCommands, provider.slashCommands);
    assert.deepStrictEqual(result.skills, provider.skills);
    assert.strictEqual(result.models, provider.models);
    const decoded = decodeServerProvider(encodeServerProvider(result));
    assert.deepStrictEqual(decoded.workspaceSnapshots, [
      {
        cwd: "/project",
        checkedAt: scopedSnapshot.checkedAt,
        slashCommands: scopedSnapshot.slashCommands,
        skills: scopedSnapshot.skills,
        optionDescriptors: scopedSnapshot.optionDescriptors,
        models: projectModels,
      },
    ]);

    const pendingSnapshot = {
      ...scopedSnapshot,
      slashCommands: [COMPACT_SLASH_COMMAND],
      slashCommandsPending: true,
      workspaceModelsPending: true,
    } satisfies ProviderWorkspaceSnapshot;
    const partial = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      result,
      "/project",
      pendingSnapshot,
    );
    assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
    assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
    assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.models, projectModels);
    assert.strictEqual(partial.workspaceSnapshots?.[0]?.modelsPending, true);
    const otherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      partial,
      "/other-project",
      pendingSnapshot,
    );
    assert.deepStrictEqual(otherProject.workspaceSnapshots?.[1]?.slashCommands, [
      COMPACT_SLASH_COMMAND,
    ]);
    const recovered = ProviderRegistry.upsertProviderWorkspaceSnapshot(partial, "/project", {
      ...scopedSnapshot,
      slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
    });
    assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
      COMPACT_SLASH_COMMAND,
      { name: "replacement" },
    ]);
    assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
    assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.models, projectModels);
    assert.strictEqual(recovered.workspaceSnapshots?.[0]?.modelsPending, undefined);
    const withoutModels = ProviderRegistry.upsertProviderWorkspaceSnapshot(recovered, "/project", {
      ...scopedSnapshot,
      workspaceModels: undefined,
    });
    assert.strictEqual(withoutModels.workspaceSnapshots?.[0]?.models, undefined);

    const { optionDescriptors, ...failedSnapshot } = scopedSnapshot;
    const firstFailure = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      provider,
      "/project",
      failedSnapshot,
    );
    assert.strictEqual(
      Object.hasOwn(firstFailure.workspaceSnapshots![0]!, "optionDescriptors"),
      false,
    );
    const failedOtherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      recovered,
      "/other-project",
      failedSnapshot,
    );
    assert.strictEqual(
      Object.hasOwn(failedOtherProject.workspaceSnapshots![1]!, "optionDescriptors"),
      false,
    );

    for (const clearedDescriptors of [[], [{ ...optionDescriptors[0]!, options: [] }]]) {
      const cleared = ProviderRegistry.upsertProviderWorkspaceSnapshot(recovered, "/project", {
        ...scopedSnapshot,
        optionDescriptors: clearedDescriptors,
      });
      assert.deepStrictEqual(
        cleared.workspaceSnapshots?.[0]?.optionDescriptors,
        clearedDescriptors,
      );
    }

    const failedRefresh = ProviderRegistry.upsertProviderWorkspaceSnapshot(
      failedOtherProject,
      "/project",
      failedSnapshot,
    );
    assert.deepStrictEqual(
      failedRefresh.workspaceSnapshots?.[1]?.optionDescriptors,
      optionDescriptors,
    );
  });

  it("preserves previously discovered provider models when a refresh returns none", () => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-04-14T00:00:00.000Z",
      version: "2026.04.09-f2b0fcd",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus 4.6",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("reasoning", "Reasoning", [
                { id: "high", label: "High", isDefault: true },
              ]),
              booleanDescriptor("fastMode", "Fast Mode"),
              booleanDescriptor("thinking", "Thinking"),
            ],
          }),
        },
      ],
      slashCommands: [{ name: "review", description: "Review changes" }],
      skills: [
        {
          name: "typescript",
          description: "TypeScript help",
          path: "/skills/typescript/SKILL.md",
          enabled: true,
        },
      ],
    } as const satisfies ServerProvider;
    const refreshedProvider = {
      ...previousProvider,
      status: "warning",
      checkedAt: "2026-04-14T00:01:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
      [...previousProvider.models],
    );
    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
      [],
    );
    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
      [],
    );
  });

  it("does not bring back models the installed CLI is too old to run", () => {
    const pendingProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      status: "warning",
      enabled: true,
      installed: false,
      auth: { status: "unknown" },
      checkedAt: "2026-04-14T00:00:00.000Z",
      version: null,
      models: [
        { slug: "claude-old", name: "Old", isCustom: false, capabilities: null },
        { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const probedProvider = {
      ...pendingProvider,
      status: "ready",
      installed: true,
      auth: { status: "authenticated" },
      version: "1.0.0",
      models: [pendingProvider.models[0]],
      updateRequiredModels: [{ slug: "claude-next", name: "Next", minVersion: "1.1.0" }],
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(pendingProvider, probedProvider).models,
      [...probedProvider.models],
    );
  });

  it("does not bring back models on a sub-provider that is now unavailable", () => {
    const subProviderModel = (slug: string, subProvider: string) => ({
      slug,
      name: slug,
      subProvider,
      isCustom: false,
      capabilities: null,
    });
    const previousProvider = {
      instanceId: ProviderInstanceId.make("fx"),
      driver: ProviderDriverKind.make("fx"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-04-14T00:00:00.000Z",
      version: "0.0.17",
      models: [subProviderModel("gateway:a", "Gateway"), subProviderModel("codex:b", "Codex")],
      subProviders: [{ name: "Gateway" }, { name: "Codex" }],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const refreshedProvider = {
      ...previousProvider,
      status: "warning",
      models: [],
      subProviders: [{ name: "Gateway" }, { name: "Codex", unavailableReason: "Signed out." }],
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
      [previousProvider.models[0]],
    );
  });

  it("retains ACP Registry models while discovery has not completed", () => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_codex"),
      driver: ProviderDriverKind.make("acpRegistry"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-08-13T00:00:00.000Z",
      version: "1.2.0",
      models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const checkingProvider = {
      ...previousProvider,
      checkedAt: "2026-08-13T00:01:00.000Z",
      auth: { status: "unknown" },
      message: "Checking ACP authentication, models, and commands in the background...",
      models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
    } satisfies ServerProvider;
    const confirmedCheckingProvider = {
      ...checkingProvider,
      auth: { status: "authenticated" },
    } satisfies ServerProvider;
    const failedProbeProvider = {
      ...checkingProvider,
      status: "warning",
      message: "ACP discovery failed.",
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, checkingProvider).models,
      [
        { slug: "default", name: "Default", isCustom: false, capabilities: null },
        { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
      ],
    );
    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, confirmedCheckingProvider).models,
      [
        { slug: "default", name: "Default", isCustom: false, capabilities: null },
        { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
      ],
    );
    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProbeProvider).models,
      [
        { slug: "default", name: "Default", isCustom: false, capabilities: null },
        { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
      ],
    );
  });

  it.each([
    ["grok", "warning"],
    ["cursor", "error"],
    ["muse", "error"],
    ["fx", "warning"],
  ] as const)("drops %s models a completed listing no longer returns", (driver, failedStatus) => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-10-30T00:00:00.000Z",
      version: "1.0.0",
      models: [
        { slug: "current-model", name: "Current", isCustom: false, capabilities: null },
        { slug: "retired-model", name: "Retired", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const refreshedProvider = {
      ...previousProvider,
      checkedAt: "2026-10-30T00:01:00.000Z",
      models: [previousProvider.models[0]],
    } satisfies ServerProvider;
    const failedProvider = {
      ...refreshedProvider,
      status: failedStatus,
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
      [previousProvider.models[0]],
    );
    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProvider).models,
      [...previousProvider.models],
    );
  });

  it("marks a ready catalog retained for one failed check", () => {
    const readyProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-10-30T00:00:00.000Z",
      version: "1.0.0",
      models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const failedProvider = {
      ...readyProvider,
      status: "error",
      auth: { status: "unknown" },
      checkedAt: "2026-10-30T00:01:00.000Z",
      models: [],
    } as const satisfies ServerProvider;
    const merge = ProviderRegistry.mergeProviderSnapshot;

    const failedOnce = merge(readyProvider, failedProvider);
    assert.deepStrictEqual(failedOnce.models, [...readyProvider.models]);
    assert.strictEqual(failedOnce.modelsRetained, true);
    assert.strictEqual(merge(failedOnce, failedProvider).modelsRetained, true);
    assert.strictEqual(
      merge(failedOnce, { ...failedProvider, checkedAt: "2026-10-30T00:02:00.000Z" })
        .modelsRetained,
      undefined,
    );
    assert.strictEqual(merge(failedOnce, readyProvider).modelsRetained, undefined);
    const customOnly = {
      ...readyProvider,
      models: [{ slug: "bailian", name: "bailian", isCustom: true, capabilities: null }],
    } satisfies ServerProvider;
    assert.strictEqual(
      merge(customOnly, { ...failedProvider, models: customOnly.models }).modelsRetained,
      true,
    );
    assert.strictEqual(
      merge(readyProvider, { ...failedProvider, installed: false }).modelsRetained,
      undefined,
    );
    assert.strictEqual(
      merge(readyProvider, { ...failedProvider, auth: { status: "unauthenticated" } })
        .modelsRetained,
      undefined,
    );
  });

  it.each(["claudeAgent"] as const)("keeps %s models a ready probe can omit", (driver) => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-10-30T00:00:00.000Z",
      version: "1.0.0",
      models: [
        { slug: "built-in-model", name: "Built-in", isCustom: false, capabilities: null },
        { slug: "listed-model", name: "Listed", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const partialProvider = {
      ...previousProvider,
      checkedAt: "2026-10-30T00:01:00.000Z",
      models: [previousProvider.models[0]],
      ...(driver === "claudeAgent" ? { modelsIncomplete: true } : {}),
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, partialProvider).models,
      [...previousProvider.models],
    );
  });

  it("drops a Claude gateway model the same gateway no longer lists (#43603)", () => {
    const auth = {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:15721",
    } as const;
    const previousProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      status: "ready",
      enabled: true,
      installed: true,
      auth,
      checkedAt: "2026-11-25T00:00:00.000Z",
      version: "2.1.332",
      models: [
        { slug: "claude-sonnet-5-5", name: "Sonnet 5.5", isCustom: false, capabilities: null },
        {
          slug: "gw--model:free[1m]",
          name: "gw--model:free",
          isCustom: false,
          capabilities: null,
        },
        { slug: "gw--model:free", name: "gw--model:free", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const refreshedProvider = {
      ...previousProvider,
      checkedAt: "2026-11-26T00:00:00.000Z",
      models: [previousProvider.models[0], previousProvider.models[1]],
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
        (model) => model.slug,
      ),
      ["claude-sonnet-5-5", "gw--model:free[1m]"],
    );
  });

  describe("Antigravity model inventories", () => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make("antigravity-personal"),
      driver: ProviderDriverKind.make("antigravity"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-09-02T00:00:00.000Z",
      version: "0.1.3",
      models: [
        {
          slug: "gemini-3.1-pro-high",
          name: "Gemini 3.1 Pro High",
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "gemini-3-flash",
          name: "Gemini 3 Flash",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;

    it("clears models after sign-out, disable, uninstall, or an empty successful refresh", () => {
      const emptyProvider = {
        ...previousProvider,
        checkedAt: "2026-09-02T00:01:00.000Z",
        models: [],
      } satisfies ServerProvider;
      const clearedProviders = [
        { ...emptyProvider, status: "warning", auth: { status: "unauthenticated" } },
        { ...emptyProvider, status: "error", auth: { status: "unauthenticated" } },
        { ...emptyProvider, status: "disabled", enabled: false },
        { ...emptyProvider, status: "error", enabled: false },
        { ...emptyProvider, status: "error", installed: false, auth: { status: "unknown" } },
        emptyProvider,
      ] satisfies ReadonlyArray<ServerProvider>;

      for (const provider of clearedProviders) {
        const afterRemoval = ProviderRegistry.mergeProviderSnapshot(previousProvider, provider);
        assert.deepStrictEqual(afterRemoval.models, []);

        const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRemoval, {
          ...emptyProvider,
          status: "error",
          auth: { status: "unknown" },
        });
        assert.deepStrictEqual(afterFailure.models, []);
      }
    });

    it("drops stale non-Google models when retaining Antigravity inventory across passive checks", () => {
      const previousWithThirdParty = {
        ...previousProvider,
        models: [
          ...previousProvider.models,
          {
            slug: "opus-5.5",
            name: "Claude Opus 5.5",
            isCustom: false,
            capabilities: null,
          },
        ],
      } satisfies ServerProvider;
      const passiveCheck = {
        ...previousProvider,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-09-02T00:01:00.000Z",
        models: [],
      } satisfies ServerProvider;

      const merged = ProviderRegistry.mergeProviderSnapshot(previousWithThirdParty, passiveCheck);
      assert.deepStrictEqual(
        merged.models.map((model) => model.slug),
        ["gemini-3.1-pro-high", "gemini-3-flash"],
      );
    });

    it("drops stale deepseek-v4-pro when retaining DeepSeek inventory across non-ready checks", () => {
      const deepseekDriver = ProviderDriverKind.make("deepseek");
      const previousDeepSeek = {
        instanceId: ProviderInstanceId.make("deepseek"),
        driver: deepseekDriver,
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "api-key" },
        checkedAt: "2026-12-14T00:00:00.000Z",
        version: "0.2.2",
        models: [
          {
            slug: "deepseek-flash",
            name: "DeepSeek Flash",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
          {
            slug: "deepseek-v4-pro",
            name: "DeepSeek V4 Pro",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const failedCheck = {
        ...previousDeepSeek,
        status: "error",
        checkedAt: "2026-12-14T00:01:00.000Z",
        models: [],
      } satisfies ServerProvider;

      const merged = ProviderRegistry.mergeProviderSnapshot(previousDeepSeek, failedCheck);
      assert.deepStrictEqual(
        merged.models.map((model) => model.slug),
        ["deepseek-flash"],
      );
    });
  });

  describe("Antigravity saved account", () => {
    const signedIn = {
      instanceId: ProviderInstanceId.make("antigravity-personal"),
      driver: ProviderDriverKind.make("antigravity"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      checkedAt: "2026-09-05T00:00:00.000Z",
      version: "1.5.12",
      models: [
        {
          slug: "gemini-3.7-flash-high",
          name: "Gemini 3.7 Flash",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [{ name: "plan" }],
      skills: [],
    } as const satisfies ServerProvider;
    const uncheckedMessage = "Antigravity is installed. Google account access is not checked yet.";
    const restartProbe = {
      ...signedIn,
      status: "warning",
      auth: { status: "unknown" },
      checkedAt: "2026-09-05T00:01:00.000Z",
      message: uncheckedMessage,
      models: [],
    } as const satisfies ServerProvider;

    it("keeps the saved Google account through restart health checks", () => {
      const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, restartProbe);
      const { message: _uncheckedMessage, ...probeWithoutMessage } = restartProbe;
      assert.deepStrictEqual(merged, {
        ...probeWithoutMessage,
        status: "ready",
        auth: signedIn.auth,
        models: signedIn.models,
      });
      assert.equal("message" in merged, false);
      assert.deepStrictEqual(ProviderRegistry.mergeProviderSnapshot(merged, restartProbe), merged);
    });

    it("retains nextProvider.auth.email when the cached sign-in had no email or an older email", () => {
      const probeWithEmail = {
        ...restartProbe,
        auth: {
          status: "unknown",
          type: "oauth-personal",
          email: "startup@example.com",
        },
      } as const satisfies ServerProvider;
      const mergedFromEmailLessCache = ProviderRegistry.mergeProviderSnapshot(
        signedIn,
        probeWithEmail,
      );
      assert.deepStrictEqual(mergedFromEmailLessCache.auth, {
        ...signedIn.auth,
        email: "startup@example.com",
      });

      const updatedProbe = {
        ...restartProbe,
        auth: {
          status: "unknown",
          type: "oauth-personal",
          email: "updated@example.com",
        },
      } as const satisfies ServerProvider;
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(mergedFromEmailLessCache, updatedProbe).auth,
        {
          ...signedIn.auth,
          email: "updated@example.com",
        },
      );

      // When a subsequent probe omits email, keep the previously known email.
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(mergedFromEmailLessCache, restartProbe).auth,
        {
          ...signedIn.auth,
          email: "startup@example.com",
        },
      );
    });

    it("does not invent an account after sign-out, disable, uninstall, or for other providers", () => {
      const untouched = [
        { ...restartProbe, auth: { status: "unauthenticated" } },
        { ...restartProbe, status: "disabled", enabled: false },
        { ...restartProbe, status: "error", installed: false },
        { ...restartProbe, driver: ProviderDriverKind.make("codex") },
        { ...restartProbe, auth: { status: "unknown", type: "gemini-api-key" } },
      ] satisfies ReadonlyArray<ServerProvider>;
      for (const next of untouched) {
        const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, next);
        assert.deepStrictEqual(merged.auth, next.auth);
        assert.equal(merged.status, next.status);
        assert.equal(merged.message, next.message);
      }
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(
          { ...signedIn, auth: { status: "unknown" } },
          restartProbe,
        ).auth,
        { status: "unknown" },
      );
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(
          { ...signedIn, driver: ProviderDriverKind.make("codex") },
          restartProbe,
        ).auth.status,
        "unknown",
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(signedIn, {
          ...restartProbe,
          auth: { status: "unknown", type: "oauth-personal" },
        }).auth,
        signedIn.auth,
      );
    });

    it("keeps scanned folders through health checks until Antigravity cannot run", () => {
      const scanned = ["/project", "/plain"].reduce<ServerProvider>(
        (provider, cwd) =>
          ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, cwd, {
            ...signedIn,
            skills: [{ name: "review", path: `${cwd}/SKILL.md`, enabled: true }],
          }),
        signedIn,
      );
      const healthCheck = { ...signedIn, checkedAt: "2026-09-05T00:01:00.000Z" };
      const sessionFolder = {
        cwd: "/project",
        checkedAt: healthCheck.checkedAt,
        slashCommands: [{ name: "swarm" }],
        skills: [],
      };
      const kept = [
        healthCheck,
        restartProbe,
        { ...restartProbe, installed: false, version: null },
      ] satisfies ReadonlyArray<ServerProvider>;
      for (const next of kept) {
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
            .workspaceSnapshots,
          scanned.workspaceSnapshots,
        );
      }
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(scanned, {
          ...healthCheck,
          workspaceSnapshots: [sessionFolder],
        }).workspaceSnapshots,
        [...scanned.workspaceSnapshots!.slice(1), sessionFolder],
      );
      const cleared = [
        { ...healthCheck, auth: { status: "unauthenticated" } },
        { ...healthCheck, status: "disabled", enabled: false },
        { ...healthCheck, status: "error", installed: false },
      ] satisfies ReadonlyArray<ServerProvider>;
      for (const next of cleared) {
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
            .workspaceSnapshots,
          [],
        );
      }
    });
  });

  it("fills missing capabilities from the previous provider snapshot", () => {
    const previousProvider = {
      instanceId: ProviderInstanceId.make("cursor"),
      driver: ProviderDriverKind.make("cursor"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-04-14T00:00:00.000Z",
      version: "2026.04.09-f2b0fcd",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus 4.6",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("reasoning", "Reasoning", [
                { id: "high", label: "High", isDefault: true },
              ]),
              booleanDescriptor("fastMode", "Fast Mode"),
              booleanDescriptor("thinking", "Thinking"),
            ],
          }),
        },
      ],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const refreshedProvider = {
      ...previousProvider,
      checkedAt: "2026-04-14T00:01:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus 4.6",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [],
          }),
        },
      ],
    } satisfies ServerProvider;

    assert.deepStrictEqual(
      ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
      [...previousProvider.models],
    );
  });

  it("drops options that a new version's complete listing no longer reports", () => {
    const model = (capabilities: ServerProvider["models"][number]["capabilities"]) => ({
      slug: "gpt-6.1-sol",
      name: "Sol",
      isCustom: false,
      capabilities,
    });
    const empty = createModelCapabilities({ optionDescriptors: [] });
    const previous = { ...lifecycleSnapshot("1.0.0"), models: [model(codexModelCapabilities)] };
    const merged = (next: Partial<ServerProvider>, capabilities: typeof empty | null = empty) =>
      ProviderRegistry.mergeProviderSnapshot(previous, {
        ...lifecycleSnapshot("2.0.0"),
        ...next,
        models: [model(capabilities)],
      }).models[0]?.capabilities;

    assert.deepStrictEqual(merged({}), empty);
    assert.deepStrictEqual(merged({ version: "1.0.0" }), codexModelCapabilities);
    assert.deepStrictEqual(merged({ status: "warning" }), codexModelCapabilities);
    assert.deepStrictEqual(merged({}, null), codexModelCapabilities);
  });
});

it("only reuses a complete workspace snapshot within its TTL", () => {
  const snapshot = {
    cwd: "/work",
    checkedAt: "2026-01-01T00:00:00.000Z",
    skills: [],
    slashCommands: [],
  };
  const now = Date.parse(snapshot.checkedAt);
  assert.isTrue(ProviderRegistry.workspaceSnapshotReady(snapshot, now));
  assert.isFalse(ProviderRegistry.workspaceSnapshotReady(undefined, now));
  assert.isFalse(
    ProviderRegistry.workspaceSnapshotReady({ ...snapshot, modelsPending: true }, now),
  );
  assert.isFalse(
    ProviderRegistry.workspaceSnapshotReady(snapshot, now + PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS),
  );
});
