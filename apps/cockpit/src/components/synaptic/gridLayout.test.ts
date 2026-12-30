import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireServerSettings, WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { resetI18nForTest, setLanguage } from "../../i18n/index.ts";
import {
  makeClaudeProvider,
  makeProvider,
  T0,
  T0_MS,
} from "../../testUtils/cockpitDataFixtures.ts";
import { buildMeshEntries } from "./NeuralGridParts.tsx";
import {
  buildDestRows,
  buildFailoverChain,
  buildRoutingMatrix,
  classifyRosterFit,
  MAX_VISIBLE_ENDPOINTS,
  planSourceOrder,
} from "./gridLayout.ts";
import {
  type GridConsumer,
  type GridWorkload,
  instanceSourceKey,
  planRoster,
  providerShortCodes,
  sourceFromKey,
} from "./gridWorkload.ts";

const GRID_CSS = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "../../styles/synaptic-grid.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//gu, "");

interface CssBlock {
  readonly matches: (frameWidth: number) => boolean;
  readonly rules: ReadonlyArray<{ readonly selector: string; readonly body: string }>;
}

function parseRules(css: string) {
  return Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/gu), ([, selector, body]) => ({
    selector: selector!.trim(),
    body: body!,
  }));
}

/** The stylesheet's base rules plus each width container query, in source order. */
function cssBlocks(): ReadonlyArray<CssBlock> {
  const blocks: CssBlock[] = [];
  let base = GRID_CSS;
  for (const match of GRID_CSS.matchAll(/@container \((min|max)-width: ([\d.]+)px\) \{/gu)) {
    let depth = 1;
    let end = match.index + match[0].length;
    while (depth > 0) {
      const char = GRID_CSS[end++];
      depth += char === "{" ? 1 : char === "}" ? -1 : 0;
    }
    const whole = GRID_CSS.slice(match.index, end);
    const limit = Number(match[2]);
    blocks.push({
      matches: (width) => (match[1] === "min" ? width >= limit : width <= limit),
      rules: parseRules(whole.slice(match[0].length, -1)),
    });
    base = base.replace(whole, "");
  }
  const withoutAtRules = base.replace(/@[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, "");
  return [{ matches: () => true, rules: parseRules(withoutAtRules) }, ...blocks];
}

/** Last value a selector declares for a property at this frame width. */
function resolveAt(frameWidth: number, selector: string, property: string): string | null {
  let value: string | null = null;
  for (const block of cssBlocks()) {
    if (!block.matches(frameWidth)) continue;
    for (const rule of block.rules) {
      if (!rule.selector.split(",").some((part) => part.trim() === selector)) continue;
      const declared = new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+);`, "u").exec(rule.body);
      if (declared) value = declared[1]!.trim();
    }
  }
  return value;
}

const providers = [
  makeProvider(),
  makeClaudeProvider(),
  makeProvider({ instanceId: "gemini", driver: "gemini", displayName: "Gemini" }),
  makeProvider({ instanceId: "glm", driver: "glm", displayName: "GLM" }),
];
const sources = providers.map((provider) =>
  sourceFromKey(`instance:${provider.instanceId}`, providers),
);

function consumer(threadId: string, projectId: string): GridConsumer {
  return {
    threadId,
    thread: null,
    title: threadId,
    projectId,
    projectTitle: projectId,
    root: null,
    rootRunning: false,
    limited: false,
    seats: [],
    activeSeatCount: 0,
    pausedSeatCount: 0,
    unreportedSeatCount: 0,
    pending: 0,
    pendingSeatCount: 0,
    updatedAtMs: 0,
  };
}

describe("grid layout tiers", () => {
  it("scales the 3x2 provider capacity matrix across narrow, medium, and wide container widths", () => {
    expect(resolveAt(480, ".syn-grid-matrix", "grid-template-columns")).toBe("minmax(0, 1fr)");
    expect(resolveAt(620, ".syn-grid-matrix", "grid-template-columns")).toBe(
      "repeat(2, minmax(0, 1fr))",
    );
    expect(resolveAt(960, ".syn-grid-matrix", "grid-template-columns")).toBe(
      "repeat(3, minmax(0, 1fr))",
    );
  });

  it("splits the lower deck into routing and roster columns from 960px and docks the collapsible inspector from 1120px", () => {
    expect(resolveAt(800, ".syn-grid-lower-deck", "grid-template-columns")).toBe("minmax(0, 1fr)");
    expect(resolveAt(960, ".syn-grid-lower-deck", "grid-template-columns")).toBe(
      "minmax(0, 0.9fr) minmax(0, 1.15fr)",
    );
    expect(resolveAt(1200, ".syn-grid-layout", "grid-template-areas")).toBe('"main"');
    expect(
      resolveAt(1000, '.syn-grid-layout[data-inspector-open="true"]', "grid-template-areas"),
    ).toBe('"main" "side"');
    expect(
      resolveAt(1120, '.syn-grid-layout[data-inspector-open="true"]', "grid-template-areas"),
    ).toBe('"main side"');
  });

  it("protects quota bar tracks under forced-colors and prevents failover step wrap breaks", () => {
    const forcedColors = GRID_CSS.split("@media (forced-colors: active) {")[1] ?? "";
    expect(forcedColors).toContain(".syn-grid-bar-track");
    expect(forcedColors).toContain(".syn-grid-meter");
    expect(forcedColors).toContain("forced-color-adjust: none;");
    expect(forcedColors).toContain("border: 1px solid CanvasText;");
    expect(resolveAt(480, ".syn-grid-chain-step", "flex-wrap")).toBe("nowrap");
  });
});

describe("grid board data models", () => {
  it("orders planned sources by first use and skips empty slots", () => {
    const roster: WireTeamRoster = {
      id: "r",
      name: "R",
      keywords: ["r"],
      seats: [
        { id: "a", count: 2, target: { providerInstanceId: "glm" } },
        { id: "b", count: 0, target: { providerInstanceId: "gemini" } },
        { id: "c", target: { providerInstanceId: "codex" } },
        { id: "d", target: { providerInstanceId: "glm" } },
        { id: "e" },
      ],
    };
    expect(planSourceOrder(planRoster(roster, providers))).toEqual([
      "instance:glm",
      "instance:codex",
      "inherited",
    ]);
    expect(planSourceOrder(null)).toEqual([]);
  });

  it("folds threads by project beyond the visible endpoint budget", async () => {
    const few = Array.from({ length: MAX_VISIBLE_ENDPOINTS }, (_, index) =>
      consumer(`t-${index}`, `p-${index % 2}`),
    );
    expect(buildDestRows(few).aggregated).toBe(false);
    const many = [...few, consumer("t-x", "p-0")];
    const folded = buildDestRows(many);
    expect(folded.aggregated).toBe(true);
    expect(folded.rows.map((row) => [row.key, row.subtitle])).toEqual([
      ["p-0", "5 threads"],
      ["p-1", "4 threads"],
    ]);
    await setLanguage("sr-Cyrl");
    expect(buildDestRows(many).rows.map((row) => row.subtitle)).toEqual(["5 нити", "4 нити"]);
    resetI18nForTest();
  });

  it("builds orthogonal failover hops with active 429 spillover targets and catching badges", () => {
    const claudeExhausted = makeClaudeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 100 }],
      },
    });
    const codexOk = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 22 }],
      },
    });
    const glmLow = makeProvider({
      instanceId: "glm",
      driver: "glm",
      displayName: "GLM",
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 86 }],
      },
    });
    const all = [claudeExhausted, codexOk, glmLow];
    const settings = {
      quotaFailoverMode: "cross-provider",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      quotaFailoverChain: [
        { instanceId: "codex", model: "gpt-6.2-astra" },
        { instanceId: "glm", model: "glm-5" },
      ],
    } as unknown as WireServerSettings;
    const entries = buildMeshEntries(all, settings, {}, T0_MS);
    const srcList = entries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), all),
    );
    const hops = buildFailoverChain({
      entries,
      settings,
      now: T0_MS,
      connectionState: "connected",
      sourcesByKey: new Map(srcList.map((s) => [s.key, s])),
      shortCodes: providerShortCodes(srcList),
    });

    expect(hops.map((hop) => [hop.rank, hop.entry.provider.instanceId, hop.exhausted])).toEqual([
      [1, "claudeAgent", true],
      [2, "codex", false],
      [3, "glm", false],
    ]);
    expect(hops[0]!.spilloverTargetRank).toBe(2);
    expect(hops[0]!.spilloverTargetLabel).toBe("Codex");
    expect(hops[1]!.catchingFromRank).toBe(1);
    expect(hops[1]!.activeInChain).toBe(true);
    expect(hops[2]!.low).toBe(true);
  });

  it("preserves same-instance model fallbacks and requires available native headroom for auto 429 targets", () => {
    const claudeDualModel = makeClaudeProvider({
      models: [
        { slug: "claude-opus-4-6", name: "Opus 4.6", isCustom: false, capabilities: null },
        { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "opus-7d",
            kind: "weekly",
            label: "Weekly · Opus",
            usedPercent: 100,
            modelIds: ["claude-opus-4-6"],
            resetsAt: new Date(T0_MS + 3_600_000).toISOString(),
          },
          {
            id: "sonnet-7d",
            kind: "weekly",
            label: "Weekly · Sonnet",
            usedPercent: 25,
            modelIds: ["claude-sonnet-4-6"],
            resetsAt: new Date(T0_MS + 3_600_000).toISOString(),
          },
        ],
      },
    });
    const codexUnknown = makeProvider({ instanceId: "codex", displayName: "Codex" });
    const antigravityDisplayOnly = makeProvider({
      instanceId: "antigravity",
      driver: "antigravity",
      displayName: "Antigravity",
      dashboardUsageLimits: {
        checkedAt: T0,
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini 5h", usedPercent: 10 }],
      },
    });
    const glmProbeFailed = makeProvider({
      instanceId: "glm",
      driver: "glm",
      displayName: "GLM",
      usageLimits: {
        checkedAt: T0,
        lastProbeFailed: true,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 15 }],
      },
    });
    const geminiExpired = makeProvider({
      instanceId: "gemini",
      driver: "gemini",
      displayName: "Gemini",
      usageLimits: {
        checkedAt: T0,
        windows: [
          {
            id: "5h",
            kind: "session",
            label: "5h",
            usedPercent: 20,
            resetsAt: new Date(T0_MS - 60_000).toISOString(),
          },
        ],
      },
    });

    const all = [
      claudeDualModel,
      codexUnknown,
      antigravityDisplayOnly,
      glmProbeFailed,
      geminiExpired,
    ];
    const sameInstanceSettings = {
      quotaFailoverMode: "same-driver",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      quotaFailoverChain: [{ instanceId: "claudeAgent", model: "claude-sonnet-4-6" }],
    } as unknown as WireServerSettings;
    const sameInstanceEntries = buildMeshEntries(all, sameInstanceSettings, {}, T0_MS);
    const sameInstanceSources = sameInstanceEntries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), all),
    );
    const sameInstanceHops = buildFailoverChain({
      entries: sameInstanceEntries,
      settings: sameInstanceSettings,
      now: T0_MS,
      connectionState: "connected",
      sourcesByKey: new Map(sameInstanceSources.map((s) => [s.key, s])),
      shortCodes: providerShortCodes(sameInstanceSources),
    });

    expect(sameInstanceHops.map((hop) => [hop.rank, hop.model, hop.showModel])).toEqual([
      [1, "claude-opus-4-6", true],
      [2, "claude-sonnet-4-6", true],
    ]);
    expect(sameInstanceHops[0]!.exhausted).toBe(true);
    expect(sameInstanceHops[0]!.spilloverTargetRank).toBe(2);
    expect(sameInstanceHops[0]!.spilloverTargetLabel).toBe("Claude · Sonnet 4.6");
    expect(sameInstanceHops[1]!.catchingFromRank).toBe(1);
    expect(sameInstanceHops[1]!.canCatchAutoFailover).toBe(true);

    // Unknown, Caelestia display-only, refresh-failed, and expired native hops never catch auto 429s.
    const gatedSettings = {
      quotaFailoverMode: "cross-provider",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      quotaFailoverChain: [
        { instanceId: "codex", model: "gpt-6.2-astra" },
        { instanceId: "antigravity", model: "gemini-4-neon" },
        { instanceId: "glm", model: "glm-5" },
        { instanceId: "gemini", model: "gemini-4-neon" },
      ],
    } as unknown as WireServerSettings;
    const gatedEntries = buildMeshEntries(all, gatedSettings, {}, T0_MS);
    const gatedSources = gatedEntries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), all),
    );
    const gatedHops = buildFailoverChain({
      entries: gatedEntries,
      settings: gatedSettings,
      now: T0_MS,
      connectionState: "connected",
      sourcesByKey: new Map(gatedSources.map((s) => [s.key, s])),
      shortCodes: providerShortCodes(gatedSources),
    });

    expect(gatedHops[0]!.spilloverTargetRank).toBeNull();
    expect(gatedHops.slice(1).every((hop) => !hop.canCatchAutoFailover)).toBe(true);
    expect(gatedHops.slice(1).every((hop) => hop.catchingFromRank === null)).toBe(true);
    expect(gatedHops.slice(1).every((hop) => !hop.activeInChain)).toBe(true);
  });

  it("builds a Mission x Provider routing matrix with aggregated cells and limited markers", () => {
    const workload: GridWorkload = {
      consumers: [consumer("t-1", "p-1"), consumer("t-2", "p-2")],
      edges: [
        {
          sourceKey: "instance:codex",
          consumerId: "t-1",
          root: true,
          active: 2,
          paused: 0,
          limited: false,
        },
        {
          sourceKey: "instance:claudeAgent",
          consumerId: "t-1",
          root: false,
          active: 1,
          paused: 0,
          limited: true,
        },
      ],
      extraSourceKeys: [],
      loadBySource: new Map(),
      totals: {
        roots: 1,
        activeSeats: 3,
        pausedSeats: 0,
        unreportedSeats: 0,
        pending: 0,
        pendingSeats: 0,
        limited: 1,
        pendingElsewhere: 0,
      },
    };
    const { rows } = buildDestRows(workload.consumers);
    const matrix = buildRoutingMatrix(workload, sources, rows);
    expect(matrix.columns.map((col) => col.shortCode)).toEqual(["CDX", "CLA", "GEM", "GLM"]);
    expect(matrix.rows[0]!.cells.map((cell) => [cell.total, cell.limited])).toEqual([
      [3, false],
      [1, true],
      [0, false],
      [0, false],
    ]);
  });

  it("classifies roster fit into ready, tight, and blocked without reserving capacity", () => {
    const healthy = makeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 20 }],
      },
    });
    const exhausted = makeClaudeProvider({
      usageLimits: {
        checkedAt: T0,
        windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 100 }],
      },
    });
    const rosterReady: WireTeamRoster = {
      id: "ready",
      name: "Ready",
      keywords: ["ready"],
      seats: [{ id: "s1", target: { providerInstanceId: "codex" } }],
    };
    const rosterBlocked: WireTeamRoster = {
      id: "blocked",
      name: "Blocked",
      keywords: ["blocked"],
      seats: [{ id: "s1", target: { providerInstanceId: "claudeAgent" } }],
    };
    expect(
      classifyRosterFit(
        planRoster(rosterReady, [healthy, exhausted]),
        [healthy, exhausted],
        T0_MS,
        "connected",
      ),
    ).toEqual({ state: "ready", blockedCount: 0, cautionCount: 0 });
    expect(
      classifyRosterFit(
        planRoster(rosterBlocked, [healthy, exhausted]),
        [healthy, exhausted],
        T0_MS,
        "connected",
      ),
    ).toEqual({ state: "blocked", blockedCount: 1, cautionCount: 0 });
    expect(
      classifyRosterFit(
        planRoster(rosterReady, [healthy, exhausted]),
        [healthy, exhausted],
        T0_MS,
        "reconnecting",
      ),
    ).toEqual({ state: "tight", blockedCount: 0, cautionCount: 1 });

    // Counts distinct blocked slots rather than deduplicated warning strings:
    // two slots on the same exhausted provider -> 2 blocked slots.
    const twoSlotsSameExhausted: WireTeamRoster = {
      id: "two-blocked",
      name: "Two blocked",
      keywords: ["two"],
      seats: [
        { id: "s1", target: { providerInstanceId: "claudeAgent" } },
        { id: "s2", target: { providerInstanceId: "claudeAgent" } },
        { id: "s3", target: { providerInstanceId: "codex" } },
      ],
    };
    expect(
      classifyRosterFit(
        planRoster(twoSlotsSameExhausted, [healthy, exhausted]),
        [healthy, exhausted],
        T0_MS,
        "connected",
      ),
    ).toEqual({ state: "blocked", blockedCount: 2, cautionCount: 0 });

    // One slot with two distinct hard blockers (disabled + unknown model) still counts as 1 blocked slot.
    const disabledProvider = makeClaudeProvider({
      enabled: false,
      models: [{ slug: "claude-opus-4-6", name: "Opus", isCustom: false, capabilities: null }],
    });
    const oneSlotTwoBlockers: WireTeamRoster = {
      id: "one-slot",
      name: "One slot",
      keywords: ["one"],
      seats: [{ id: "s1", target: { providerInstanceId: "claudeAgent", model: "removed-model" } }],
    };
    expect(
      classifyRosterFit(
        planRoster(oneSlotTwoBlockers, [healthy, disabledProvider]),
        [healthy, disabledProvider],
        T0_MS,
        "connected",
      ),
    ).toEqual({ state: "blocked", blockedCount: 1, cautionCount: 0 });
  });
});
