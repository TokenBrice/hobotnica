import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import { codexRateLimitsToLimits, codexUsageLimitResetAt } from "../provider/codexUsageLimits.ts";
import {
  capabilityQuotaHeadroom,
  providerQuotaBlockedUntil,
  selectQuotaFailoverCandidates,
} from "./QuotaRoutingService.ts";
import { providerRuntimeMode } from "./RuntimePolicy.ts";

const codex = ProviderInstanceId.make("codex");
const personal = ProviderInstanceId.make("personal");
const alias = ProviderInstanceId.make("alias");
const backupAlias = ProviderInstanceId.make("backup-alias");
const claude = ProviderInstanceId.make("claudeAgent");
const projectId = ProjectId.make("project:quota-routing");
const sourceSelection = { instanceId: codex, model: "model" };
const fallback = { instanceId: claude, model: "model" };
const driver = ProviderDriverKind.make("codex");
const start = "2026-10-01T00:00:00.000Z";
const reset = "2026-10-01T01:00:00.000Z";

function provider(
  instanceId: ProviderInstanceId,
  usedPercent: number,
  overrides?: Partial<ServerProvider>,
): ServerProvider {
  return {
    instanceId,
    driver: instanceId === claude ? ProviderDriverKind.make("claudeAgent") : driver,
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: start,
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["approval-required"],
    usageLimits: {
      checkedAt: start,
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent }],
    },
    ...overrides,
  };
}

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  fallbackModelSelection: fallback,
  providerInstances: {
    [personal]: { driver },
    [alias]: { driver },
    [backupAlias]: { driver },
  },
};
const select = (overrides: Partial<Parameters<typeof selectQuotaFailoverCandidates>[0]> = {}) =>
  selectQuotaFailoverCandidates({
    sourceSelection,
    effectivePolicy: {
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: "/repo",
    },
    settings,
    providers: [provider(codex, 100), provider(claude, 0)],
    projectId,
    purpose: "implicit-launch",
    now: Date.parse(start),
    ...overrides,
  });

it("reports only numeric headroom from quota telemetry", () => {
  const providerWithQuota = provider(codex, 0, {
    usageLimits: {
      checkedAt: start,
      credentialFingerprint: "private-credential",
      externalUsage: {
        label: "Private Account Name",
        url: "https://example.test/person@example.test",
      },
      windows: [
        {
          id: "person@example.test",
          kind: "session",
          label: "Private Account Name",
          usedPercent: 19,
        },
        {
          id: "private-model-quota",
          kind: "other",
          label: "person@example.test",
          usedPercent: 100,
          modelIds: ["model"],
          resetsAt: reset,
        },
      ],
    },
  });
  assert.deepEqual(
    capabilityQuotaHeadroom(providerWithQuota, ["model", "another-model"], Date.parse(start), []),
    {
      remainingPercent: 81,
      modelBlocks: [{ model: "model", blockedUntil: reset }],
    },
  );
});

it.effect("keeps Sonnet available for delegation and fallback when only Fable is exhausted", () =>
  Effect.gen(function* () {
    const fable = { instanceId: claude, model: "claude-fable-5" };
    const sonnet = { instanceId: claude, model: "claude-sonnet-5" };
    const models = [fable, sonnet].map(({ model }) => ({
      slug: model,
      name: model,
      isCustom: false,
      capabilities: null,
    }));
    const { limits } = claudeUsageResponseToLimits({
      checkedAt: start,
      models,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 54, resets_at: reset },
          seven_day: { utilization: 18.4, resets_at: reset },
          ...({
            model_scoped: [
              { display_name: "Fable", utilization: 100, resets_at: reset },
              { display_name: "Unknown", utilization: 100, resets_at: null },
            ],
          } as object),
        },
      },
    });
    const account = provider(claude, 0, { models, usageLimits: limits });
    const now = Date.parse(start);
    assert.isUndefined(providerQuotaBlockedUntil(account, now));
    assert.deepEqual(
      capabilityQuotaHeadroom(
        account,
        models.map(({ slug }) => slug),
        now,
        [],
      ),
      {
        remainingPercent: 46,
        modelBlocks: [{ model: fable.model, blockedUntil: reset }],
      },
    );
    const input = {
      providers: [account],
      settings: {
        ...settings,
        quotaFailoverMode: "same-driver" as const,
        quotaFailoverChain: [fable, sonnet],
      },
    };
    assert.deepEqual(
      (yield* select({ ...input, sourceSelection: fable })).map(({ selection }) => selection),
      [sonnet],
    );
    assert.isEmpty(yield* select({ ...input, sourceSelection: sonnet }));
    const unknownOnly = {
      ...limits,
      windows: limits.windows.filter((window) => !window.modelIds?.length),
    };
    assert.isEmpty(
      yield* select({
        ...input,
        providers: [{ ...account, usageLimits: unknownOnly }],
        purpose: "automatic",
        sourceSelection: sonnet,
      }),
    );
  }),
);

it.effect("skips aliases sharing the rejected Claude allowance before a fresh probe", () =>
  Effect.gen(function* () {
    const rejected = { instanceId: claude, model: "claude-fable-5-2" };
    const sibling = { instanceId: claude, model: "claude-fable-5-1" };
    const sonnet = { instanceId: claude, model: "claude-sonnet-5" };
    const account = provider(claude, 0, {
      models: [rejected, sibling, sonnet].map(({ model }) => ({
        slug: model,
        name: model,
        isCustom: false,
        capabilities: null,
        aliases: model === sibling.model ? ["fable-stable"] : [],
      })),
      usageLimits: {
        checkedAt: start,
        windows: [
          { id: "session", kind: "session", label: "Session", usedPercent: 10 },
          {
            id: "fable",
            kind: "other",
            label: "Fable",
            usedPercent: 98,
            modelIds: [rejected.model, sibling.model],
            resetsAt: reset,
          },
        ],
      },
    });
    const candidates = yield* select({
      purpose: "automatic",
      sourceSelection: rejected,
      providers: [account],
      settings: {
        ...settings,
        quotaFailoverMode: "same-driver",
        quotaFailoverChain: [{ ...sibling, model: "fable-stable" }, sibling, sonnet],
      },
    });
    assert.deepEqual(
      candidates.map(({ selection }) => selection),
      [sonnet],
    );
  }),
);

it.effect("uses the same team plan reset for delegation, fallback and retries", () =>
  Effect.gen(function* () {
    const snapshot = {
      planType: "team",
      primary: { usedPercent: 100, resetsAt: 1_784_600_000 },
      secondary: { usedPercent: 14 },
      individualLimit: { remainingPercent: 0, resetsAt: 1_796_083_200 },
    };
    const checkedAt = "2026-07-18T10:00:00.000Z";
    const now = Date.parse(checkedAt);
    const account = provider(codex, 0, {
      usageLimits: codexRateLimitsToLimits({ checkedAt, snapshot }),
    });
    const blockedUntil = "2026-07-21T02:13:20.000Z";
    assert.equal(providerQuotaBlockedUntil(account, now), blockedUntil);
    assert.equal(codexUsageLimitResetAt(snapshot), blockedUntil);
    const providers = [account, provider(claude, 0)];
    assert.deepEqual(
      (yield* select({ providers, now })).map(({ selection }) => selection),
      [fallback],
    );
    const after = Date.parse(blockedUntil);
    assert.isUndefined(providerQuotaBlockedUntil(account, after));
    assert.isEmpty(yield* select({ providers, now: after }));
  }),
);

it("merges observed usage-limit resets into capability model blocks", () => {
  const now = Date.parse(start);
  const later = "2026-10-01T02:00:00.000Z";
  const earlier = "2026-10-01T00:30:00.000Z";
  const { usageLimits: _snapshot, ...withoutSnapshot } = provider(codex, 0);
  // Without a snapshot the observation alone blocks, listed model or not.
  assert.deepEqual(
    capabilityQuotaHeadroom(withoutSnapshot, ["model", "listed"], now, [
      { model: "model", limitedUntil: reset },
      { model: "unlisted", limitedUntil: later },
    ]),
    {
      modelBlocks: [
        { model: "model", blockedUntil: reset },
        { model: "unlisted", blockedUntil: later },
      ],
    },
  );
  const snapshotBlock = provider(codex, 0, {
    usageLimits: {
      checkedAt: start,
      windows: [
        {
          id: "private-model-quota",
          kind: "other",
          label: "Private Account Name",
          usedPercent: 100,
          modelIds: ["model"],
          resetsAt: reset,
        },
      ],
    },
  });
  // With a snapshot block the later of the two times wins, from either side.
  assert.deepEqual(
    capabilityQuotaHeadroom(snapshotBlock, ["model"], now, [
      { model: "model", limitedUntil: later },
    ]),
    { modelBlocks: [{ model: "model", blockedUntil: later }] },
  );
  assert.deepEqual(
    capabilityQuotaHeadroom(snapshotBlock, ["model"], now, [
      { model: "model", limitedUntil: earlier },
    ]),
    { modelBlocks: [{ model: "model", blockedUntil: reset }] },
  );
  // A snapshot that cannot say when keeps its null.
  const unknownReset = provider(codex, 0, {
    usageLimits: {
      checkedAt: start,
      windows: [
        {
          id: "private-model-quota",
          kind: "other",
          label: "Private Account Name",
          usedPercent: 100,
          modelIds: ["model"],
        },
      ],
    },
  });
  assert.deepEqual(
    capabilityQuotaHeadroom(unknownReset, ["model"], now, [
      { model: "model", limitedUntil: later },
    ]),
    { modelBlocks: [{ model: "model", blockedUntil: null }] },
  );
});

it.effect("only offers expired and failed quota observations for manual routing", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(start));
    const providers = [
      provider(codex, 100),
      provider(personal, 30, {
        usageLimits: {
          checkedAt: start,
          windows: [
            { id: "session", kind: "session", label: "Session", usedPercent: 30, resetsAt: reset },
          ],
        },
      }),
    ];
    const policy = {
      settings: {
        ...settings,
        quotaFailoverMode: "same-driver" as const,
        quotaFailoverChain: [{ instanceId: personal, model: "model" }],
      },
    };
    assert.deepEqual(
      (yield* select({ ...policy, providers, now: yield* Clock.currentTimeMillis })).map(
        ({ quota }) => quota,
      ),
      ["available"],
    );
    yield* TestClock.adjust("1 hour");
    const now = yield* Clock.currentTimeMillis;
    assert.isEmpty(yield* select({ ...policy, providers, now }));
    assert.deepEqual(
      (yield* select({ ...policy, providers, now, purpose: "manual" })).map(({ quota }) => quota),
      ["unknown"],
    );

    const failed = provider(personal, 10);
    const failedProviders = [
      provider(codex, 100),
      { ...failed, usageLimits: { ...failed.usageLimits!, lastProbeFailed: true as const } },
    ];
    assert.isEmpty(
      yield* select({ ...policy, providers: failedProviders, now: Date.parse(start) }),
    );
    assert.deepEqual(
      (yield* select({ ...policy, providers: failedProviders, now, purpose: "manual" })).map(
        ({ quota }) => quota,
      ),
      ["unknown"],
    );
  }),
);

it.effect(
  "honors the legacy launch fallback only without a global chain, and zero spend caps",
  () =>
    Effect.gen(function* () {
      assert.deepEqual(
        (yield* select()).map(({ selection }) => selection),
        [fallback],
      );
      assert.isEmpty(yield* select({ purpose: "automatic" }));
      assert.isEmpty(
        yield* select({
          settings: { ...settings, quotaFailoverChain: [{ instanceId: personal, model: "model" }] },
          providers: [provider(codex, 100), provider(personal, 100), provider(claude, 0)],
        }),
      );
      const capped = { checkedAt: start, windows: [], zeroSpendCap: true };
      const source = provider(codex, 0, { usageLimits: capped });
      assert.deepEqual(
        (yield* select({ providers: [source, provider(claude, 0)] })).map(
          ({ selection }) => selection,
        ),
        [fallback],
      );
      assert.isEmpty(
        yield* select({
          providers: [provider(codex, 100), provider(claude, 0, { usageLimits: capped })],
        }),
      );
    }),
);

it.effect("skips aliases of the source and deduplicates target quota buckets in chain order", () =>
  Effect.gen(function* () {
    const source = provider(codex, 100, {
      auth: { status: "authenticated", email: "User@example.com" },
    });
    const aliasedSource = provider(alias, 10, {
      auth: { status: "authenticated", email: "user@example.com" },
    });
    const first = provider(personal, 20);
    const fingerprint = "credential-fingerprint";
    const providers = [
      source,
      aliasedSource,
      { ...first, usageLimits: { ...first.usageLimits!, credentialFingerprint: fingerprint } },
      provider(backupAlias, 5, {
        usageLimits: { ...first.usageLimits!, credentialFingerprint: fingerprint },
      }),
    ];
    const poolSettings: ServerSettings = {
      ...settings,
      quotaFailoverMode: "same-driver",
      quotaFailoverChain: [alias, personal, backupAlias].map((instanceId) => ({
        instanceId,
        model: "model",
      })),
    };
    const result = yield* select({ settings: poolSettings, providers });
    assert.deepEqual(
      result.map(({ selection }) => selection.instanceId),
      [personal],
    );
    assert.isEmpty(
      yield* select({
        settings: poolSettings,
        providers,
        visitedBuckets: new Set(result.map(({ bucket }) => bucket)),
      }),
    );
  }),
);

it.effect("skips an alias of an earlier blocked bucket even when it reports headroom", () =>
  Effect.gen(function* () {
    const fingerprint = "prior-account";
    const oldSource = provider(codex, 100);
    const original = {
      ...oldSource,
      usageLimits: { ...oldSource.usageLimits!, credentialFingerprint: fingerprint },
    };
    const first = yield* select({
      purpose: "automatic",
      settings: {
        ...settings,
        quotaFailoverMode: "same-driver",
        quotaFailoverChain: [{ instanceId: personal, model: "model" }],
      },
      providers: [original, provider(personal, 10)],
    });
    assert.lengthOf(first, 1);
    const reportingAlias = provider(alias, 5);
    const aliasWithFingerprint = {
      ...reportingAlias,
      usageLimits: { ...reportingAlias.usageLimits!, credentialFingerprint: fingerprint },
    };
    assert.isEmpty(
      yield* select({
        purpose: "automatic",
        sourceSelection: first[0]!.selection,
        settings: {
          ...settings,
          quotaFailoverMode: "same-driver",
          quotaFailoverChain: [{ instanceId: alias, model: "model" }],
        },
        providers: [provider(personal, 100), aliasWithFingerprint],
        visitedBuckets: new Set([first[0]!.sourceBucket!]),
      }),
    );
  }),
);

it.effect("requires affirmative support for the source's effective policy", () =>
  Effect.gen(function* () {
    const source = provider(codex, 100);
    const onlyFullAccess = provider(claude, 0, { supportedRuntimeModes: ["full-access"] });
    const effectivePolicy = {
      runtimeMode: providerRuntimeMode("full-access", source.supportedRuntimeModes),
      interactionMode: "plan" as const,
      cwd: "/repo",
    };
    assert.equal(effectivePolicy.runtimeMode, "approval-required");
    assert.isEmpty(yield* select({ providers: [source, onlyFullAccess], effectivePolicy }));
    const supervised = provider(claude, 0);
    assert.isEmpty(yield* select({ providers: [source, supervised], effectivePolicy }));
    assert.deepEqual(
      (yield* select({
        providers: [source, { ...supervised, showInteractionModeToggle: true }],
        effectivePolicy,
      })).map(({ selection }) => selection),
      [fallback],
    );
    assert.isEmpty(
      yield* select({
        effectivePolicy: { ...effectivePolicy, runtimeMode: "full-access", maxRuntimeMode: "auto" },
        providers: [source, { ...onlyFullAccess, showInteractionModeToggle: true }],
      }),
    );
  }),
);

it.effect(
  "checks target enablement, workspace options, and local runtime restrictions in order",
  () =>
    Effect.gen(function* () {
      const candidate = {
        instanceId: personal,
        model: "workspace-model",
        options: [{ id: "think", value: true }],
      };
      const available = provider(personal, 20, {
        workspaceSnapshots: [
          {
            cwd: "/repo",
            checkedAt: start,
            models: [
              {
                slug: "workspace-model",
                name: "Workspace model",
                isCustom: true,
                capabilities: null,
              },
            ],
            skills: [],
            slashCommands: [],
            optionDescriptors: [{ id: "think", label: "Think", type: "boolean" }],
          },
        ],
      });
      const routingSettings: ServerSettings = {
        ...settings,
        quotaFailoverMode: "cross-provider",
        quotaFailoverChain: [candidate, fallback],
      };
      const input = {
        providers: [provider(codex, 100), available, provider(claude, 10)],
        settings: routingSettings,
      };
      assert.deepEqual(
        (yield* select(input)).map(({ selection }) => selection),
        [candidate, fallback],
      );
      assert.deepEqual(
        (yield* select({
          ...input,
          runtimeModeAvailable: (id) => Effect.succeed(id !== personal),
        })).map(({ selection }) => selection),
        [fallback],
      );
      assert.isEmpty(
        yield* select({ ...input, runtimeModeAvailable: (id) => Effect.succeed(id !== codex) }),
      );
      assert.deepEqual(
        (yield* select({
          ...input,
          settings: {
            ...routingSettings,
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [personal]: { enabled: false } } },
            },
          },
        })).map(({ selection }) => selection),
        [fallback],
      );
    }),
);

it.effect("uses the global failover chain in order", () =>
  Effect.gen(function* () {
    const first = { instanceId: personal, model: "model" };
    const second = { instanceId: claude, model: "model" };
    const globalSettings: ServerSettings = {
      ...settings,
      quotaFailoverMode: "cross-provider",
      quotaFailoverChain: [sourceSelection, first, second],
    };
    const providers = [provider(codex, 100), provider(personal, 10), provider(claude, 20)];
    assert.deepEqual(
      (yield* select({ providers, settings: globalSettings })).map(({ selection }) => selection),
      [first, second],
    );
    assert.deepEqual(
      (yield* select({
        providers: [provider(codex, 100), provider(personal, 100), provider(claude, 20)],
        settings: globalSettings,
      })).map(({ selection }) => selection),
      [second],
    );
  }),
);
