import type {
  WireChatAttachment,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { resetComposerSteeringStateForTest } from "../state/composerSteering.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import {
  makeActiveRun,
  makeClaudeProvider,
  makeProjection,
  makeRunningTurn,
  setNativeValue,
  T0,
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

describe("Composer graceful steering, changed-run review, and stable feedback", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  afterEach(async () => {
    resetComposerSteeringStateForTest();
    await act(async () => {
      await setLanguage("en");
    });
  });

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
          runtimeMode="full-access"
          interactionMode="default"
          hasActiveRun={options.hasActiveRun}
          textareaRef={textareaRef}
          onChangeModelSelection={vi.fn()}
          onChangeRuntimeMode={vi.fn()}
          onChangeInteractionMode={vi.fn()}
          onSubmitMessage={onSubmitMessage}
          onStopActiveRun={onStopActiveRun}
        />,
      );
    });
    return { onSubmitMessage, onStopActiveRun, textareaRef };
  }

  it("describes idle, steer, interrupt & restart, and queue-only Ctrl+Enter behavior beside the draft", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
      .mockResolvedValue(undefined);

    // Idle: both Enter and Ctrl+Enter send, and no role="status" noise is emitted.
    seedActiveRun("thread-modes", null);
    renderComposer({ threadId: "thread-modes", hasActiveRun: false, onSubmitMessage });
    const feedback = () => container.querySelector<HTMLElement>("[data-composer-feedback]")!;
    expect(feedback().getAttribute("data-composer-feedback")).toBe("idle");
    expect(feedback().getAttribute("role")).toBeNull();
    expect(feedback().textContent).toContain("sends");

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textarea, "Idle ctrl send"));
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Idle ctrl send", intent: "send" }),
    );

    // Active steer-capable run: clearly shows Enter queues and Ctrl+Enter steers.
    act(() => {
      seedActiveRun("thread-modes", "run-1", { supportsActiveSteering: true });
    });
    renderComposer({ threadId: "thread-modes", hasActiveRun: true, onSubmitMessage });
    expect(feedback().getAttribute("data-composer-feedback")).toBe("action");
    expect(feedback().getAttribute("data-active-action")).toBe("steer");
    expect(feedback().textContent).toContain("steers active run");

    // Active restart-only run: visibly describes the interruption before it happens even after typing.
    act(() => {
      seedActiveRun("thread-modes", "run-1", {
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
      });
    });
    renderComposer({ threadId: "thread-modes", hasActiveRun: true, onSubmitMessage });
    act(() => setNativeValue(textarea, "Change direction"));
    expect(feedback().getAttribute("data-active-action")).toBe("restart");
    expect(feedback().getAttribute("data-action-tone")).toBe("restart");
    expect(feedback().textContent).toContain("interrupts & restarts this run");
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-hud-cta="steer"]')
        ?.getAttribute("data-action-kind"),
    ).toBe("restart");

    // Active queue-only run: makes explicit that both Enter and Ctrl+Enter queue.
    act(() => {
      seedActiveRun("thread-modes", "run-1", {
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
      });
    });
    renderComposer({ threadId: "thread-modes", hasActiveRun: true, onSubmitMessage });
    expect(feedback().getAttribute("data-active-action")).toBe("queue");
    expect(feedback().textContent).toContain("queues follow-up after this run");
    expect(container.querySelector('[data-hud-cta="steer"]')).toBeNull();
  });

  it("blocks inadvertent steer/restart/queue on replacement run until reviewed, preserves text, IME, and Stop, and unlocks on Continue", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
      .mockResolvedValue(undefined);
    const onStopActiveRun = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>();

    seedActiveRun("thread-replace", "run-1", {
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: true,
    });
    renderComposer({
      threadId: "thread-replace",
      hasActiveRun: true,
      onSubmitMessage,
      onStopActiveRun,
      textareaRef,
    });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textarea, "Do not touch portraits.ts"));

    // Run 1 is replaced by Run 2 while user is composing.
    act(() => {
      seedActiveRun("thread-replace", "run-2", { supportsActiveSteering: true });
    });
    renderComposer({
      threadId: "thread-replace",
      hasActiveRun: true,
      onSubmitMessage,
      onStopActiveRun,
      textareaRef,
    });

    const review = container.querySelector<HTMLElement>('[data-composer-feedback="run-change"]')!;
    expect(review).not.toBeNull();
    expect(review.getAttribute("data-run-change-kind")).toBe("run_replaced");
    expect(review.textContent).toContain("Run changed");
    expect(review.textContent).toContain("steers the new run");
    expect(textarea.value).toBe("Do not touch portraits.ts");

    const steerBtn = container.querySelector<HTMLButtonElement>('[data-hud-cta="steer"]')!;
    const queueBtn = container.querySelector<HTMLButtonElement>('[data-hud-cta="queue"]')!;
    expect(steerBtn.disabled).toBe(true);
    expect(queueBtn.disabled).toBe(true);

    // Editing text does NOT silently clear the review guard.
    act(() => setNativeValue(textarea, "Do not touch portraits.ts yet"));
    expect(container.querySelector('[data-composer-feedback="run-change"]')).not.toBeNull();

    // IME Enter (isComposing and keyCode 229), plain Enter, Ctrl+Enter, and button clicks do not submit.
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      const ime229 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(ime229, "keyCode", { value: 229 });
      textarea.dispatchEvent(ime229);
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      steerBtn.click();
      queueBtn.click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();

    // High-risk Stop button remains enabled and actionable during review.
    const stopBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop active run"]',
    )!;
    expect(stopBtn.disabled).toBe(false);
    act(() => stopBtn.click());
    expect(onStopActiveRun).toHaveBeenCalledTimes(1);

    // Explicit Continue confirms the new target, restores focus to textarea, keeps text, and unlocks submission.
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-run-change-confirm="true"]',
    )!;
    act(() => confirmBtn.click());
    expect(container.querySelector('[data-composer-feedback="run-change"]')).toBeNull();
    expect(textarea.value).toBe("Do not touch portraits.ts yet");
    expect(document.activeElement).toBe(textarea);
    expect(steerBtn.disabled).toBe(false);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Do not touch portraits.ts yet", intent: "steer" }),
    );
  });

  it("handles run ending while composing across unmount/remount (Focus hide/reveal) without losing the draft", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
      .mockResolvedValue(undefined);

    seedActiveRun("thread-hide", "run-1", { supportsActiveSteering: true });
    renderComposer({ threadId: "thread-hide", hasActiveRun: true, onSubmitMessage });

    const textareaBefore = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textareaBefore, "Check tied timestamps"));

    // Hide the pane (e.g. entering Focus on another pane or opening Constellation).
    act(() => {
      root.render(<div>Focused elsewhere</div>);
    });
    expect(container.querySelector("textarea")).toBeNull();

    // While hidden, run-1 ends and the thread becomes idle.
    seedActiveRun("thread-hide", null);

    // Reveal the pane again: review guard MUST appear immediately on first render.
    renderComposer({ threadId: "thread-hide", hasActiveRun: false, onSubmitMessage });

    const review = container.querySelector<HTMLElement>('[data-composer-feedback="run-change"]')!;
    expect(review).not.toBeNull();
    expect(review.getAttribute("data-run-change-kind")).toBe("run_ended");
    expect(review.textContent).toContain("Enter now sends a new turn");

    const textareaAfter = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(textareaAfter.value).toBe("Check tied timestamps");

    const transmitBtn = container.querySelector<HTMLButtonElement>('[data-hud-cta="transmit"]')!;
    expect(transmitBtn.disabled).toBe(true);

    await act(async () => {
      textareaAfter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      transmitBtn.click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();

    // Confirm and then send deliberately.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-run-change-confirm="true"]')!.click();
    });
    expect(transmitBtn.disabled).toBe(false);

    await act(async () => {
      textareaAfter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Check tied timestamps", intent: "send" }),
    );
  });

  it("composes pending image uploads with changed-run review so neither guard bypasses the other", async () => {
    let resolveUpload: ((attachment: WireChatAttachment) => void) | null = null;
    const uploadAttachment = vi.fn(
      () =>
        new Promise<WireChatAttachment>((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
      .mockResolvedValue(undefined);

    seedActiveRun("thread-img-race", "run-1", { supportsActiveSteering: true });
    useCockpitStore.setState({ uploadAttachment });
    renderComposer({ threadId: "thread-img-race", hasActiveRun: true, onSubmitMessage });

    // Start image-only upload (empty text) while run-1 is active.
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["png"], "trace.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Run changes to run-2 while upload is still in flight.
    act(() => {
      seedActiveRun("thread-img-race", "run-2", { supportsActiveSteering: true });
      useCockpitStore.setState({ uploadAttachment });
    });
    renderComposer({ threadId: "thread-img-race", hasActiveRun: true, onSubmitMessage });

    expect(container.querySelector('[data-composer-feedback="run-change"]')).not.toBeNull();
    expect(container.querySelector('[data-attachment-status="uploading"]')).not.toBeNull();

    // Resolve upload BEFORE confirming run change: anchor survives upload->attachment handoff and stays blocked.
    const uploaded: WireChatAttachment = {
      type: "image",
      id: "att-trace",
      name: "trace.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    await act(async () => {
      resolveUpload!(uploaded);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-attachment-status="ready"]')).not.toBeNull();
    expect(container.querySelector('[data-composer-feedback="run-change"]')).not.toBeNull();
    const queueBtn = container.querySelector<HTMLButtonElement>('[data-hud-cta="queue"]')!;
    expect(queueBtn.disabled).toBe(true);

    // Confirm run change -> now ready to submit with the attachment.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-run-change-confirm="true"]')!.click();
    });
    expect(queueBtn.disabled).toBe(false);

    await act(async () => {
      queueBtn.click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ intent: "queue", attachments: [uploaded] }),
    );
  });

  it("aborts submission synchronously when live store run changes before React re-renders", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<string | void>>()
      .mockResolvedValue(undefined);

    seedActiveRun("thread-sync-race", "run-1", { supportsActiveSteering: true });
    renderComposer({ threadId: "thread-sync-race", hasActiveRun: true, onSubmitMessage });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textarea, "Steer run 1 only"));

    // Mutate store directly without re-rendering Composer props yet.
    const state = useCockpitStore.getState();
    act(() => {
      useCockpitStore.setState({
        activeThread: {
          ...state.activeThread,
          projection: makeProjection("thread-sync-race"),
        },
      });
    });

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(textarea.value).toBe("Steer run 1 only");
  });

  it("distinguishes sending, accepted, provider-waiting, requested, confirmed, and unconfirmed receipts in the reserved slot and survives hide/reveal", async () => {
    const pendingSubmit = Promise.withResolvers<string>();
    const onSubmitMessage = vi.fn(() => pendingSubmit.promise);

    const baseProjection = seedActiveRun("thread-receipt", "run-1", {
      supportsActiveSteering: true,
    });
    renderComposer({ threadId: "thread-receipt", hasActiveRun: true, onSubmitMessage });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textarea, "Check second alias"));

    // 1. In-flight submission -> Sending (pending).
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
    });
    const fb = () => container.querySelector<HTMLElement>("[data-composer-feedback]")!;
    expect(fb().getAttribute("data-composer-feedback")).toBe("submitting");
    expect(fb().getAttribute("data-feedback-phase")).toBe("pending");
    expect(fb().textContent).toContain("Sending");

    // 2. Server accepts message -> Accepted (waiting for delivery details).
    await act(async () => {
      pendingSubmit.resolve("msg-steer-1");
      await Promise.resolve();
    });
    expect(fb().getAttribute("data-composer-feedback")).toBe("receipt");
    expect(fb().getAttribute("data-feedback-phase")).toBe("accepted");
    expect(fb().querySelector(".hud-feedback-stage")?.textContent).toBe("Accepted");
    expect(fb().textContent).toContain("Waiting for delivery details");

    // 3. Hide and reveal Composer -> receipt survives and reflects live projection transitions.
    act(() => {
      root.render(<div>Hidden in Focus</div>);
    });

    const steerItem: WireOrchestrationV2TurnItem = {
      id: "item-steer-1",
      threadId: "thread-receipt",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: "pt-1",
      providerTurnId: "turn-1",
      ordinal: 2,
      type: "user_message",
      status: "pending",
      title: null,
      text: "Check second alias",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      messageId: "msg-steer-1",
      inputIntent: "steer",
      startedAt: T0,
      updatedAt: T0,
      completedAt: null,
      nativeItemRef: null,
      parentItemId: null,
    };

    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: { ...baseProjection, turnItems: [steerItem] },
        },
      }));
    });
    renderComposer({ threadId: "thread-receipt", hasActiveRun: true, onSubmitMessage });

    // Waiting on provider -> requested phase (not confirmed!).
    expect(fb().getAttribute("data-feedback-phase")).toBe("requested");
    expect(fb().querySelector(".hud-feedback-stage")?.textContent).toBe("Waiting");
    expect(fb().textContent).toContain("Steer pending. Waiting for provider.");

    // Confirmed queued turn -> confirmed phase.
    act(() => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...baseProjection,
            runs: [
              ...baseProjection.runs,
              {
                ...baseProjection.runs[0]!,
                id: "run-queued-1",
                status: "queued",
                userMessageId: "msg-steer-1",
                startedAt: null,
              },
            ],
            turnItems: [],
          },
        },
      }));
    });
    expect(fb().getAttribute("data-feedback-phase")).toBe("confirmed");
    expect(fb().querySelector(".hud-feedback-stage")?.textContent).toBe("Queued");
    expect(fb().textContent).toContain("Message queued");

    // Live Serbian Cyrillic localization while mounted.
    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    expect(fb().querySelector(".hud-feedback-stage")?.textContent).toBe("На чекању");
    expect(fb().textContent).toContain("Порука је стављена у ред");

    // Dismissing returns cleanly to the reserved action guide in sr-Cyrl.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Склони детаље испоруке"]')!
        .click();
    });
    expect(fb().getAttribute("data-composer-feedback")).toBe("action");
    expect(fb().textContent).toContain("усмерава активно покретање");
  });

  it("localizes restart descriptions and changed-run review copy live in Serbian Cyrillic while preserving user draft verbatim", async () => {
    seedActiveRun("thread-sr", "run-1", {
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: true,
    });
    renderComposer({ threadId: "thread-sr", hasActiveRun: true });

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => setNativeValue(textarea, "Keep raw user text verbatim 42"));

    await act(async () => {
      await setLanguage("sr-Cyrl");
    });
    const fb = () => container.querySelector<HTMLElement>("[data-composer-feedback]")!;
    expect(fb().textContent).toContain("прекида и поново покреће");
    expect(textarea.value).toBe("Keep raw user text verbatim 42");

    // Replace run while localized in sr-Cyrl.
    act(() => {
      seedActiveRun("thread-sr", "run-2", {
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: true,
      });
    });
    renderComposer({ threadId: "thread-sr", hasActiveRun: true });

    expect(fb().getAttribute("data-composer-feedback")).toBe("run-change");
    expect(fb().textContent).toContain("Покретање промењено");
    expect(fb().textContent).toContain("Нацрт је сачуван");
    expect(
      container.querySelector<HTMLButtonElement>('[data-run-change-confirm="true"]')?.textContent,
    ).toBe("Настави");
    expect(textarea.value).toBe("Keep raw user text verbatim 42");
  });
});
