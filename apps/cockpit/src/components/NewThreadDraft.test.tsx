import type {
  WireOrchestrationProjectShell,
  WireProviderStatus,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Suspense, act, createRef, lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import type { NewThreadDraftProps } from "./NewThreadDraft.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
): WireOrchestrationProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeClaudeProvider(): WireProviderStatus {
  return {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: T0,
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        shortName: "Opus 4.6",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

describe("NewThreadDraft delayed lazy mount focus", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
  });

  it("focuses the composer textarea once a delayed lazy NewThreadDraft chunk resolves with preferredProjectNonce > 0", async () => {
    const shell = {
      ...createInitialShellState(),
      projectsById: {
        "proj-a": makeProject("proj-a", "Alpha Repo", "/home/dev/alpha"),
        "proj-b": makeProject("proj-b", "Beta Repo", "/home/dev/beta"),
      },
    };
    useCockpitStore.setState({
      shell,
      providers: [makeClaudeProvider()],
      settings: { defaultRuntimeMode: "auto" } as unknown as WireServerSettings,
    });

    const otherButton = document.createElement("button");
    otherButton.textContent = "External trigger";
    document.body.appendChild(otherButton);
    otherButton.focus();
    expect(document.activeElement).toBe(otherButton);

    let resolveChunk!: (mod: {
      default: (props: NewThreadDraftProps) => React.JSX.Element;
    }) => void;
    const DelayedNewThreadDraft = lazy(
      () =>
        new Promise<{ default: (props: NewThreadDraftProps) => React.JSX.Element }>((resolve) => {
          resolveChunk = resolve;
        }),
    );

    const textareaRef = createRef<HTMLTextAreaElement>();

    try {
      // Mount while chunk is still pending: fallback renders and focus remains on the trigger.
      act(() => {
        root.render(
          <Suspense fallback={<div data-loading="true">Loading draft...</div>}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-a"
              preferredProjectNonce={1}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(container.querySelector('[data-loading="true"]')).not.toBeNull();
      expect(container.querySelector("textarea")).toBeNull();
      expect(document.activeElement).toBe(otherButton);

      // Resolve the delayed lazy chunk -> NewThreadDraft mounts and focuses the composer textarea.
      const mod = await import("./NewThreadDraft.tsx");
      await act(async () => {
        resolveChunk({ default: mod.NewThreadDraft });
        await Promise.resolve();
        await Promise.resolve();
      });

      const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
      expect(textarea).not.toBeNull();
      expect(document.activeElement).toBe(textarea);

      // Re-rendering with the same nonce does NOT steal focus away from another focused control.
      otherButton.focus();
      expect(document.activeElement).toBe(otherButton);
      act(() => {
        root.render(
          <Suspense fallback={null}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-a"
              preferredProjectNonce={1}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(document.activeElement).toBe(otherButton);

      // Incrementing preferredProjectNonce (e.g. clicking New Thread on Project B) focuses the textarea again.
      act(() => {
        root.render(
          <Suspense fallback={null}>
            <DelayedNewThreadDraft
              preferredProjectId="proj-b"
              preferredProjectNonce={2}
              composerTextareaRef={textareaRef}
            />
          </Suspense>,
        );
      });
      expect(document.activeElement).toBe(textarea);
    } finally {
      otherButton.remove();
    }
  });
});
