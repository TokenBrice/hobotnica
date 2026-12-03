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
    capabilityQuotaHeadroom(providerWithQuota, ["model", "another-model"], Date.parse(start)),
    {
      remainingPercent: 81,
      modelBlocks: [{ model: "model", blockedUntil: reset }],
    },
  );
});

it("reports an exhausted OpenCode Go window only for Go models", () => {
  const model = "opencode-go/big-pickle";
  const openCode = provider(ProviderInstanceId.make("opencode"), 0, {
    driver: ProviderDriverKind.make("opencode"),
    usageLimits: {
      checkedAt: start,
      windows: [
        { id: "go_weekly", kind: "weekly", label: "Go", usedPercent: 100, resetsAt: reset },
      ],
    },
  });
  assert.deepEqual(
    capabilityQuotaHeadroom(openCode, [model, "other/big-pickle"], Date.parse(start)),
    { modelBlocks: [{ model, blockedUntil: reset }] },
  );
});

it("reports a Cursor-wide block only when neither split allowance has headroom", () => {
  const blocked = (apiUsed: number) =>
    providerQuotaBlockedUntil(
      provider(ProviderInstanceId.make("cursor"), 100, {
        driver: ProviderDriverKind.make("cursor"),
        usageLimits: {
          checkedAt: start,
          windows: [
            ...(apiUsed === 100
              ? []
              : [
                  {
                    id: "totalPercentUsed",
                    kind: "monthly" as const,
                    label: "Total",
                    usedPercent: 100,
                    resetsAt: reset,
                  },
                ]),
            {
              id: "autoPercentUsed",
              kind: "monthly",
              label: "Cursor",
              usedPercent: 100,
              resetsAt: reset,
            },
            { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: apiUsed },
          ],
        },
      }),
      Date.parse(start),
    );
  assert.equal(blocked(100), reset);
  assert.isUndefined(blocked(20));
});

it("reports Cursor split allowances per model in capabilities", () => {
  const split = (autoUsed: number, apiUsed: number) =>
    provider(ProviderInstanceId.make("cursor"), 0, {
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: {
        checkedAt: start,
        windows: [
          {
            id: "autoPercentUsed",
            kind: "monthly",
            label: "Cursor",
            usedPercent: autoUsed,
            resetsAt: reset,
          },
          {
            id: "apiPercentUsed",
            kind: "monthly",
            label: "API",
            usedPercent: apiUsed,
            resetsAt: reset,
          },
        ],
      },
    });
  assert.deepEqual(
    capabilityQuotaHeadroom(split(20, 100), ["composer-1", "claude-sonnet-4-6"], Date.parse(start)),
    {
      remainingPercent: 80,
      modelBlocks: [{ model: "claude-sonnet-4-6", blockedUntil: reset }],
    },
  );
  assert.deepEqual(
    capabilityQuotaHeadroom(
      split(100, 100),
      ["composer-1", "claude-sonnet-4-6"],
      Date.parse(start),
    ),
    { remainingPercent: 0 },
  );
  assert.deepEqual(
    capabilityQuotaHeadroom(split(100, 20), ["composer-1", "claude-sonnet-4-6"], Date.parse(start)),
    { remainingPercent: 80 },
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
