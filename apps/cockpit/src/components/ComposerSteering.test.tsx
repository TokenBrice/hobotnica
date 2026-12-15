import type { WireOrchestrationV2ThreadProjection } from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  makeActiveRun,
  makeClaudeProvider,
  makeProjection,
  makeRunningTurn,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";

const provider = makeClaudeProvider();

function seedActiveRun(
  threadId: string,
  runId: string | null,
  turns: Parameters<typeof makeRunningTurn>[1] = {},
  extra: Partial<WireOrchestrationV2ThreadProjection> = {},
) {
  const base =
    runId === null
      ? makeProjection(threadId, extra)
      : makeProjection(threadId, {
          ...makeRunningTurn(
            {
              ...makeActiveRun(threadId, runId),
              providerInstanceId: "claudeAgent",
              modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
            },
            turns,
          ),
          ...extra,
        });
  useCockpitStore.setState({
    providers: [provider],
    activeThreadId: threadId,
    activeThread: {
      ...createInitialActiveThreadState(),
      threadId,
      projection: base,
    },
  });
  return base;
}

describe("Composer steering and feedback omission", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  function renderComposer(
    options: {
      readonly threadId?: string;
      readonly hasActiveRun: boolean;
      readonly onSubmitMessage?: (payload: ComposerSubmitPayload) => Promise<string | void>;
      readonly onStopActiveRun?: () => void;
      readonly textareaRef?: ReturnType<typeof createRef<HTMLTextAreaElement>>;
    } = { hasActiveRun: false },
  ) {
    const threadId = options.threadId ?? "thread-steer";
    const onSubmitMessage =
      options.onSubmitMessage ??
      vi
        .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
        .mockResolvedValue(undefined);
    const onStopActiveRun = options.onStopActiveRun ?? vi.fn();
    const textareaRef = options.textareaRef ?? createRef<HTMLTextAreaElement>();
    act(() => {
      root.render(
        <Composer
          draftKey={threadId}
          threadId={threadId}
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={options.hasActiveRun}
          textareaRef={textareaRef}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={onSubmitMessage}
          onStopActiveRun={onStopActiveRun}
        />,
      );
    });
    return {
      threadId,
      onSubmitMessage,
      onStopActiveRun,
      textarea: container.querySelector<HTMLTextAreaElement>("textarea")!,
    };
  }

  it("omits bottom guide and warning bars while preserving idle send, active queue, steer, and restart intents", async () => {
    seedActiveRun("thread-steer", null);
    const idle = renderComposer({ hasActiveRun: false });
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
    expect(container.querySelector("[data-run-change]")).toBeNull();

    // Active steer-capable run: Enter queues, Ctrl+Enter steers, and no bottom feedback bar renders.
    seedActiveRun("thread-steer", "run-1");
    const active = renderComposer({ hasActiveRun: true });
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
    act(() => setNativeValue(active.textarea, "Check auth"));
    expect(
      container.querySelector<HTMLButtonElement>('[data-hud-cta="steer"]')?.dataset.actionKind,
    ).toBe("steer");

    await act(async () => {
      active.textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(active.onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Check auth", intent: "queue" }),
    );

    const onSteer = vi.fn().mockResolvedValue(undefined);
    const steerView = renderComposer({ hasActiveRun: true, onSubmitMessage: onSteer });
    act(() => setNativeValue(steerView.textarea, "Focus on tests"));
    await act(async () => {
      steerView.textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(onSteer).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Focus on tests", intent: "steer" }),
    );

    // Restart-only active run switches the secondary CTA to restart without any bottom warning bar.
    act(() => {
      seedActiveRun("thread-steer", "run-2", {
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
      });
      useCockpitStore.getState().updateThreadDraft("thread-steer", () => ({
        text: "Look at this",
        attachments: [],
      }));
    });
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-hud-cta="steer"]')?.dataset.actionKind,
    ).toBe("restart");

    // Idle submit sends cleanly.
    act(() => {
      seedActiveRun("thread-steer", null);
      useCockpitStore.getState().updateThreadDraft("thread-steer", () => ({
        text: "Ship it",
        attachments: [],
      }));
    });
    const sendView = renderComposer({ hasActiveRun: false });
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
    await act(async () => {
      sendView.textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(sendView.onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Ship it", intent: "send" }),
    );
    expect(idle.textarea).toBeDefined();
  });

  it("keeps the draft and lets Enter submit immediately when a run ends without a Run ended warning banner", async () => {
    seedActiveRun("thread-end", "run-1");
    const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
    const { textarea } = renderComposer({
      threadId: "thread-end",
      hasActiveRun: true,
      onSubmitMessage,
    });
    act(() => setNativeValue(textarea, "Follow up after run"));

    // Run ends while composing.
    act(() => {
      seedActiveRun("thread-end", null);
    });
    renderComposer({
      threadId: "thread-end",
      hasActiveRun: false,
      onSubmitMessage,
    });

    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
    expect(container.querySelector('[data-run-change-confirm="true"]')).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
      "Follow up after run",
    );

    await act(async () => {
      container
        .querySelector<HTMLTextAreaElement>("textarea")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Follow up after run", intent: "send" }),
    );
  });

  it("aborts a stale steer or send synchronously if the live store phase flipped before React re-rendered", async () => {
    seedActiveRun("thread-race", "run-1");
    const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
    const { textarea } = renderComposer({
      threadId: "thread-race",
      hasActiveRun: true,
      onSubmitMessage,
    });
    act(() => setNativeValue(textarea, "Steer before end"));

    // Live store goes idle before React receives the new hasActiveRun prop.
    await act(async () => {
      useCockpitStore.setState({
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-race",
          projection: makeProjection("thread-race"),
        },
      });
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();
  });

  it("blocks submission while an image upload is pending", async () => {
    seedActiveRun("thread-upload", null);
    const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
    const { textarea } = renderComposer({
      threadId: "thread-upload",
      hasActiveRun: false,
      onSubmitMessage,
    });
    act(() => {
      setNativeValue(textarea, "With screenshot");
      useCockpitStore.setState({
        pendingUploadsByDraftKey: {
          "thread-upload": [
            {
              id: "up-1",
              file: new File(["x"], "shot.png", { type: "image/png" }),
              name: "shot.png",
              mimeType: "image/png",
              status: "uploading",
            },
          ],
        },
      });
    });

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(container.querySelector("[data-composer-feedback]")).toBeNull();
  });
});
