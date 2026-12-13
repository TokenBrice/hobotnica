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

type Layout = "plain" | "rail" | "editing";

/** Selectors that style the layout element, most specific first, so the first value set wins. */
const LAYOUT_SELECTORS: Record<Layout, ReadonlyArray<string>> = {
  plain: [".syn-grid-layout"],
  rail: [
    ".syn-grid-layout[data-grid-rail]:not([data-grid-editing])",
    ".syn-grid-layout[data-grid-rail]",
    ".syn-grid-layout",
  ],
  editing: [
    ".syn-grid-layout[data-grid-rail][data-grid-editing]",
    ".syn-grid-layout[data-grid-rail]",
    ".syn-grid-layout",
  ],
};

function layoutAt(frameWidth: number, layout: Layout, property: string): string | null {
  for (const selector of LAYOUT_SELECTORS[layout]) {
    const value = resolveAt(frameWidth, selector, property);
    if (value !== null) return value;
  }
  return null;
}

/** Areas the layout uses at a frame width; the rail selectors outrank the plain one. */
function areasAt(frameWidth: number, withRail: boolean | "editing"): string | null {
  const layout = withRail === "editing" ? "editing" : withRail ? "rail" : "plain";
  return layoutAt(frameWidth, layout, "grid-template-areas");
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
  it("puts the roster first when the window is tiled on half the desktop", () => {
    for (const width of [960, 1003]) {
      expect(areasAt(width, false)).toBe('"main" "side"');
      expect(areasAt(width, true)).toBe('"rail" "main" "side"');
      expect(rowHeightAt(width)).toBe("80px");
    }
  });
  it("spreads a desktop frame into rail, routes and inspector columns", () => {
    for (const width of [2006, 2006 - 360, 2480, 4012]) {
      expect(areasAt(width, true)).toBe('"rail main side"');
      expect(areasAt(width, false)).toBe('"main side"');
      expect(rowHeightAt(width)).toBe("92px");
      expect(layoutAt(width, "rail", "grid-template-rows")).toBe("none");
    }
    for (const layout of ["rail", "editing"] as const) {
      expect(layoutAt(2006, layout, "grid-template-columns")).toBe(
        "var(--grid-rail-w) minmax(0, 1fr) var(--grid-side-w)",
      );
    }
  });

  it("keeps the rail beside the routes on split frames, with the inspector under them", () => {
    expect(areasAt(1039, true)).toBe('"rail" "main" "side"');
    expect(areasAt(1040, true)).toBe('"rail main" "rail side"');
    expect(areasAt(1599, true)).toBe('"rail main" "rail side"');
    expect(areasAt(1040, false)).toBe('"main side"');
    expect([rowHeightAt(1039), rowHeightAt(1040)]).toEqual(["80px", "92px"]);
  });

  it("gives a tall rail's spare height to the inspector row, not a gap above a sparse plan", () => {
    // auto sizes the routes row to its content; the flexible row absorbs the rest of the rail.
    for (const width of [1040, 1003 * 1.5, 1599]) {
      expect(layoutAt(width, "rail", "grid-template-rows")).toBe("auto 1fr");
      expect(layoutAt(width, "editing", "grid-template-rows")).toBe("auto 1fr");
    }
  });

  it("holds the split while a roster is edited until the routes regain the read-only measure", () => {
    for (const width of [1600, 2006 - 360, 1799]) {
      expect(areasAt(width, "editing")).toBe('"rail main" "rail side"');
      expect(layoutAt(width, "editing", "grid-template-rows")).toBe("auto 1fr");
      expect(areasAt(width, true)).toBe('"rail main side"');
    }
    for (const width of [1800, 2006, 4012]) {
      expect(areasAt(width, "editing")).toBe('"rail main side"');
      expect(layoutAt(width, "editing", "grid-template-rows")).toBe("none");
    }
    // At its tri threshold the editing frame leaves the routes the width read-only gets at 1600px.
    const clampAt = (frame: number, selector: string, property: string) => {
      const value = resolveAt(frame, selector, property) ?? "";
      const [, min, cqi, max] = /^clamp\((\d+)px, (\d+)cqi, (\d+)px\)$/u.exec(value)!;
      return Math.min(Math.max(Number(min), (Number(cqi) * frame) / 100), Number(max));
    };
    const routesWidth = (frame: number, railSelector: string) =>
      frame -
      clampAt(frame, railSelector, "--grid-rail-w") -
      clampAt(frame, ".syn-grid-layout", "--grid-side-w");
    expect(routesWidth(1800, ".syn-grid-layout[data-grid-editing]")).toBeGreaterThanOrEqual(
      routesWidth(1600, ".syn-grid-layout"),
    );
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
