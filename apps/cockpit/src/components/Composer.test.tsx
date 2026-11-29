import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";

const provider: WireProviderStatus = {
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "2.1.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T10:00:00.000Z",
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

describe("Composer unsupported draft attachments", () => {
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

  it("marks a restored unsupported attachment, blocks Send and Enter until it is removed, then sends", async () => {
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({
      providers: [provider],
      draftsByThreadId: {
        "thread-restored": {
          text: "Summarize these",
          attachments: [
            {
              type: "image",
              id: "att-image",
              name: "diagram.png",
              mimeType: "image/png",
              sizeBytes: 9,
            },
            {
              type: "audio",
              id: "att-audio",
              name: "memo.m4a",
              mimeType: "audio/mp4",
              sizeBytes: 2048,
            },
          ],
        },
      },
    });

    act(() => {
      root.render(
        <Composer
          draftKey="thread-restored"
          threadId="thread-restored"
          providers={[provider]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          runtimeMode="auto"
          interactionMode="default"
          hasActiveRun={false}
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={onSubmitMessage}
        />,
      );
    });

    const unsupported = container.querySelector('[data-attachment-status="unsupported"]')!;
    expect(unsupported.textContent).toContain("memo.m4a");
    expect(unsupported.textContent).toContain("Unsupported");
    expect(unsupported.className).toContain("status-needs-you");
    expect(container.querySelectorAll('[data-attachment-status="ready"]')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Remove the unsupported attachment to send.",
    );

    const sendButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Send message (Enter)"]')!;
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(sendButton().disabled).toBe(true);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      sendButton().click();
      await Promise.resolve();
    });
    expect(onSubmitMessage).not.toHaveBeenCalled();

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove attachment memo.m4a"]')!
        .click();
    });

    expect(container.querySelector('[data-attachment-status="unsupported"]')).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(sendButton().disabled).toBe(false);

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenCalledTimes(1);
    expect(onSubmitMessage.mock.calls[0]![0]).toMatchObject({
      text: "Summarize these",
      attachments: [{ type: "image", id: "att-image" }],
      intent: "send",
    });
  });
});
