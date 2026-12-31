import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildClaudeVillePortraitUrl,
  CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY,
  refreshClaudeVillePortraitStatus,
  resetClaudeVillePortraitCacheForTest,
} from "../state/claudevillePortraitCache.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { AgentPortrait, PORTRAIT_MOOD_DWELL_MS } from "./AgentPortrait.tsx";
import type { WireSubagentTelemetryEntry } from "@hobotnica/contracts/cockpitWireTypes";
import { groupFleetAgentsByWave, selectFleetAgentsForThread } from "../state/fleetReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CouncilCompare } from "./CouncilCompare.tsx";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { LiveChildInspector } from "./LiveChildInspector.tsx";
import {
  T0_MS,
  flushMicrotasks as fixtureFlushMicrotasks,
  makeActiveRun,
  makeCodexProjection,
  makeFleetTelemetry,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("AgentPortrait and claudevillePortraitCache", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  afterEach(() => {
    resetClaudeVillePortraitCacheForTest();
  });

  it("constructs clean portrait URLs omitting empty params and encoding assetVersion as v", () => {
    expect(buildClaudeVillePortraitUrl({})).toBe("/api/claudeville/portrait");
    expect(
      buildClaudeVillePortraitUrl({
        provider: "claudeAgent",
        model: "claude-opus-4-6",
        effort: "  high ",
        chiefOfStaffScope: "global",
        project: "HQ",
        threadId: "thread-1",
        nativeSessionId: null,
        subagentId: "   ",
        size: 64,
        assetVersion: "v42",
      }),
    ).toBe(
      "/api/claudeville/portrait?provider=claudeAgent&model=claude-opus-4-6&effort=high&chiefOfStaffScope=global&project=hq&threadId=thread-1&size=64&v=v42",
    );
    // Reject invalid scope values and host filesystem / traversal paths.
    expect(
      buildClaudeVillePortraitUrl({
        provider: "antigravity",
        chiefOfStaffScope: "admin" as unknown as "global",
        project: "/home/user/git/hq",
        size: 32,
      }),
    ).toBe("/api/claudeville/portrait?provider=antigravity&size=32");
    expect(
      buildClaudeVillePortraitUrl({
        provider: "antigravity",
        chiefOfStaffScope: "project",
        project: "../etc/passwd",
        size: 32,
      }),
    ).toBe("/api/claudeville/portrait?provider=antigravity&chiefOfStaffScope=project&size=32");
  });

  it("re-fetches immediately without mood dwell when chiefOfStaffScope or project changes", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ available: true, assetVersion: "v11" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      act(() => {
        root.render(
          <AgentPortrait
            provider="antigravity"
            model="gemini-4-neon"
            effort="xhigh"
            project="hq"
            threadId="thread-roger"
            mood="working"
            size={28}
          />,
        );
      });
      await flushMicrotasks();

      const firstPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(firstPreload.getAttribute("src")).toBe(
        "/api/claudeville/portrait?provider=antigravity&model=gemini-4-neon&effort=xhigh&project=hq&threadId=thread-roger&mood=working&size=32&v=v11",
      );
      act(() => {
        firstPreload.dispatchEvent(new Event("load"));
      });
      expect(
        container.querySelector("[data-agent-portrait]")?.getAttribute("data-agent-portrait"),
      ).toBe("ready");

      // Promoting to Global CoS immediately starts a new preload with zero 1500ms dwell delay.
      act(() => {
        root.render(
          <AgentPortrait
            provider="antigravity"
            model="gemini-4-neon"
            effort="xhigh"
            chiefOfStaffScope="global"
            project="hq"
            threadId="thread-roger"
            mood="working"
            size={28}
          />,
        );
      });
      const promotedPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(promotedPreload).not.toBeNull();
      expect(promotedPreload.getAttribute("src")).toContain("chiefOfStaffScope=global");
      expect(promotedPreload.getAttribute("src")).toContain("project=hq");
      act(() => {
        promotedPreload.dispatchEvent(new Event("load"));
      });
      expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toContain(
        "chiefOfStaffScope=global",
      );

      // Switching to a repo-specific Project CoS immediately triggers a fresh preload for the new slug.
      act(() => {
        root.render(
          <AgentPortrait
            provider="antigravity"
            model="gemini-4-neon"
            effort="xhigh"
            chiefOfStaffScope="project"
            project="claude-ville"
            threadId="thread-roger"
            mood="working"
            size={28}
          />,
        );
      });
      const projectPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(projectPreload).not.toBeNull();
      expect(projectPreload.getAttribute("src")).toContain("chiefOfStaffScope=project");
      expect(projectPreload.getAttribute("src")).toContain("project=claude-ville");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders ProviderIcon fallback when ClaudeVille status is offline or disabled without console noise", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Disabled preference never triggers fetch.
    useCockpitStore.getState().setShowClaudeVillePortraits(false);
    act(() => {
      root.render(<AgentPortrait provider="codex" size={24} />);
    });
    await flushMicrotasks();

    expect(fetchSpy).not.toHaveBeenCalled();
    const wrapper = container.querySelector<HTMLSpanElement>("[data-agent-portrait]");
    expect(wrapper?.getAttribute("data-agent-portrait")).toBe("fallback");
    expect(container.querySelector('svg[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // Enabling portraits fetches /api/claudeville/status once and stays in fallback on 404.
    act(() => {
      useCockpitStore.getState().setShowClaudeVillePortraits(true);
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/claudeville/status", {
      credentials: "same-origin",
    });
    expect(wrapper?.getAttribute("data-agent-portrait")).toBe("fallback");
    expect(container.querySelector('svg[data-provider-icon="codex"]')).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    // Network error also resolves silently to fallback.
    fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const refreshed = await refreshClaudeVillePortraitStatus();
    expect(refreshed).toEqual({
      available: false,
      assetVersion: null,
      checked: true,
      statusEpoch: 0,
    });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("preloads portrait without CLS, uses crisp auto/pixelated scaling, and recovers after failure on statusEpoch bump", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "rev-7" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    act(() => {
      root.render(
        <AgentPortrait
          provider="claudeAgent"
          model="claude-opus-4-6"
          effort="max"
          threadId="thread-9"
          size={36}
        />,
      );
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const wrapper = container.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    // Still fallback while hidden preload img has not finished loading.
    expect(wrapper.getAttribute("data-agent-portrait")).toBe("fallback");
    expect(container.querySelector('svg[data-provider-icon="claude"]')).not.toBeNull();

    const preloadImg = container.querySelector<HTMLImageElement>("img.hidden");
    expect(preloadImg).not.toBeNull();
    expect(preloadImg?.getAttribute("src")).toBe(
      "/api/claudeville/portrait?provider=claudeAgent&model=claude-opus-4-6&effort=max&threadId=thread-9&size=64&v=rev-7",
    );

    // Trigger preload onLoad -> swaps cleanly to visible img with smooth auto downscale (innerSize 34 vs source 64).
    act(() => {
      preloadImg!.dispatchEvent(new Event("load"));
    });

    expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
    expect(container.querySelector('svg[data-provider-icon="claude"]')).toBeNull();
    expect(container.querySelector("img.hidden")).toBeNull();
    const visibleImg = container.querySelector<HTMLImageElement>("img");
    expect(visibleImg).not.toBeNull();
    expect(visibleImg?.style.imageRendering).toBe("auto");

    // Trigger visible img onError -> cleanly reverts to ProviderIcon fallback.
    act(() => {
      visibleImg!.dispatchEvent(new Event("error"));
    });
    expect(wrapper.getAttribute("data-agent-portrait")).toBe("fallback");
    expect(container.querySelector('svg[data-provider-icon="claude"]')).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // Forced status refresh hits ?force=1, increments statusEpoch, and automatically retries failed portrait.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ available: true, assetVersion: "rev-7" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await act(async () => {
      const next = await refreshClaudeVillePortraitStatus({ force: true });
      expect(next.statusEpoch).toBeGreaterThan(1);
    });
    expect(fetchSpy).toHaveBeenLastCalledWith("/api/claudeville/status?force=1", {
      credentials: "same-origin",
    });
    const retryPreload = container.querySelector<HTMLImageElement>("img.hidden");
    expect(retryPreload).not.toBeNull();
    act(() => {
      retryPreload!.dispatchEvent(new Event("load"));
    });
    expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
  });

  it("uses pixelated rendering strictly for exact integer factors/multiples and preserves full opacity on high-priority status pips", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    act(() => {
      root.render(
        <div>
          <div data-case="exact-32-unframed">
            <AgentPortrait provider="codex" size={32} framed={false} />
          </div>
          <div data-case="exact-18-framed">
            <AgentPortrait
              provider="codex"
              size={18}
              framed={true}
              statusDotColorVar="--status-needs-you"
              statusActive={false}
            />
          </div>
          <div data-case="nonint-28-framed">
            <AgentPortrait
              provider="codex"
              size={28}
              framed={true}
              statusDotColorVar="--status-failed"
              statusActive={false}
            />
          </div>
          <div data-case="done-dimmed">
            <AgentPortrait
              provider="codex"
              size={24}
              framed={true}
              statusDotColorVar="--status-success"
              statusActive={false}
            />
          </div>
        </div>,
      );
    });
    await flushMicrotasks();

    act(() => {
      for (const img of container.querySelectorAll<HTMLImageElement>("img.hidden")) {
        img.dispatchEvent(new Event("load"));
      }
    });

    expect(
      container.querySelector<HTMLImageElement>('[data-case="exact-32-unframed"] img')?.style
        .imageRendering,
    ).toBe("pixelated");
    expect(
      container.querySelector<HTMLImageElement>('[data-case="exact-18-framed"] img')?.style
        .imageRendering,
    ).toBe("pixelated");
    expect(
      container.querySelector<HTMLImageElement>('[data-case="nonint-28-framed"] img')?.style
        .imageRendering,
    ).toBe("auto");

    // High-priority attention/error pips stay at full opacity even when statusActive is false; done dims to 0.7.
    expect(
      container.querySelector<HTMLElement>(
        '[data-case="exact-18-framed"] [data-agent-portrait-status]',
      )?.style.opacity,
    ).toBe("1");
    expect(
      container.querySelector<HTMLElement>(
        '[data-case="nonint-28-framed"] [data-agent-portrait-status]',
      )?.style.opacity,
    ).toBe("1");
    expect(
      container.querySelector<HTMLElement>('[data-case="done-dimmed"] [data-agent-portrait-status]')
        ?.style.opacity,
    ).toBe("0.7");
  });

  it("persists last-known portrait availability for zero-CLS reload, debounces error probes, and re-probes on visibilitychange", async () => {
    vi.useFakeTimers();
    try {
      let resolvePendingStatus!: (response: Response) => void;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolvePendingStatus = resolve;
          }),
      );

      // Simulate reload when previous session detected portraits available.
      localStorage.setItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY, "1");
      resetClaudeVillePortraitCacheForTest({ keepPersisted: true });

      act(() => {
        root.render(<AgentPortrait provider="codex" size={28} />);
      });

      // Before /api/claudeville/status resolves, portrait stays in clean fallback without premature unversioned <img> fetch.
      expect(container.querySelector("img")).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolvePendingStatus(
          new Response(JSON.stringify({ available: true, assetVersion: "v3" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });

      expect(localStorage.getItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY)).toBe("1");
      const preload = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(preload).not.toBeNull();

      // Portrait load error schedules a single debounced ?force=1 probe that flips availability to false.
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ available: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      act(() => {
        preload.dispatchEvent(new Event("error"));
      });
      await act(async () => {
        vi.advanceTimersByTime(600);
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy).toHaveBeenLastCalledWith("/api/claudeville/status?force=1", {
        credentials: "same-origin",
      });
      expect(localStorage.getItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY)).toBe("0");
      expect(container.querySelector("img")).toBeNull();

      // Returning to visible while unavailable immediately re-probes with ?force=1 and recovers.
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ available: true, assetVersion: "v4" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });

      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(localStorage.getItem(CLAUDEVILLE_PORTRAIT_AVAILABLE_STORAGE_KEY)).toBe("1");
      expect(
        container.querySelector<HTMLImageElement>("img.hidden")?.getAttribute("src"),
      ).toContain("v=v4");
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports dimmed state, unframed mode, and corner status dot rendering", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), { status: 200 }),
    );

    act(() => {
      root.render(
        <AgentPortrait
          provider="antigravity"
          size={28}
          fallbackIconSize={18}
          dimmed
          framed={false}
          statusDotColorVar="--status-working"
          statusActive
          statusRingClass="ring-[var(--surface-canvas)]"
          className="extra-portrait"
        />,
      );
    });
    await flushMicrotasks();

    const wrapper = container.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    expect(wrapper.className).toContain("opacity-65");
    expect(wrapper.className).toContain("extra-portrait");
    expect(wrapper.className).not.toContain("border-[var(--hairline-subtle)]");
    expect(wrapper.style.width).toBe("28px");
    expect(wrapper.style.height).toBe("28px");

    const svg = container.querySelector('svg[data-provider-icon="gemini"]');
    expect(svg?.getAttribute("width")).toBe("18");

    const statusDot = container.querySelector<HTMLSpanElement>("[data-agent-portrait-status]");
    expect(statusDot).not.toBeNull();
    expect(statusDot?.getAttribute("data-status-active")).toBe("true");
    expect(statusDot?.className).toContain("ring-[var(--surface-canvas)]");
    expect(statusDot?.style.backgroundColor).toBe("var(--status-working)");
  });

  it("frames portraits as tactical reticles tinted by provider with hazard, fault, active, and idle LEDs", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), { status: 200 }),
    );
    const renderPortrait = (statusDotColorVar: string, statusActive: boolean, framed = true) =>
      act(() => {
        root.render(
          <AgentPortrait
            provider="codex"
            size={24}
            framed={framed}
            statusDotColorVar={statusDotColorVar}
            statusActive={statusActive}
          />,
        );
      });
    const wrapper = () => container.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
    const led = () => container.querySelector<HTMLSpanElement>("[data-agent-portrait-status]")!;

    renderPortrait("--status-working", true);
    await flushMicrotasks();
    expect(wrapper().className).toContain("hud-portrait");
    expect(wrapper().getAttribute("data-framed")).toBe("true");
    expect(wrapper().style.getPropertyValue("--hud-portrait-c")).toBe("var(--provider-codex)");
    expect(led().getAttribute("data-led")).toBe("active");
    expect(led().className).toContain("hud-portrait-led");
    expect(led().className).toContain("ring-[var(--surface-panel)]");
    expect(led().style.color).toBe("var(--status-working)");

    renderPortrait("--status-needs-you", true);
    expect(led().getAttribute("data-led")).toBe("hazard");
    expect(led().style.opacity).toBe("1");
    renderPortrait("--status-input", false);
    expect(led().getAttribute("data-led")).toBe("hazard");
    expect(led().style.opacity).toBe("1");
    renderPortrait("--status-failed", true);
    expect(led().getAttribute("data-led")).toBe("fault");
    renderPortrait("--status-success", false, false);
    expect(led().getAttribute("data-led")).toBe("idle");
    expect(led().style.opacity).toBe("0.7");
    expect(wrapper().hasAttribute("data-framed")).toBe(false);
  });

  it("contains zero data:image, @keyframes, or Effect runtime imports in portrait source", () => {
    const componentSrc = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "AgentPortrait.tsx"),
      "utf8",
    );
    const auraSrc = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "ProviderSpeciesAura.tsx"),
      "utf8",
    );
    const cacheSrc = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../state/claudevillePortraitCache.ts"),
      "utf8",
    );
    for (const src of [componentSrc, auraSrc, cacheSrc]) {
      expect(src).not.toMatch(/data:image\//i);
      expect(src).not.toMatch(/@keyframes\b/i);
      expect(src).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    }
  });

  it("layers distinct deterministic ProviderSpeciesAura SVGs behind fallback icons and hides them once ClaudeVille portraits load", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));
    useCockpitStore.getState().setShowClaudeVillePortraits(false);

    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["claudeAgent", "claude", "woven-loom"],
      ["antigravity", "gemini", "twin-prism"],
      ["codex", "codex", "monolith-grid"],
      ["deepseek", "deepseek", "sonar-arcs"],
      ["glm", "glm", "orthogonal-lattice"],
      ["grok", "grok", "harmonic-waveform"],
      ["mystery-driver", "custom", "reticle-crosshair"],
    ];

    act(() => {
      root.render(
        <div>
          {cases.map(([provider, key]) => (
            <div key={key} data-species-case={key}>
              <AgentPortrait
                provider={provider}
                effort={key === "claude" ? "max" : "medium"}
                size={28}
              />
            </div>
          ))}
        </div>,
      );
    });
    await flushMicrotasks();

    for (const [, key, motif] of cases) {
      const scope = container.querySelector(`[data-species-case="${key}"]`)!;
      const aura = scope.querySelector<SVGSVGElement>(`svg[data-species-aura="${key}"]`);
      expect(aura).not.toBeNull();
      expect(aura?.getAttribute("data-species-motif")).toBe(motif);
      expect(aura?.getAttribute("data-aura-tier")).toBe(key === "claude" ? "high" : "standard");
      expect(scope.querySelector(`svg[data-provider-icon="${key}"]`)).not.toBeNull();
    }

    // When ClaudeVille comes online and a portrait loads, the ready state hides both aura and fallback icon.
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v12" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    resetClaudeVillePortraitCacheForTest();
    act(() => {
      useCockpitStore.getState().setShowClaudeVillePortraits(true);
      root.render(<AgentPortrait provider="claudeAgent" size={32} />);
    });
    await flushMicrotasks();

    expect(container.querySelector('svg[data-species-aura="claude"]')).not.toBeNull();
    const preloadImg = container.querySelector<HTMLImageElement>("img.hidden")!;
    act(() => {
      preloadImg.dispatchEvent(new Event("load"));
    });
    expect(
      container.querySelector("[data-agent-portrait]")?.getAttribute("data-agent-portrait"),
    ).toBe("ready");
    expect(container.querySelector("svg[data-species-aura]")).toBeNull();
    expect(container.querySelector("svg[data-provider-icon]")).toBeNull();
  });

  it("forwards allowlisted mood params, applies 1500 ms dwell on mood changes, and holds the last loaded portrait visible with zero fallback flash", async () => {
    expect(
      buildClaudeVillePortraitUrl({
        provider: "codex",
        mood: "reviewing",
        size: 32,
      }),
    ).toBe("/api/claudeville/portrait?provider=codex&mood=reviewing&size=32");
    expect(
      buildClaudeVillePortraitUrl({
        provider: "codex",
        mood: "not-a-mood" as unknown as "working",
        size: 32,
      }),
    ).toBe("/api/claudeville/portrait?provider=codex&size=32");

    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ available: true, assetVersion: "v10" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      // Very first load requests initial mood immediately (no 1500 ms delay).
      act(() => {
        root.render(<AgentPortrait provider="codex" threadId="t-1" mood="working" size={28} />);
      });
      await flushMicrotasks();

      const wrapper = container.querySelector<HTMLSpanElement>("[data-agent-portrait]")!;
      const initialPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(initialPreload.getAttribute("src")).toContain("mood=working");

      act(() => {
        initialPreload.dispatchEvent(new Event("load"));
      });
      expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
      expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toContain(
        "mood=working",
      );

      // Transient mood flip within 1500 ms must not trigger a preload request.
      act(() => {
        root.render(<AgentPortrait provider="codex" threadId="t-1" mood="blocked" size={28} />);
      });
      act(() => {
        vi.advanceTimersByTime(PORTRAIT_MOOD_DWELL_MS - 100);
      });
      expect(container.querySelector("img.hidden")).toBeNull();
      expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");

      // Bouncing back to "working" cancels the pending mood swap completely.
      act(() => {
        root.render(<AgentPortrait provider="codex" threadId="t-1" mood="working" size={28} />);
      });
      act(() => {
        vi.advanceTimersByTime(PORTRAIT_MOOD_DWELL_MS + 500);
      });
      expect(container.querySelector("img.hidden")).toBeNull();

      // Sustained mood change starts preload after 1500 ms while keeping the last loaded img visible (ZERO fallback icon).
      act(() => {
        root.render(<AgentPortrait provider="codex" threadId="t-1" mood="blocked" size={28} />);
      });
      act(() => {
        vi.advanceTimersByTime(PORTRAIT_MOOD_DWELL_MS);
      });

      const visibleDuringSwap = container.querySelector<HTMLImageElement>("img:not(.hidden)")!;
      const preloadBlocked = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
      expect(container.querySelector("[data-provider-icon]")).toBeNull();
      expect(visibleDuringSwap.getAttribute("src")).toContain("mood=working");
      expect(preloadBlocked.getAttribute("src")).toContain("mood=blocked");

      // Once preload completes, visible img swaps cleanly to mood=blocked.
      act(() => {
        preloadBlocked.dispatchEvent(new Event("load"));
      });
      expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
      expect(container.querySelector("img.hidden")).toBeNull();
      expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toContain(
        "mood=blocked",
      );

      // If a subsequent mood preload fails, keep the last loaded portrait visible instead of flashing fallback.
      act(() => {
        root.render(<AgentPortrait provider="codex" threadId="t-1" mood="done" size={28} />);
      });
      act(() => {
        vi.advanceTimersByTime(PORTRAIT_MOOD_DWELL_MS);
      });
      const preloadDone = container.querySelector<HTMLImageElement>("img.hidden")!;
      expect(preloadDone.getAttribute("src")).toContain("mood=done");
      act(() => {
        preloadDone.dispatchEvent(new Event("error"));
      });
      expect(wrapper.getAttribute("data-agent-portrait")).toBe("ready");
      expect(container.querySelector("[data-provider-icon]")).toBeNull();
      expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toContain(
        "mood=blocked",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-fetches immediately with an opaque revision param when identityRevision attaches or changes without leaking provider-thread IDs", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v12" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const renderPortrait = (identityRevision: string | null) =>
      act(() => {
        root.render(
          <AgentPortrait
            provider="antigravity"
            model="gemini-4-neon"
            chiefOfStaffScope="global"
            project="hq"
            threadId="t-roger"
            identityRevision={identityRevision}
            mood="working"
            size={28}
          />,
        );
      });

    // 1. Initial unbound thread (null activeProviderThreadId) loads without r= or nativeSessionId=.
    renderPortrait(null);
    await flushMicrotasks();
    const initialPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
    const initialUrl = new URL(initialPreload.getAttribute("src")!, "http://127.0.0.1");
    expect(initialUrl.searchParams.get("r")).toBeNull();
    expect(initialUrl.searchParams.get("nativeSessionId")).toBeNull();
    act(() => {
      initialPreload.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toBe(
      initialPreload.getAttribute("src"),
    );

    // 2. Attaching a provider thread with unchanged model, mood, scope, and project immediately triggers
    // a fresh preload with an opaque r= hash (keeping the previous bust visible until decoded).
    renderPortrait("provider-thread:provider:antigravity:first-binding");
    const visibleDuringAttach = container.querySelector<HTMLImageElement>("img:not(.hidden)")!;
    expect(visibleDuringAttach.getAttribute("src")).toBe(initialPreload.getAttribute("src"));
    const attachPreload = container.querySelector<HTMLImageElement>("img.hidden")!;
    const attachSrc = attachPreload.getAttribute("src")!;
    const attachUrl = new URL(attachSrc, "http://127.0.0.1");
    const firstRev = attachUrl.searchParams.get("r");
    expect(firstRev).toMatch(/^[0-9a-f]{8}$/u);
    expect(attachSrc).not.toContain("provider-thread");
    expect(attachSrc).not.toContain("first-binding");
    expect(attachUrl.searchParams.get("nativeSessionId")).toBeNull();
    act(() => {
      attachPreload.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toBe(attachSrc);

    // 3. Replacing the provider thread (same model/mood/scope/project) produces a distinct opaque r=.
    renderPortrait("provider-thread:provider:antigravity:second-binding");
    const replacePreload = container.querySelector<HTMLImageElement>("img.hidden")!;
    const replaceUrl = new URL(replacePreload.getAttribute("src")!, "http://127.0.0.1");
    const secondRev = replaceUrl.searchParams.get("r");
    expect(secondRev).toMatch(/^[0-9a-f]{8}$/u);
    expect(secondRev).not.toBe(firstRev);
    act(() => {
      replacePreload.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector("img:not(.hidden)")?.getAttribute("src")).toBe(
      replacePreload.getAttribute("src"),
    );
  });
});

describe("AgentPortrait across fleet surfaces", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
    currentRoot: () => root,
  });

  it("renders AgentPortrait cleanly across FleetRail, DelegationWaveCard, LiveChildInspector, and CouncilCompare in offline fallback and online ready states", async () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-p1": makeFleetTelemetry({
        key: "child-p1",
        subagentId: "sub-p1",
        owningThreadId: "thread-portraits",
        childThreadId: "child-p1",
        waveId: "run-1:wave-0",
        title: "Portrait Codex",
        providerDriver: "codex",
        providerInstanceId: "codex",
        model: "gpt-6.2-astra",
        effort: "high",
        phase: "thinking",
        startedAtMs: T0_MS,
        updatedAtMs: T0_MS + 1_000,
      }),
      "child-p2": makeFleetTelemetry({
        key: "child-p2",
        subagentId: "sub-p2",
        owningThreadId: "thread-portraits",
        childThreadId: "child-p2",
        waveId: "run-1:wave-0",
        title: "Portrait Claude",
        providerDriver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        model: "claude-opus-4-6",
        effort: "max",
        phase: "completed",
        startedAtMs: T0_MS + 1_000,
        updatedAtMs: T0_MS + 2_000,
        completedAtMs: T0_MS + 2_000,
      }),
    };

    const childProjection = makeCodexProjection("child-p1", {
      runs: [makeActiveRun("child-p1", "run-p1")],
    });

    const agents = selectFleetAgentsForThread({
      threadId: "thread-portraits",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;

    useCockpitStore.setState({
      activeThreadId: "thread-portraits",
      compareOpen: true,
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-portraits",
        projection: makeCodexProjection("thread-portraits"),
      },
      inspectedChild: {
        target: {
          key: "child-p1",
          owningThreadId: "thread-portraits",
          subagentId: "sub-p1",
          childThreadId: "child-p1",
          origin: "app_owned",
        },
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "child-p1",
          synchronized: true,
          projection: childProjection,
        },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });

    const renderAllFourSurfaces = () => {
      act(() => {
        root.render(
          <div>
            <div data-surface="fleet">
              <FleetRail threadId="thread-portraits" />
            </div>
            <div data-surface="wave">
              <DelegationWaveCard threadId="thread-portraits" wave={wave} fleetVisible={false} />
            </div>
            <div data-surface="inspector">
              <LiveChildInspector />
            </div>
            <div data-surface="compare">
              <CouncilCompare threadId="thread-portraits" defaultViewMode="columns" />
            </div>
          </div>,
        );
      });
    };

    // 1. Offline status -> every surface falls back cleanly to ProviderIcon with zero <img>.
    useCockpitStore.getState().setShowClaudeVillePortraits(true);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));

    renderAllFourSurfaces();
    await fixtureFlushMicrotasks();

    for (const surface of ["fleet", "wave", "inspector", "compare"]) {
      const scope = container.querySelector(`[data-surface="${surface}"]`)!;
      const portraits = Array.from(scope.querySelectorAll("[data-agent-portrait]"));
      // The inspector shows only the inspected child's portrait; siblings use the compact prev/next switcher.
      expect(portraits.length).toBeGreaterThanOrEqual(surface === "inspector" ? 1 : 2);
      expect(portraits.every((el) => el.getAttribute("data-agent-portrait") === "fallback")).toBe(
        true,
      );
      expect(scope.querySelector("svg[data-provider-icon]")).not.toBeNull();
      expect(scope.querySelector("img")).toBeNull();
    }

    // Verify Track A scrollbar hardening classes on LiveChildInspector & FleetRail.
    const inspectorScope = container.querySelector('[data-surface="inspector"]')!;
    const steerTextarea = inspectorScope.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direct steer or follow-up message"]',
    )!;
    expect(steerTextarea.className).toContain("min-w-0");
    expect(steerTextarea.className).toContain("overflow-x-hidden");
    expect(steerTextarea.className).toContain("overflow-y-auto");
    expect(steerTextarea.className).toContain("break-words");
    expect(inspectorScope.querySelector("[data-inspector-scroller]")?.className).toContain(
      "overflow-x-hidden",
    );
    // Sibling switcher is a compact prev/next control inside the topbar (no scrolling chip strip).
    const siblingSwitcher = inspectorScope.querySelector(
      '[data-inspector-sibling-switcher="true"]',
    );
    expect(siblingSwitcher?.closest("header")).not.toBeNull();
    expect(siblingSwitcher?.querySelector(".overflow-x-auto")).toBeNull();

    // 2. Online status -> preloads portrait URLs and transitions cleanly to data-agent-portrait="ready".
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    resetClaudeVillePortraitCacheForTest();
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ available: true, assetVersion: "v9" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    renderAllFourSurfaces();
    await fixtureFlushMicrotasks();

    const preloadImages = Array.from(container.querySelectorAll("[data-agent-portrait]")).map(
      (portrait) => {
        const images = portrait.querySelectorAll<HTMLImageElement>("img.hidden");
        expect(images).toHaveLength(1);
        return images[0]!;
      },
    );
    expect(
      preloadImages.every((img) =>
        (img.getAttribute("src") ?? "").includes("/api/claudeville/portrait?"),
      ),
    ).toBe(true);
    expect(preloadImages.every((img) => (img.getAttribute("src") ?? "").includes("v=v9"))).toBe(
      true,
    );

    act(() => {
      for (const img of preloadImages) {
        img.dispatchEvent(new Event("load"));
      }
    });

    for (const surface of ["fleet", "wave", "inspector", "compare"]) {
      const scope = container.querySelector(`[data-surface="${surface}"]`)!;
      const portraits = Array.from(scope.querySelectorAll("[data-agent-portrait]"));
      expect(portraits.length).toBeGreaterThanOrEqual(surface === "inspector" ? 1 : 2);
      expect(portraits.every((el) => el.getAttribute("data-agent-portrait") === "ready")).toBe(
        true,
      );
      const visibleImgs = Array.from(scope.querySelectorAll<HTMLImageElement>("img"));
      expect(visibleImgs.length).toBe(portraits.length);
      expect(
        visibleImgs.every(
          (img) => img.style.imageRendering === "auto" || img.style.imageRendering === "pixelated",
        ),
      ).toBe(true);
    }
  });

  it("shows the GLM icon for a GLM ACP Registry agent and a generic icon for other registry agents", () => {
    const telemetryByKey: Record<string, WireSubagentTelemetryEntry> = {
      "child-glm": makeFleetTelemetry({
        key: "child-glm",
        subagentId: "sub-glm",
        owningThreadId: "thread-acp",
        childThreadId: "child-glm",
        title: "GLM Reviewer",
        providerDriver: "acpRegistry",
        providerInstanceId: "glm-acp",
        model: "glm-5.4",
      }),
      "child-claude-acp": makeFleetTelemetry({
        key: "child-claude-acp",
        subagentId: "sub-claude-acp",
        owningThreadId: "thread-acp",
        childThreadId: "child-claude-acp",
        title: "Claude ACP Reviewer",
        providerDriver: "acpRegistry",
        providerInstanceId: "claude-agent-acp",
        model: "default",
      }),
    };
    const agents = selectFleetAgentsForThread({
      threadId: "thread-acp",
      telemetryByKey,
      summaries: [],
      projection: null,
    });
    const wave = groupFleetAgentsByWave(agents, "all")[0]!;
    useCockpitStore.setState({
      activeThreadId: "thread-acp",
      compareOpen: true,
      subagentTelemetryByKey: telemetryByKey,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-acp",
        projection: makeCodexProjection("thread-acp"),
      },
    });

    act(() => {
      root.render(
        <div>
          <div data-surface="fleet">
            <FleetRail threadId="thread-acp" />
          </div>
          <div data-surface="wave">
            <DelegationWaveCard threadId="thread-acp" wave={wave} fleetVisible={false} />
          </div>
          <div data-surface="compare">
            <CouncilCompare threadId="thread-acp" defaultViewMode="columns" />
          </div>
        </div>,
      );
    });

    for (const surface of ["fleet", "wave", "compare"]) {
      const scope = container.querySelector(`[data-surface="${surface}"]`)!;
      expect(scope.querySelector('svg[data-provider-icon="glm"]')).not.toBeNull();
      expect(scope.querySelector('svg[data-provider-icon="custom"]')).not.toBeNull();
      expect(scope.querySelector('svg[data-provider-icon="claude"]')).toBeNull();
    }
  });
});
