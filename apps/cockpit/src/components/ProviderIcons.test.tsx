// @effect-diagnostics nodeBuiltinImport:off - zero-Effect cockpit component test verifying static source hygiene.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { GitHubLogoIcon, GitLogoIcon } from "./GitIcons.tsx";
import {
  ProjectMonogram,
  deriveProjectHue,
  deriveProjectInitials,
  isSafeFaviconUrl,
} from "./ProjectMonogram.tsx";
import {
  AntigravityIcon,
  ClaudeIcon,
  CodexIcon,
  DeepSeekIcon,
  GenericProviderIcon,
  GlmIcon,
  GrokIcon,
  ProviderIcon,
  resolveProviderIconKey,
} from "./ProviderIcons.tsx";

describe("ProviderIcons", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("renders crisp inline SVG vector icons for all canonical providers and fallback", () => {
    const cases: ReadonlyArray<{
      readonly provider: string | null | undefined;
      readonly providerName?: string;
      readonly expectedKey: string;
      readonly expectedFill: string;
    }> = [
      { provider: "codex", expectedKey: "codex", expectedFill: "var(--provider-codex)" },
      { provider: "claudeAgent", expectedKey: "claude", expectedFill: "var(--provider-claude)" },
      { provider: "claude", expectedKey: "claude", expectedFill: "var(--provider-claude)" },
      { provider: "antigravity", expectedKey: "gemini", expectedFill: "none" },
      { provider: "gemini", expectedKey: "gemini", expectedFill: "none" },
      { provider: "glm-acp", expectedKey: "glm", expectedFill: "var(--provider-glm)" },
      {
        provider: "acpRegistry",
        providerName: "GLM",
        expectedKey: "glm",
        expectedFill: "var(--provider-glm)",
      },
      { provider: "acpRegistry:glm", expectedKey: "glm", expectedFill: "var(--provider-glm)" },
      { provider: "grok", expectedKey: "grok", expectedFill: "var(--provider-grok)" },
      { provider: "grok-build", expectedKey: "grok", expectedFill: "var(--provider-grok)" },
      {
        provider: "deepseek",
        expectedKey: "deepseek",
        expectedFill: "var(--provider-deepseek)",
      },
      {
        provider: "acpRegistry",
        providerName: "DeepSeek",
        expectedKey: "deepseek",
        expectedFill: "var(--provider-deepseek)",
      },
      { provider: "unknown-provider", expectedKey: "custom", expectedFill: "var(--ink-secondary)" },
      { provider: "notdeepseek", expectedKey: "custom", expectedFill: "var(--ink-secondary)" },
      { provider: null, expectedKey: "custom", expectedFill: "var(--ink-secondary)" },
    ];

    for (const testCase of cases) {
      expect(resolveProviderIconKey(testCase.provider, testCase.providerName)).toBe(
        testCase.expectedKey,
      );

      act(() => {
        root.render(
          <ProviderIcon
            provider={testCase.provider}
            providerName={testCase.providerName}
            size={16}
            colored={true}
            className="custom-icon"
          />,
        );
      });

      const svg = container.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.getAttribute("data-provider-icon")).toBe(testCase.expectedKey);
      expect(svg?.getAttribute("fill")).toBe(testCase.expectedFill);
      expect(svg?.getAttribute("width")).toBe("16");
      expect(svg?.getAttribute("height")).toBe("16");
      expect(svg?.getAttribute("class")).toContain("shrink-0");
      expect(svg?.getAttribute("class")).toContain("custom-icon");
      expect(svg?.querySelector("path")).not.toBeNull();
      expect(svg?.querySelector("image")).toBeNull();
    }
  });

  it("supports monochrome currentColor mode and exports standalone brand vector icons", () => {
    act(() => {
      root.render(
        <div>
          <CodexIcon colored={false} size={12} />
          <ClaudeIcon colored={false} size={12} />
          <AntigravityIcon colored={false} size={12} />
          <GlmIcon colored={false} size={12} />
          <GrokIcon colored={false} size={12} />
          <DeepSeekIcon colored={false} size={12} />
          <GenericProviderIcon colored={false} size={12} />
          <GitLogoIcon size={14} />
          <GitHubLogoIcon size={14} />
        </div>,
      );
    });

    const svgs = Array.from(container.querySelectorAll("svg"));
    expect(svgs).toHaveLength(9);
    for (const svg of svgs.slice(0, 7)) {
      expect(svg.getAttribute("fill")).toBe("currentColor");
    }
    expect(svgs[5]?.querySelectorAll("path")).toHaveLength(1);
    expect(svgs[7]?.getAttribute("viewBox")).toBe("0 0 256 256");
    expect(svgs[7]?.getAttribute("fill")).toBe("#DE4C36");
    expect(svgs[8]?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svgs[8]?.getAttribute("fill")).toBe("currentColor");
    expect(container.innerHTML).not.toContain("data:image");

    // Multiple full-color Antigravity icons use distinct SVG clipPath/gradient IDs and zero feGaussianBlur filters.
    act(() => {
      root.render(
        <div>
          <AntigravityIcon size={16} />
          <AntigravityIcon size={16} />
        </div>,
      );
    });
    const clips = Array.from(container.querySelectorAll("clipPath"));
    expect(clips).toHaveLength(2);
    expect(clips[0]?.id).toBeTruthy();
    expect(clips[0]?.id).not.toBe(clips[1]?.id);
    expect(container.querySelectorAll("radialGradient").length).toBeGreaterThanOrEqual(8);
    expect(container.querySelector("feGaussianBlur")).toBeNull();
  });

  it.each(["ProviderIcons.tsx", "ProjectMonogram.tsx", "GitIcons.tsx"])(
    "keeps image data URLs and Effect imports out of %s",
    (filename) => {
      const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, filename), "utf8");

      expect(source).not.toMatch(/data:image\//i);
      expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    },
  );
});

describe("ProjectMonogram", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("derives deterministic initials and hues across repeated calls", () => {
    expect(deriveProjectInitials("hobotnica-cockpit")).toBe("HC");
    expect(deriveProjectInitials("my_workspace")).toBe("MW");
    expect(deriveProjectInitials("Alpha Beta Gamma")).toBe("AB");
    expect(deriveProjectInitials("hobotnica")).toBe("HO");
    expect(deriveProjectInitials("x")).toBe("X");
    expect(deriveProjectInitials("   ")).toBe("PR");

    const hueA1 = deriveProjectHue("hobotnica");
    const hueA2 = deriveProjectHue("hobotnica");
    const hueCase = deriveProjectHue("  HOBOTNICA  ");
    expect(hueA1).toBe(hueA2);
    expect(hueA1).toBe(hueCase);
    expect(hueA1).toMatch(/^#[0-9a-f]{6}$/i);

    act(() => {
      root.render(<ProjectMonogram title="hobotnica-cockpit" size="sm" />);
    });
    const badge = container.querySelector<HTMLSpanElement>('[data-slot="project-monogram"]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute("data-variant")).toBe("auto");
    expect(badge?.className).toContain("h-4 w-4");
    expect(badge?.querySelector("text")?.textContent).toBe("HC");
  });

  it("renders emoji, explicit monogram, and md sizing variants", () => {
    act(() => {
      root.render(
        <ProjectMonogram
          title="ignored-title"
          projectIcon={{ kind: "emoji", emoji: "🐙" }}
          size="md"
        />,
      );
    });
    const emojiTile = container.querySelector<HTMLSpanElement>('[data-slot="project-monogram"]');
    expect(emojiTile?.getAttribute("data-variant")).toBe("emoji");
    expect(emojiTile?.className).toContain("h-5 w-5");
    expect(emojiTile?.textContent).toBe("🐙");

    act(() => {
      root.render(
        <ProjectMonogram
          title="ignored-title"
          projectIcon={{ kind: "monogram", text: "t3", color: "emerald" }}
          size="md"
        />,
      );
    });
    const monogramTile = container.querySelector<HTMLSpanElement>('[data-slot="project-monogram"]');
    expect(monogramTile?.getAttribute("data-variant")).toBe("monogram");
    expect(monogramTile?.className).toContain("h-5 w-5");
    expect(monogramTile?.querySelector("text")?.textContent).toBe("T3");
    expect(monogramTile?.style.color).toBe("rgb(52, 211, 153)");
  });

  it("falls back to deterministic monogram if faviconUrl fails to load", () => {
    act(() => {
      root.render(<ProjectMonogram title="acme-api" faviconUrl="/api/projects/p1/favicon" />);
    });
    const img = container.querySelector("img");
    expect(img).not.toBeNull();

    act(() => {
      img!.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("text")?.textContent).toBe("AA");
  });

  it("rejects protocol-relative //, backslash /\\, bare /, and non-http favicon URLs", () => {
    expect(isSafeFaviconUrl("/api/projects/p1/favicon")).toBe(true);
    expect(isSafeFaviconUrl("https://example.com/favicon.ico")).toBe(true);
    expect(isSafeFaviconUrl("http://localhost:3000/favicon.ico")).toBe(true);

    const unsafeUrls = [
      "//evil.com/favicon.ico",
      "/\\evil.com/favicon.ico",
      "/",
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "file:///etc/passwd",
      "   ",
    ];
    for (const unsafeUrl of unsafeUrls) {
      expect(isSafeFaviconUrl(unsafeUrl)).toBe(false);
      act(() => {
        root.render(<ProjectMonogram title="acme-api" faviconUrl={unsafeUrl} />);
      });
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("text")?.textContent).toBe("AA");
    }
  });
});
