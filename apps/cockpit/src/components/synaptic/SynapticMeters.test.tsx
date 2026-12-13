// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit static source check.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";

import { useCockpitTestRoot } from "../../testUtils/cockpitFixtures.ts";
import {
  BlastRadiusRadar,
  DiffTapeBar,
  DualTrackQuotaDial,
  HudLedMeter,
  NeuralTapeSpark,
  resolveQuotaTone,
} from "./SynapticMeters.tsx";

describe("SynapticMeters", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const render = (node: ReactNode) => act(() => root.render(node));
  const cells = (kind: string) => container.querySelectorAll(`[data-cell="${kind}"]`).length;

  it("stays pure inline SVG so eager chrome can import it at zero entry CSS cost", () => {
    const source = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "SynapticMeters.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/\.css["']/u);
  });

  it("lights LED cells, dims the cached prefix, notches the threshold, and exposes meter ARIA", () => {
    render(
      <HudLedMeter
        percent={50}
        cachedPercent={25}
        thresholdPercent={80}
        tone="warn"
        ariaLabel="Context window"
      />,
    );
    const meter = container.querySelector('[role="meter"]')!;
    expect(meter.getAttribute("aria-label")).toBe("Context window");
    expect(meter.getAttribute("aria-valuenow")).toBe("50");
    expect(meter.getAttribute("aria-valuemin")).toBe("0");
    expect(meter.getAttribute("aria-valuemax")).toBe("100");
    expect(meter.getAttribute("shape-rendering")).toBe("crispEdges");
    expect(cells("cached")).toBe(6);
    expect(cells("lit")).toBe(6);
    expect(cells("unlit")).toBe(12);
    expect(container.querySelector('[data-cell="lit"]')?.getAttribute("fill")).toBe(
      "var(--status-needs-you)",
    );
    const notch = container.querySelector("[data-threshold]")!;
    expect(notch.getAttribute("data-threshold")).toBe("80");
    expect(notch.getAttribute("fill")).toBe("var(--status-needs-you)");
  });

  it("renders hollow cells as a labelled image without meter ARIA when usage is unknown", () => {
    render(<HudLedMeter percent={null} segments={10} ariaLabel="Quota" />);
    expect(container.querySelector('[role="meter"]')).toBeNull();
    const meter = container.querySelector('svg[role="img"]')!;
    expect(meter.getAttribute("aria-label")).toBe("Quota: No data");
    for (const attribute of ["aria-valuenow", "aria-valuemin", "aria-valuemax", "aria-valuetext"]) {
      expect(meter.hasAttribute(attribute)).toBe(false);
    }
    expect(cells("unlit")).toBe(10);
    expect(cells("lit") + cells("cached")).toBe(0);
    expect(container.querySelector("[data-threshold]")).toBeNull();
  });

  it("supports 8, 16, and 24 segment bars and clamps out-of-range values", () => {
    render(<HudLedMeter percent={0} segments={8} ariaLabel="Zero" />);
    expect(cells("lit")).toBe(0);
    render(<HudLedMeter percent={0.4} segments={8} ariaLabel="Tiny" />);
    expect(cells("lit")).toBe(1);
    render(<HudLedMeter percent={150} segments={16} ariaLabel="Clamped" />);
    expect(cells("lit")).toBe(16);
    render(<HudLedMeter percent={Number.NaN} segments={24} ariaLabel="NaN" />);
    expect(cells("lit")).toBe(0);
    render(<HudLedMeter percent={100} segments={8} tone="critical" ariaLabel="Full" />);
    expect(cells("lit")).toBe(8);
  });

  it("draws a dual-track quota dial with auto tones and a centered status", () => {
    expect(resolveQuotaTone(95)).toBe("critical");
    expect(resolveQuotaTone(80)).toBe("warn");
    expect(resolveQuotaTone(10)).toBe("default");
    expect(resolveQuotaTone(95, "success")).toBe("success");

    render(
      <DualTrackQuotaDial
        primaryWindow={{ percent: 50, label: "5h" }}
        secondaryWindow={{ percent: 80, label: "Week" }}
        status="Live"
        ariaLabel="Claude quota"
      />,
    );
    const dial = container.querySelector('svg[role="img"]')!;
    expect(dial.getAttribute("aria-label")).toBe("Claude quota, 5h 50%, Week 80%, Live");
    expect(container.querySelector('[data-track="primary"]')?.getAttribute("data-lit")).toBe("12");
    expect(container.querySelector('[data-track="secondary"]')?.getAttribute("data-lit")).toBe(
      "19",
    );
    expect(container.querySelectorAll('[data-track="primary"] path')).toHaveLength(24);
    expect(dial.textContent).toContain("50%");
    expect(dial.textContent).toContain("LIVE");

    render(<DualTrackQuotaDial primaryWindow={{ percent: null }} ariaLabel="Quota" />);
    expect(container.querySelector('[data-track="secondary"]')).toBeNull();
    expect(container.textContent).toContain("--");
  });

  it("steps the neural tape waveform and collapses it to an amber flatline when stalled", () => {
    const samples = [
      { kind: "read" as const, intensity: 0.4, atMs: 1 },
      { kind: "edit" as const, intensity: 0.9, atMs: 2 },
    ];
    render(<NeuralTapeSpark samples={samples} />);
    const line = container.querySelector("polyline")!;
    expect(line.getAttribute("points")?.split(" ")).toHaveLength(4);
    expect(line.getAttribute("stroke")).toBe("var(--accent-brand)");
    expect(container.querySelector("svg")?.getAttribute("width")).toBe("64");
    expect(container.querySelector("svg")?.getAttribute("height")).toBe("14");

    render(<NeuralTapeSpark samples={samples} stalled />);
    const stalled = container.querySelector("svg")!;
    expect(stalled.getAttribute("data-stalled")).toBe("true");
    const ys = new Set(
      container
        .querySelector("polyline")!
        .getAttribute("points")!
        .split(" ")
        .map((point) => point.split(",")[1]),
    );
    expect(ys).toEqual(new Set(["13.00"]));
    expect(container.querySelector("polyline")?.getAttribute("stroke")).toBe(
      "var(--status-needs-you)",
    );
  });

  it("summarizes diff tape ratios with commit and dirty counts", () => {
    render(
      <DiffTapeBar
        stat={{ additions: 412, deletions: 88, filesChanged: 3 }}
        commitCount={3}
        dirtyFileCount={2}
      />,
    );
    const tape = container.querySelector('[data-slot="diff-tape"]')!;
    expect(tape.getAttribute("role")).toBe("img");
    expect(tape.textContent).toBe("+412 -88· 3c · 2 dirty");
    expect(tape.getAttribute("aria-label")).toBe("+412 -88, 3c, 2 dirty");
    expect(cells("add")).toBe(8);
    expect(cells("del")).toBe(2);

    render(<DiffTapeBar stat={null} />);
    const empty = container.querySelector('[data-slot="diff-tape"]')!;
    expect(empty.getAttribute("role")).toBe("img");
    expect(empty.getAttribute("aria-label")).toBe("No workspace diff");
    expect(cells("add") + cells("del")).toBe(0);
  });

  it("lights blast radius rings from the worktree outward", () => {
    render(<BlastRadiusRadar scope="main" />);
    const radar = container.querySelector('[data-scope="main"]')!;
    expect(radar.getAttribute("aria-label")).toBe("Blast radius: main checkout");
    const lit = (ring: string) =>
      container.querySelector(`[data-ring="${ring}"]`)?.getAttribute("data-lit");
    expect([lit("worktree"), lit("main"), lit("full-access")]).toEqual(["true", "true", "false"]);

    render(<BlastRadiusRadar scope="full-access" />);
    expect(container.querySelector('[data-ring="full-access"]')?.getAttribute("stroke")).toBe(
      "var(--status-failed)",
    );
  });
});
