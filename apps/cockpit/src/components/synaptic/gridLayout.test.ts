// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit policy test that reads the Grid stylesheet.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireTeamRoster } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import { makeClaudeProvider, makeProvider } from "../../testUtils/cockpitFixtures.ts";
import {
  buildDestRows,
  emptyPinnedRows,
  MAX_VISIBLE_ENDPOINTS,
  partitionSources,
  pinRows,
  planSourceOrder,
  routesCollapsed,
  socketsFor,
} from "./gridLayout.ts";
import { type GridConsumer, planRoster, sourceFromKey } from "./gridWorkload.ts";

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

/** Areas the layout uses at a frame width; the rail selector outranks the plain one. */
function areasAt(frameWidth: number, withRail: boolean): string | null {
  const plain = resolveAt(frameWidth, ".syn-grid-layout", "grid-template-areas");
  if (!withRail) return plain;
  return resolveAt(frameWidth, ".syn-grid-layout[data-grid-rail]", "grid-template-areas") ?? plain;
}

const rowHeightAt = (frameWidth: number) =>
  resolveAt(frameWidth, ".syn-grid-frame > *", "--grid-row-h") ??
  resolveAt(frameWidth, ".syn-grid-root", "--grid-row-h");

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
  // Frame widths for 390x760, 990x760 and 2006x1118 viewports. App chrome only narrows the frame,
  // so the phone and laptop sizes are upper bounds and the desktop keeps 360px of chrome headroom.
  it("stacks phone and laptop frames with the roster rail first", () => {
    for (const width of [390, 990]) {
      expect(areasAt(width, false)).toBe('"main" "side"');
      expect(areasAt(width, true)).toBe('"rail" "main" "side"');
    }
    expect([rowHeightAt(390), rowHeightAt(990)]).toEqual(["72px", "80px"]);
  });

  it("spreads a desktop frame into rail, routes and inspector columns", () => {
    for (const width of [2006, 2006 - 360, 2480]) {
      expect(areasAt(width, true)).toBe('"rail main side"');
      expect(areasAt(width, false)).toBe('"main side"');
      expect(rowHeightAt(width)).toBe("92px");
    }
    expect(resolveAt(2006, ".syn-grid-layout[data-grid-rail]", "grid-template-columns")).toBe(
      "var(--grid-rail-w) minmax(0, 1fr) var(--grid-side-w)",
    );
  });

  it("keeps the rail beside the routes on split frames, with the inspector under them", () => {
    expect(areasAt(1039, true)).toBe('"rail" "main" "side"');
    expect(areasAt(1040, true)).toBe('"rail main" "rail side"');
    expect(areasAt(1599, true)).toBe('"rail main" "rail side"');
    expect(areasAt(1040, false)).toBe('"main side"');
    expect([rowHeightAt(639), rowHeightAt(640)]).toEqual(["72px", "80px"]);
  });
});

describe("grid endpoint policy", () => {
  it("routes only engaged sources, in plan order, and racks the rest in reported order", () => {
    const { rows, standby } = partitionSources(
      sources,
      new Set(["instance:glm", "instance:codex"]),
      ["instance:glm", "instance:codex"],
    );
    expect(rows.map((source) => source.key)).toEqual(["instance:glm", "instance:codex"]);
    expect(standby.map((source) => source.key)).toEqual([
      "instance:claudeAgent",
      "instance:gemini",
    ]);
    expect(
      partitionSources(sources, new Set(["instance:gemini", "instance:codex"])).rows.map(
        (source) => source.key,
      ),
    ).toEqual(["instance:codex", "instance:gemini"]);
  });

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

  it("only grows live rows within a busy scope and starts over when it idles or changes", () => {
    const start = emptyPinnedRows("");
    const one = pinRows(start, "", new Set(["instance:codex"]));
    expect([...one.keys]).toEqual(["instance:codex"]);
    // The settled source stays routed while anything else in scope is busy.
    const two = pinRows(one, "", new Set(["instance:glm"]));
    expect([...two.keys]).toEqual(["instance:codex", "instance:glm"]);
    expect(pinRows(two, "", new Set(["instance:glm"]))).toBe(two);
    expect([...pinRows(two, "proj-2", new Set(["instance:glm"])).keys]).toEqual(["instance:glm"]);
    const idle = pinRows(two, "", new Set());
    expect(idle.keys.size).toBe(0);
    expect(pinRows(idle, "", new Set())).toBe(idle);
  });

  it("folds threads by project beyond the visible endpoint budget and ghosts dense routes", () => {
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
    expect(routesCollapsed(MAX_VISIBLE_ENDPOINTS, MAX_VISIBLE_ENDPOINTS)).toBe(false);
    expect(routesCollapsed(1, MAX_VISIBLE_ENDPOINTS + 1)).toBe(true);
  });

  it("lights each socket by the cables it carries and leaves unrouted sockets open", () => {
    const routes = [
      { from: 0, to: 0, hot: true, planned: false },
      { from: 0, to: 1, hot: false, planned: false, state: "paused" as const },
      { from: 1, to: 1, hot: false, planned: false, state: "limited" as const },
    ];
    expect(socketsFor(routes, "from", 3)).toEqual([
      { state: "live", hot: true },
      { state: "limited", hot: false },
      { state: "open", hot: false },
    ]);
    expect(socketsFor(routes, "to", 2)).toEqual([
      { state: "live", hot: true },
      { state: "limited", hot: false },
    ]);
    expect(
      socketsFor([{ from: 0, to: 0, hot: false, planned: false, state: "paused" }], "to", 1),
    ).toEqual([{ state: "paused", hot: false }]);
    expect(socketsFor([{ from: 0, to: 0, hot: false, planned: true }], "from", 1)).toEqual([
      { state: "planned", hot: false },
    ]);
  });
});
