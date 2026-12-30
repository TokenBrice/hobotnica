import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  isProviderWorkspaceSnapshotCurrent,
  PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS,
  ServerConfigProviderStatusDeltasPayload,
  ServerObservability,
  ServerProvider,
  serverProviderDeltas,
  ServerProviders,
} from "./server.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
};

describe("ServerProvider", () => {
  it("preserves installed-version presence through the provider wire codec", () => {
    const encode = Schema.encodeSync(ServerProvider);
    for (const installation of [{}, { installedVersion: null }, { installedVersion: "1.2.3" }]) {
      const decoded = decodeServerProvider({ ...baseProviderSnapshot, ...installation });
      const wire = JSON.parse(JSON.stringify(encode(decoded)));
      expect(wire).toMatchObject({ version: "1.0.0", ...installation });
      expect(Object.hasOwn(wire, "installedVersion")).toBe(
        Object.hasOwn(installation, "installedVersion"),
      );
      expect(decodeServerProvider(wire)).toEqual(decoded);
    }
  });
});

describe("provider status deltas", () => {
  it("send a provider's lists only when they change and rebuild the full list", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
    });
    const claude = decodeServerProvider({ ...baseProviderSnapshot, instanceId: "claudeAgent" });
    const previous = [codex];
    const next = [
      claude,
      { ...codex, checkedAt: "2026-04-10T00:05:00.000Z", skills: [], message: "Checked" },
    ];

    const deltas = serverProviderDeltas(previous, next);
    // Unchanged lists stay home; a provider the reader never saw travels whole.
    expect(deltas[0]).toEqual(claude);
    expect(deltas[1]).not.toHaveProperty("models");
    expect(deltas[1]).not.toHaveProperty("slashCommands");
    expect(deltas[1]).toMatchObject({ skills: [], message: "Checked" });

    const codec = Schema.toCodecJson(ServerConfigProviderStatusDeltasPayload);
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(codec)({ providers: deltas })));
    const received = Schema.decodeUnknownSync(codec)(wire).providers;
    // A decoding default would turn the absent slash commands into an empty list.
    expect(received[0]).toEqual(claude);
    expect(received[1]).not.toHaveProperty("models");
    expect(received[1]).not.toHaveProperty("slashCommands");
    expect(received[1]).toMatchObject({ skills: [], message: "Checked" });
  });
});

describe("provider status deltas after a provider the wire dropped", () => {
  const codec = Schema.toCodecJson(ServerConfigProviderStatusDeltasPayload);
  const send = (previous: ReadonlyArray<ServerProvider>, next: ReadonlyArray<ServerProvider>) =>
    Schema.decodeUnknownSync(codec)(
      JSON.parse(
        JSON.stringify(
          Schema.encodeSync(codec)({ providers: serverProviderDeltas(previous, next) }),
        ),
      ),
    ).providers;

  it("resend its lists on recovery, then go back to sending changes only", () => {
    const healthy = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
    });
    // A blank message fails the wire codec, so readers lose the provider.
    const broken = { ...healthy, message: " " };
    const recovered = { ...healthy, message: "Back" };
    const later = { ...recovered, message: "Still back" };

    expect(send([healthy], [broken])).toEqual([]);
    expect(send([broken], [recovered])).toEqual([recovered]);
    const [unchanged] = send([recovered], [later]);
    expect(unchanged).toMatchObject({ message: "Still back" });
    expect(unchanged).not.toHaveProperty("models");
    expect(unchanged).not.toHaveProperty("skills");
  });
});

describe("workspace snapshot age", () => {
  const checkedAt = "2026-04-10T00:00:00.000Z";
  const checkedAtMs = Date.parse(checkedAt);
  it.each([
    ["when checked", 0, true],
    ["just inside the TTL", PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS - 1, true],
    ["at the TTL", PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS, false],
    ["after the clock moved back", -1, false],
  ])("%s", (_label, age, current) => {
    expect(isProviderWorkspaceSnapshotCurrent({ checkedAt }, checkedAtMs + age)).toBe(current);
  });

  it("treats an unreadable check time as stale", () => {
    expect(isProviderWorkspaceSnapshotCurrent({ checkedAt: "soon" }, checkedAtMs)).toBe(false);
  });
});

describe("provider status delta workspace snapshots", () => {
  const snapshot = {
    cwd: "/repo",
    checkedAt: "2026-04-10T00:00:00.000Z",
    slashCommands: [{ name: "compact" }],
    skills: [],
  };
  const held = decodeServerProvider({ ...baseProviderSnapshot, workspaceSnapshots: [snapshot] });

  it("travel only when they change, and as an empty list once they are gone", () => {
    const { workspaceSnapshots: _removed, ...without } = held;
    const rescanned = [{ ...snapshot, checkedAt: "2026-04-10T00:05:00.000Z" }];
    const delta = (previous: ServerProvider, next: ServerProvider) =>
      serverProviderDeltas([previous], [next])[0];

    expect(delta(held, { ...held, message: "Checked" })).not.toHaveProperty("workspaceSnapshots");
    expect(delta(without, { ...without, message: "Checked" })).not.toHaveProperty(
      "workspaceSnapshots",
    );
    expect(delta(held, { ...held, workspaceSnapshots: rescanned })?.workspaceSnapshots).toEqual(
      rescanned,
    );
    // Clients read an absent field as unchanged, so a removal has to be explicit.
    expect(delta(held, without)?.workspaceSnapshots).toEqual([]);
  });

  it("are compared without serializing them, and still travel when only a flag changes", () => {
    const copy = decodeServerProvider({ ...baseProviderSnapshot, workspaceSnapshots: [snapshot] });
    // Same lists as `held`, so any serialization seen here is of the snapshots.
    const same = { ...held, workspaceSnapshots: copy.workspaceSnapshots! };
    const pending = {
      ...held,
      workspaceSnapshots: held.workspaceSnapshots!.map((entry) => ({
        ...entry,
        modelsPending: true,
      })),
    };
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const [unchanged] = serverProviderDeltas([held], [same]);
      const [flagged] = serverProviderDeltas([held], [pending]);
      expect(stringify).not.toHaveBeenCalled();
      expect(unchanged).not.toHaveProperty("workspaceSnapshots");
      expect(flagged?.workspaceSnapshots).toEqual(pending.workspaceSnapshots);
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("server config forward compatibility", () => {
  it("drops providers this build cannot decode instead of failing the whole array", () => {
    const decodedBase = decodeServerProvider(baseProviderSnapshot);

    const parsed = decodeServerProviders([
      baseProviderSnapshot,
      { ...baseProviderSnapshot, instanceId: "future", status: "some-future-status" },
    ]);

    expect(parsed).toEqual([decodedBase]);
  });

  it("drops usage windows this build cannot decode instead of failing the provider", () => {
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
          { id: "future", kind: "some-future-kind", label: "Future", usedPercent: 1 },
          { id: "bad", kind: "weekly", label: "Weekly", usedPercent: 120 },
        ],
      },
    });

    expect(parsed.usageLimits?.windows).toEqual([
      { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    ]);
  });
});

describe("ServerObservability", () => {
  const decodeServerObservability = Schema.decodeUnknownSync(ServerObservability);

  it("rejects an unknown endpoint source", () => {
    expect(() =>
      decodeServerObservability({
        logsDirectoryPath: "/tmp/t3/logs",
        localTracingEnabled: true,
        otlpTracesUrl: "https://collector.example.com/v1/traces",
        otlpTracesSource: "cli",
        otlpTracesEnabled: true,
        otlpMetricsEnabled: false,
      }),
    ).toThrow();
  });
});

describe("ExecutionEnvironmentDescriptor", () => {
  const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const descriptor = (platform: Record<string, unknown>) =>
    decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "linux", arch: "x64", ...platform },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
  });
});
