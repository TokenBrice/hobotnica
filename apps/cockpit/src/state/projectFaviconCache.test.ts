import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { WireAssetCreateUrlResult } from "@hobotnica/contracts/cockpitWireTypes";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@hobotnica/shared/wireConstants";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ProjectFavicon, type ProjectFaviconProject } from "../components/ProjectFavicon.tsx";
import { useCockpitStore } from "./cockpitStore.ts";
import {
  getProjectFaviconEntry,
  getProjectFaviconKey,
  refreshProjectFavicon,
  resetProjectFaviconCache,
  resolveProjectFaviconKey,
  useProjectFaviconState,
  useProjectFaviconUrls,
} from "./projectFaviconCache.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProject(
  workspaceRoot: string,
  overrides: Partial<ProjectFaviconProject> = {},
): ProjectFaviconProject {
  return {
    title: "Hobotnica",
    workspaceRoot,
    faviconPath: null,
    projectIcon: null,
    ...overrides,
  };
}

function HookProbe({
  project,
  onValue,
}: {
  readonly project: ProjectFaviconProject | null;
  readonly onValue?: (url: string | null) => void;
}) {
  const url = useProjectFaviconState(project).url;
  onValue?.(url);
  return createElement("span", { "data-probe-url": url ?? "" });
}

const FIXED_NOW_MS = Date.parse("2026-11-28T10:00:00.000Z");

describe("projectFaviconCache and ProjectFavicon", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
    sessionStorage.clear();
    resetProjectFaviconCache();
  });

  afterEach(() => {
    resetProjectFaviconCache();
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it("contains zero data-image URIs or Effect imports in cache and component source", () => {
    const cacheSrc = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "projectFaviconCache.ts"),
      "utf8",
    );
    const componentSrc = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../components/ProjectFavicon.tsx"),
      "utf8",
    );
    expect(cacheSrc).not.toMatch(/data:image\//i);
    expect(componentSrc).not.toMatch(/data:image\//i);
    expect(cacheSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    expect(componentSrc).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  it("waits until connectionState is connected, deduplicates concurrent requests, and caches ready URLs in sessionStorage", async () => {
    const deferred = createDeferred<WireAssetCreateUrlResult>();
    const mintAssetUrl = vi.fn().mockReturnValue(deferred.promise);
    useCockpitStore.setState({
      connectionState: "connecting",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/alpha", { faviconPath: "public/favicon.svg" });

    act(() => {
      root.render(
        createElement(
          "div",
          null,
          createElement(HookProbe, { project }),
          createElement(HookProbe, { project }),
        ),
      );
    });

    expect(mintAssetUrl).not.toHaveBeenCalled();

    act(() => {
      useCockpitStore.setState({ connectionState: "connected" });
    });

    // Two mounted probes for the same cwd+faviconPath mint only once.
    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    expect(mintAssetUrl).toHaveBeenCalledWith({
      resource: {
        _tag: "project-favicon",
        cwd: "/workspace/alpha",
        path: "public/favicon.svg",
      },
    });
    expect(getProjectFaviconEntry("/workspace/alpha", "public/favicon.svg").status).toBe("loading");

    const mintedUrl = "/api/assets/tok-alpha/v1234-favicon.svg";
    await act(async () => {
      deferred.resolve({
        relativeUrl: mintedUrl,
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const probes = Array.from(container.querySelectorAll("[data-probe-url]"));
    expect(probes.map((el) => el.getAttribute("data-probe-url"))).toEqual([mintedUrl, mintedUrl]);
    expect(getProjectFaviconEntry("/workspace/alpha", "public/favicon.svg")).toEqual({
      status: "ready",
      url: mintedUrl,
      expiresAtMs: FIXED_NOW_MS + 60 * 60_000,
    });

    // SessionStorage holds the warm URL for zero-latency reload.
    const rawSession = sessionStorage.getItem("hobotnica.cockpit.v1.projectFavicons");
    expect(rawSession).not.toBeNull();
    const parsed = JSON.parse(rawSession!) as Record<string, { url: string; expiresAtMs: number }>;
    expect(parsed[getProjectFaviconKey("/workspace/alpha", "public/favicon.svg")]).toEqual({
      url: mintedUrl,
      expiresAtMs: FIXED_NOW_MS + 60 * 60_000,
    });
  });

  it("hydrates valid non-expired sessionStorage URLs immediately and ignores expired or non-asset URLs", async () => {
    const validKey = getProjectFaviconKey("/workspace/warm", null);
    const expiredKey = getProjectFaviconKey("/workspace/expired", null);
    const unsafeKey = getProjectFaviconKey("/workspace/unsafe", null);

    sessionStorage.setItem(
      "hobotnica.cockpit.v1.projectFavicons",
      JSON.stringify({
        [validKey]: {
          url: "/api/assets/tok-warm/vabc-icon.png",
          expiresAtMs: FIXED_NOW_MS + 30 * 60_000,
        },
        [expiredKey]: {
          url: "/api/assets/tok-exp/vabc-icon.png",
          expiresAtMs: FIXED_NOW_MS + 30_000,
        },
        [unsafeKey]: {
          url: "https://evil.example/icon.png",
          expiresAtMs: FIXED_NOW_MS + 30 * 60_000,
        },
      }),
    );

    const mintDeferreds: Deferred<WireAssetCreateUrlResult>[] = [];
    const mintAssetUrl = vi.fn().mockImplementation(() => {
      const d = createDeferred<WireAssetCreateUrlResult>();
      mintDeferreds.push(d);
      return d.promise;
    });
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    act(() => {
      root.render(
        createElement(
          "div",
          null,
          createElement(HookProbe, { project: makeProject("/workspace/warm") }),
          createElement(HookProbe, { project: makeProject("/workspace/expired") }),
          createElement(HookProbe, { project: makeProject("/workspace/unsafe") }),
        ),
      );
    });

    const probes = Array.from(container.querySelectorAll("[data-probe-url]"));
    expect(probes[0]?.getAttribute("data-probe-url")).toBe("/api/assets/tok-warm/vabc-icon.png");
    expect(probes[1]?.getAttribute("data-probe-url")).toBe("");
    expect(probes[2]?.getAttribute("data-probe-url")).toBe("");
    // Warm valid entry did not mint; expired and unsafe entries triggered minting.
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);

    await act(async () => {
      for (const deferred of mintDeferreds) {
        deferred.resolve({
          relativeUrl: "/api/assets/tok-new/vdef-icon.png",
          expiresAt: FIXED_NOW_MS + 60 * 60_000,
        });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("suppresses missing sentinel URLs for 10 minutes so the browser never fires 404s or re-mints", async () => {
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/tok-missing/project-favicon-missing",
      expiresAt: FIXED_NOW_MS + 60 * 60_000,
    });
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/no-icon");

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    expect(getProjectFaviconEntry("/workspace/no-icon", null)).toEqual({
      status: "missing",
      url: null,
      expiresAtMs: FIXED_NOW_MS + 10 * 60_000,
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-slot="project-monogram"]')).not.toBeNull();

    // Unmount and remount within 10 minutes must NOT re-mint.
    act(() => {
      root.render(null);
    });
    vi.advanceTimersByTime(5 * 60_000);
    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    expect(container.querySelector("img")).toBeNull();

    // After 10 minutes expire, remounting retries minting.
    act(() => {
      root.render(null);
    });
    vi.advanceTimersByTime(5 * 60_000 + 1_000);
    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
  });

  it("caps in-flight mintAssetUrl calls at 6 and drains queued projects as slots free up", async () => {
    const deferreds: Deferred<WireAssetCreateUrlResult>[] = [];
    const mintAssetUrl = vi.fn().mockImplementation(() => {
      const d = createDeferred<WireAssetCreateUrlResult>();
      deferreds.push(d);
      return d.promise;
    });
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const projects = Array.from({ length: 10 }, (_, idx) =>
      makeProject(`/workspace/repo-${idx}`, { title: `Repo ${idx}` }),
    );

    act(() => {
      root.render(
        createElement(
          "div",
          null,
          ...projects.map((project) =>
            createElement(HookProbe, { key: project.workspaceRoot, project }),
          ),
        ),
      );
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(6);

    // Resolve 2 of the first 6 -> queue immediately starts 2 more (total 8).
    await act(async () => {
      deferreds[0]!.resolve({
        relativeUrl: "/api/assets/t0/v1-favicon.png",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });
      deferreds[1]!.resolve({
        relativeUrl: "/api/assets/t1/v1-favicon.png",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(8);

    // Resolve remaining slots -> all 10 eventually complete.
    await act(async () => {
      for (let i = 2; i < 8; i += 1) {
        deferreds[i]!.resolve({
          relativeUrl: `/api/assets/t${i}/v1-favicon.png`,
          expiresAt: FIXED_NOW_MS + 60 * 60_000,
        });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(10);

    await act(async () => {
      deferreds[8]!.resolve({
        relativeUrl: "/api/assets/t8/v1-favicon.png",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });
      deferreds[9]!.resolve({
        relativeUrl: "/api/assets/t9/v1-favicon.png",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getProjectFaviconEntry("/workspace/repo-9", null).url).toBe(
      "/api/assets/t9/v1-favicon.png",
    );
  });

  it("proactively refreshes ready URLs when within 5 minutes of expiry without blanking the displayed URL", async () => {
    const firstUrl = "/api/assets/tok-1/v1-icon.png";
    const secondUrl = "/api/assets/tok-2/v2-icon.png";
    const secondDeferred = createDeferred<WireAssetCreateUrlResult>();

    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({
        relativeUrl: firstUrl,
        expiresAt: FIXED_NOW_MS + 10 * 60_000,
      })
      .mockReturnValueOnce(secondDeferred.promise);

    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/refreshable");

    await act(async () => {
      root.render(createElement(HookProbe, { project }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("[data-probe-url]")?.getAttribute("data-probe-url")).toBe(
      firstUrl,
    );

    // Advance 6 minutes (4 minutes left < 5 min buffer) and remount -> starts background refresh while keeping firstUrl visible.
    act(() => {
      root.render(null);
    });
    vi.advanceTimersByTime(6 * 60_000);
    act(() => {
      root.render(createElement(HookProbe, { project }));
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-probe-url]")?.getAttribute("data-probe-url")).toBe(
      firstUrl,
    );

    await act(async () => {
      secondDeferred.resolve({
        relativeUrl: secondUrl,
        expiresAt: FIXED_NOW_MS + 66 * 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector("[data-probe-url]")?.getAttribute("data-probe-url")).toBe(
      secondUrl,
    );
  });

  it("skips RPC completely when projectIcon is configured and delegates straight to ProjectMonogram", async () => {
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/unused/v1-icon.png",
      expiresAt: FIXED_NOW_MS + 60 * 60_000,
    });
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const emojiProject = makeProject("/workspace/emoji", {
      title: "Octo",
      projectIcon: { kind: "emoji", emoji: "🐙" },
    });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project: emojiProject, size: "xs" }));
      await Promise.resolve();
    });

    expect(mintAssetUrl).not.toHaveBeenCalled();
    const monogram = container.querySelector('[data-slot="project-monogram"]');
    expect(monogram?.getAttribute("data-variant")).toBe("emoji");
    expect(monogram?.textContent).toBe("🐙");
    expect(container.querySelector("img")).toBeNull();
  });

  it("preloads hidden image over monogram, swaps only after onLoad, refreshes once on first error, and stays on monogram after second failure", async () => {
    const url1 = "/api/assets/tok-1/v1-logo.png";
    const url2 = "/api/assets/tok-2/v2-logo.png";
    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({ relativeUrl: url1, expiresAt: FIXED_NOW_MS + 60 * 60_000 })
      .mockResolvedValueOnce({ relativeUrl: url2, expiresAt: FIXED_NOW_MS + 60 * 60_000 });
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/acme-api", { title: "acme-api" });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "md" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // While preloading: monogram is visible and hidden <img> is preloading url1.
    const wrapper = container.querySelector('[data-slot="project-favicon"]');
    expect(wrapper?.getAttribute("data-state")).toBe("fallback");
    expect(wrapper?.className).toContain("h-5 w-5");
    expect(container.querySelector('[data-slot="project-monogram"]')).not.toBeNull();
    const hiddenImg1 = container.querySelector<HTMLImageElement>("img.hidden");
    expect(hiddenImg1?.getAttribute("src")).toBe(url1);

    // First image load error triggers exactly one refreshProjectFavicon call.
    await act(async () => {
      hiddenImg1!.dispatchEvent(new Event("error"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    const hiddenImg2 = container.querySelector<HTMLImageElement>("img.hidden");
    expect(hiddenImg2?.getAttribute("src")).toBe(url2);

    // Second image load error does NOT refresh again and removes <img>, staying on ProjectMonogram.
    await act(async () => {
      hiddenImg2!.dispatchEvent(new Event("error"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-slot="project-monogram"]')).not.toBeNull();

    // Fresh component with valid preload swaps cleanly on load with rounded-[25%].
    act(() => {
      resetProjectFaviconCache();
    });
    const mintSuccess = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/tok-ok/v9-logo.png",
      expiresAt: FIXED_NOW_MS + 60 * 60_000,
    });
    useCockpitStore.setState({ mintAssetUrl: mintSuccess });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { key: "ok", project, size: "xs" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const preloadImg = container.querySelector<HTMLImageElement>("img.hidden");
    expect(preloadImg).not.toBeNull();
    act(() => {
      preloadImg!.dispatchEvent(new Event("load"));
    });

    const readyWrapper = container.querySelector('[data-slot="project-favicon"]');
    expect(readyWrapper?.getAttribute("data-state")).toBe("ready");
    expect(readyWrapper?.className).toContain("h-3.5 w-3.5");
    const visibleImg = container.querySelector<HTMLImageElement>("img");
    expect(visibleImg?.className).toContain("rounded-[4px]");
    expect(visibleImg?.className).not.toContain("hidden");
    expect(container.querySelector('[data-slot="project-monogram"]')).toBeNull();

    // Explicit refreshProjectFavicon forces a fresh mint even for a ready entry.
    await act(async () => {
      refreshProjectFavicon("/workspace/acme-api", null);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintSuccess).toHaveBeenCalledTimes(2);
  });

  it("rejects traversal and query-bearing asset URLs from both sessionStorage and mintAssetUrl responses", async () => {
    const traversalKey = getProjectFaviconKey("/workspace/traversal", null);
    const encodedKey = getProjectFaviconKey("/workspace/encoded", null);
    const queryKey = getProjectFaviconKey("/workspace/query", null);

    sessionStorage.setItem(
      "hobotnica.cockpit.v1.projectFavicons",
      JSON.stringify({
        [traversalKey]: {
          url: "/api/assets/../../favicon.svg",
          expiresAtMs: FIXED_NOW_MS + 30 * 60_000,
        },
        [encodedKey]: {
          url: "/api/assets/%2e%2e/favicon.svg",
          expiresAtMs: FIXED_NOW_MS + 30 * 60_000,
        },
        [queryKey]: {
          url: "/api/assets/tok/file?x=1",
          expiresAtMs: FIXED_NOW_MS + 30 * 60_000,
        },
      }),
    );

    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({
        relativeUrl: "/api/assets/../../favicon.svg",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      })
      .mockResolvedValueOnce({
        relativeUrl: "/api/assets/%2e%2e/favicon.svg",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      })
      .mockResolvedValueOnce({
        relativeUrl: "/api/assets/tok/file?x=1",
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });

    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(HookProbe, { project: makeProject("/workspace/traversal") }),
          createElement(HookProbe, { project: makeProject("/workspace/encoded") }),
          createElement(HookProbe, { project: makeProject("/workspace/query") }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // None of the malformed sessionStorage entries hydrated, so all 3 minted and all 3 invalid responses were rejected.
    expect(mintAssetUrl).toHaveBeenCalledTimes(3);
    const probes = Array.from(container.querySelectorAll("[data-probe-url]"));
    expect(probes.map((el) => el.getAttribute("data-probe-url"))).toEqual(["", "", ""]);
    expect(getProjectFaviconEntry("/workspace/traversal", null).status).toBe("missing");
    expect(getProjectFaviconEntry("/workspace/encoded", null).status).toBe("missing");
    expect(getProjectFaviconEntry("/workspace/query", null).status).toBe("missing");
  });

  it("retries with a fresh <img> element when the server returns the identical 30m-bucket URL after 1 error", async () => {
    const identicalUrl = "/api/assets/tok-bucket/v1-favicon.svg";
    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({
        relativeUrl: identicalUrl,
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      })
      .mockResolvedValueOnce({
        relativeUrl: identicalUrl,
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      });

    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/same-bucket", { title: "Same Bucket" });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const firstImg = container.querySelector<HTMLImageElement>("img.hidden");
    expect(firstImg?.getAttribute("src")).toBe(identicalUrl);

    await act(async () => {
      firstImg!.dispatchEvent(new Event("error"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    const retryImg = container.querySelector<HTMLImageElement>("img.hidden");
    expect(retryImg).not.toBeNull();
    expect(retryImg).not.toBe(firstImg);
    expect(retryImg?.getAttribute("src")).toBe(identicalUrl);

    act(() => {
      retryImg!.dispatchEvent(new Event("load"));
    });

    expect(
      container.querySelector('[data-slot="project-favicon"]')?.getAttribute("data-state"),
    ).toBe("ready");
    expect(container.querySelector('[data-slot="project-monogram"]')).toBeNull();
    const visibleImg = container.querySelector<HTMLImageElement>("img");
    expect(visibleImg?.getAttribute("src")).toBe(identicalUrl);
    expect(visibleImg?.className).not.toContain("hidden");
  });

  it("auto-renews mounted favicons via timer and swaps to the new URL without flashing back to ProjectMonogram", async () => {
    const oldUrl = "/api/assets/tok-old/v1-icon.png";
    const newUrl = "/api/assets/tok-new/v2-icon.png";
    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({
        relativeUrl: oldUrl,
        expiresAt: FIXED_NOW_MS + 10 * 60_000,
      })
      .mockResolvedValueOnce({
        relativeUrl: newUrl,
        expiresAt: FIXED_NOW_MS + 70 * 60_000,
      });

    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/live-renew", { title: "Live Renew" });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialPreload = container.querySelector<HTMLImageElement>("img.hidden");
    expect(initialPreload?.getAttribute("src")).toBe(oldUrl);
    act(() => {
      initialPreload!.dispatchEvent(new Event("load"));
    });
    expect(
      container.querySelector('[data-slot="project-favicon"]')?.getAttribute("data-state"),
    ).toBe("ready");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(oldUrl);

    // Advancing fake timers past the 5-minute renewal window triggers automatic renewal for the mounted component.
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);

    // While newUrl preloads in a hidden <img>, oldUrl remains visible with ZERO flash to ProjectMonogram!
    expect(
      container.querySelector('[data-slot="project-favicon"]')?.getAttribute("data-state"),
    ).toBe("ready");
    expect(container.querySelector('[data-slot="project-monogram"]')).toBeNull();
    const visibleBeforeSwap = container.querySelector<HTMLImageElement>("img:not(.hidden)");
    const hiddenReplacement = container.querySelector<HTMLImageElement>("img.hidden");
    expect(visibleBeforeSwap?.getAttribute("src")).toBe(oldUrl);
    expect(hiddenReplacement?.getAttribute("src")).toBe(newUrl);

    // Once replacement fires load, visible <img> swaps seamlessly to newUrl and hidden preloader unmounts.
    act(() => {
      hiddenReplacement!.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector("img.hidden")).toBeNull();
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(newUrl);
    expect(container.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });

  it("reschedules retry after cooldown when a post-expiry renewal mint fails on a mounted favicon", async () => {
    const initialUrl = "/api/assets/tok-init/v1-icon.png";
    const recoveredUrl = "/api/assets/tok-rec/v3-icon.png";
    const failedRenewal = createDeferred<WireAssetCreateUrlResult>();

    const mintAssetUrl = vi
      .fn()
      .mockResolvedValueOnce({
        relativeUrl: initialUrl,
        expiresAt: FIXED_NOW_MS + 10 * 60_000,
      })
      .mockReturnValueOnce(failedRenewal.promise)
      .mockResolvedValueOnce({
        relativeUrl: recoveredUrl,
        expiresAt: FIXED_NOW_MS + 80 * 60_000,
      });

    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const project = makeProject("/workspace/post-expiry-retry", { title: "Retry Repo" });

    await act(async () => {
      root.render(createElement(ProjectFavicon, { project, size: "sm" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialPreload = container.querySelector<HTMLImageElement>("img.hidden");
    expect(initialPreload?.getAttribute("src")).toBe(initialUrl);
    act(() => {
      initialPreload!.dispatchEvent(new Event("load"));
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(1);

    // Advance 5 minutes so renewal mint #2 starts, then advance past expiry (11m total) and reject it.
    await act(async () => {
      vi.advanceTimersByTime(5 * 60_000);
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
      failedRenewal.reject(new Error("transient network failure"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getProjectFaviconEntry("/workspace/post-expiry-retry", null).status).toBe("idle");

    // Advancing past the 30s error retry cooldown MUST automatically schedule and succeed with mint #3!
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mintAssetUrl).toHaveBeenCalledTimes(3);
    expect(getProjectFaviconEntry("/workspace/post-expiry-retry", null).url).toBe(recoveredUrl);

    const recoveredPreload = container.querySelector<HTMLImageElement>("img.hidden");
    expect(recoveredPreload?.getAttribute("src")).toBe(recoveredUrl);
    act(() => {
      recoveredPreload!.dispatchEvent(new Event("load"));
    });
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(
      recoveredUrl,
    );
  });

  it("useProjectFaviconUrls deduplicates projects, returns ready URLs, and skips missing or explicit projectIcon entries", async () => {
    const logoUrl = "/api/assets/tok-multi/logo.svg";
    const mintAssetUrl = vi.fn().mockImplementation(({ resource }: { resource: { cwd: string } }) =>
      Promise.resolve({
        relativeUrl:
          resource.cwd === "/workspace/with-logo"
            ? logoUrl
            : `/api/assets/tok-none/${PROJECT_FAVICON_FALLBACK_MARKER}`,
        expiresAt: FIXED_NOW_MS + 60 * 60_000,
      }),
    );
    useCockpitStore.setState({
      connectionState: "connected",
      mintAssetUrl,
    });

    const withLogo = makeProject("/workspace/with-logo", { title: "Logo Repo" });
    const missingLogo = makeProject("/workspace/missing-logo", { title: "Plain Repo" });
    const emojiProject = makeProject("/workspace/emoji-repo", {
      title: "Emoji Repo",
      projectIcon: { kind: "emoji", emoji: "🐙" },
    });

    function MultiProbe({
      projects,
    }: {
      readonly projects: ReadonlyArray<ReturnType<typeof makeProject> | null>;
    }) {
      const urls = useProjectFaviconUrls(projects);
      return createElement("div", {
        "data-urls": JSON.stringify(Array.from(urls.entries())),
      });
    }

    await act(async () => {
      root.render(
        createElement(MultiProbe, {
          projects: [withLogo, withLogo, missingLogo, emojiProject, null],
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only the two non-projectIcon unique projects are minted (emojiProject and duplicates skipped).
    expect(mintAssetUrl).toHaveBeenCalledTimes(2);
    expect(resolveProjectFaviconKey(emojiProject)).toBeNull();
    const logoKey = getProjectFaviconKey("/workspace/with-logo", null);
    const parsedUrls = new Map(
      JSON.parse(
        container.querySelector("[data-urls]")?.getAttribute("data-urls") ?? "[]",
      ) as Array<readonly [string, string]>,
    );
    expect(parsedUrls.size).toBe(1);
    expect(parsedUrls.get(logoKey)).toBe(logoUrl);
  });
});
