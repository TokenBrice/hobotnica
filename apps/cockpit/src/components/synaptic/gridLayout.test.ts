import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireServerSettings, WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeProvider, makeProvider, T0, T0_MS } from "../../testUtils/cockpitFixtures.ts";
import { buildMeshEntries, isFailoverLinked } from "./NeuralGridParts.tsx";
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
import { assessProviderCapacity } from "./providerCapacity.ts";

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

  it("splits the lower deck into routing and roster columns from 960px and docks the inspector from 1360px", () => {
    expect(resolveAt(800, ".syn-grid-lower-deck", "grid-template-columns")).toBe("minmax(0, 1fr)");
    expect(resolveAt(960, ".syn-grid-lower-deck", "grid-template-columns")).toBe(
      "minmax(0, 1.05fr) minmax(0, 1fr)",
    );
    expect(resolveAt(1200, ".syn-grid-layout", "grid-template-areas")).toBe('"main" "side"');
    expect(resolveAt(1360, ".syn-grid-layout", "grid-template-areas")).toBe('"main side"');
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

  it("folds threads by project beyond the visible endpoint budget", () => {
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
    const entries = buildMeshEntries(all, settings, {});
    const srcList = entries.map((entry) =>
      sourceFromKey(instanceSourceKey(entry.provider.instanceId), all),
    );
    const assessments = new Map(
      entries.map((entry) => [
        instanceSourceKey(entry.provider.instanceId),
        assessProviderCapacity(entry, T0_MS, "connected"),
      ]),
    );
    const hops = buildFailoverChain({
      entries,
      mode: "cross-provider",
      isLinked: isFailoverLinked,
      assessmentsByKey: assessments,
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
  });
});
