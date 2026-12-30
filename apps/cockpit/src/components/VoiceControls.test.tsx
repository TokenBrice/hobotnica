import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  T0_MS,
  findButtonByText,
  setNativeValue,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { CockpitRpcClient } from "../wire/rpcClient.ts";
import { Composer } from "./Composer.tsx";

describe("VoiceControls in the composer", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view));
  const ready = {
    type: "ready",
    captureId: "a",
    startedAtMs: T0_MS,
    maxDurationMs: 60000,
  } as const;
  const completed = {
    type: "completed",
    captureId: "a",
    durationMs: 1500,
    truncatedByCap: false,
    rawText: "Ћао",
    text: "Ћао",
    cleaned: false,
  } as const;

  async function render() {
    const client = new CockpitRpcClient();
    const unsubscribe = vi.fn();
    const subscribe = vi
      .spyOn(client, "subscribe")
      .mockReturnValue({ requestId: "1", unsubscribe });
    const stopVoiceCapture = vi.fn().mockResolvedValue({ stopping: true });
    const cancelVoiceCapture = vi.fn().mockResolvedValue({ cancelled: true });
    const onSubmitMessage = vi.fn().mockResolvedValue(undefined);
    const pane = (key: string) => (
      <div data-pane={key}>
        <Composer
          draftKey={key}
          threadId={key}
          projectId="project"
          providers={[]}
          modelSelection={null}
          hasActiveRun={false}
          interactionMode="default"
          textareaRef={createRef<HTMLTextAreaElement>()}
          onChangeModelSelection={vi.fn()}
          onSubmitMessage={onSubmitMessage}
        />
      </div>
    );
    act(() =>
      root.render(
        <>
          {pane("a")}
          {pane("b")}
        </>,
      ),
    );
    expect(container.querySelector('[aria-label="Start recording"]')).toBeNull();
    act(() =>
      useCockpitStore.setState({
        settings: { voice: { enabled: true } } as WireServerSettings,
        getVoiceRuntime: () => ({ epoch: 1, client }),
        stopVoiceCapture,
        cancelVoiceCapture,
      }),
    );
    await act(() => vi.dynamicImportSettled());
    const button = (label: string, pane = "a") =>
      container.querySelector<HTMLButtonElement>(
        `[data-pane="${pane}"] button[aria-label="${label}"]`,
      )!;
    const a = container.querySelector<HTMLElement>('[data-pane="a"]')!;
    const b = container.querySelector<HTMLElement>('[data-pane="b"]')!;
    const field = a.querySelector("textarea")!;
    act(() => {
      setNativeValue(field, "Say hello!");
      field.setSelectionRange(4, 9);
      button("Start recording").click();
    });
    const handlers = subscribe.mock.calls[0]![2];
    return {
      a,
      b,
      button,
      field,
      handlers,
      stopVoiceCapture,
      cancelVoiceCapture,
      unsubscribe,
      onSubmitMessage,
    };
  }

  it("renders levels and elapsed time, restores the cursor and offers raw text before undo", async () => {
    vi.useFakeTimers({
      toFake: [
        "Date",
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ],
    });
    vi.setSystemTime(T0_MS);
    const { a, b, button, field, handlers, stopVoiceCapture, onSubmitMessage } = await render();
    expect(button("Stop recording").disabled).toBe(true);
    act(() => {
      handlers.onValue(ready);
      handlers.onValue({ type: "level", captureId: "a", rms: 1, peak: 1, elapsedMs: 50 });
      vi.advanceTimersByTime(1000);
    });
    expect(a.textContent).toContain("00:01");
    expect(a.querySelectorAll('svg[width="72"] rect')).toHaveLength(24);
    expect(a.querySelector('svg[width="72"] rect:last-child')?.getAttribute("height")).toBe("18");
    const lastBar = () => a.querySelector('svg[width="72"] rect:last-child')?.getAttribute("fill");
    expect(lastBar()).toBe("var(--status-failed)");
    act(() =>
      handlers.onValue({ type: "level", captureId: "a", rms: 0.95, peak: 0.97, elapsedMs: 100 }),
    );
    expect(lastBar()).toBe("var(--accent-brand)");
    expect(b.textContent).toContain("Recording in another pane");
    expect(button("Send message (Enter)").disabled).toBe(false);
    act(() => {
      button("Stop recording", "b").click();
    });
    expect(stopVoiceCapture).toHaveBeenCalledWith({ captureId: "a" });
    act(() => {
      handlers.onValue({
        type: "transcribing",
        captureId: "a",
        durationMs: 1500,
        truncatedByCap: false,
      });
    });
    expect(a.textContent).toContain("Transcribing...");
    act(() => {
      handlers.onValue({ ...completed, cleaned: true, rawText: "здраво" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(field.value).toBe("Say Ћао!");
    expect(field.selectionStart).toBe(7);
    expect(document.activeElement).toBe(field);
    expect(b.querySelector("textarea")!.value).toBe("");
    expect(onSubmitMessage).not.toHaveBeenCalled();
    act(() => findButtonByText(a, "Use raw transcript")!.click());
    expect(field.value).toBe("Say здраво!");
    expect(a.textContent).not.toContain("Use raw transcript");
    act(() => findButtonByText(a, "Undo")!.click());
    expect(field.value).toBe("Say hello!");
  });

  it.each(["Enter", "Ctrl+Enter", "click"])(
    "sends the merged text once after %s during capture",
    async (action) => {
      const { a, b, handlers, button, field, stopVoiceCapture, onSubmitMessage } = await render();
      act(() => {
        handlers.onValue(ready);
        if (action === "click") button("Send message (Enter)").click();
        else
          field.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              ctrlKey: action === "Ctrl+Enter",
              bubbles: true,
            }),
          );
      });
      expect(stopVoiceCapture).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
      expect(a.textContent).toContain("Sending after transcription...");
      expect(b.textContent).not.toContain("Sending after transcription...");
      expect(onSubmitMessage).not.toHaveBeenCalled();
      await act(async () => handlers.onValue(completed));
      expect(onSubmitMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "Say Ћао!", intent: "send" }),
      );
    },
  );

  it("skips cleanup and rechecks uploads before releasing a queued submission", async () => {
    const { a, handlers, button, field, onSubmitMessage } = await render();
    const skipVoiceCleanup = vi.fn().mockResolvedValue({ skipped: true });
    act(() => {
      useCockpitStore.setState({ skipVoiceCleanup });
      handlers.onValue(ready);
      handlers.onValue({ type: "cleaning", captureId: "a", rawText: "Ћао" });
    });
    act(() => {
      button("Send message (Enter)").click();
      findButtonByText(a, "Skip cleanup")!.click();
    });
    expect(skipVoiceCleanup).toHaveBeenCalledExactlyOnceWith({ captureId: "a" });
    act(() =>
      useCockpitStore.setState({
        pendingUploadsByDraftKey: {
          a: [
            {
              status: "uploading",
              name: "image",
              mimeType: "image/png",
              id: "upload",
              file: new File([], "image"),
            },
          ],
        },
      }),
    );
    await act(async () => handlers.onValue(completed));
    expect(onSubmitMessage).not.toHaveBeenCalled();
    expect(field.value).toBe("Say Ћао!");
  });

  it("keeps pending dictation in the original draft without stealing focus after switching panes", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const { b, handlers, field } = await render();
    const other = b.querySelector("textarea")!;
    act(() => {
      handlers.onValue(ready);
      setNativeValue(field, "Keep this");
      other.focus();
      handlers.onValue(completed);
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(document.activeElement).toBe(other);
    expect(field.value).toBe("Keep this Ћао");
    expect(other.value).toBe("");
  });

  it("releases the microphone when the setting is disabled during recording", async () => {
    const { handlers, unsubscribe, cancelVoiceCapture, field } = await render();
    act(() => {
      handlers.onValue(ready);
      useCockpitStore.setState({ settings: { voice: { enabled: false } } as WireServerSettings });
      handlers.onValue(completed);
    });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(cancelVoiceCapture).toHaveBeenCalledWith({ captureId: "a" });
    expect(field.value).toBe("Say hello!");
    expect(container.querySelector('[aria-label="Start recording"]')).toBeNull();
  });

  it("discards a recording from another pane", async () => {
    const { button, handlers, field, cancelVoiceCapture, unsubscribe } = await render();
    act(() => {
      handlers.onValue(ready);
      button("Cancel recording (Esc)", "b").click();
      handlers.onValue(completed);
    });
    expect(cancelVoiceCapture).toHaveBeenCalledWith({ captureId: "a" });
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(field.value).toBe("Say hello!");
    expect(button("Start recording")).not.toBeNull();
  });

  it("offers the Voice settings tab and dismisses capture errors", async () => {
    const { a, b, button, handlers } = await render();
    act(() => {
      handlers.onValue({
        type: "error",
        captureId: null,
        code: "invalid_device",
        message: "Missing microphone",
      });
    });
    expect(a.querySelector('[role="alert"]')?.textContent).toContain("Missing microphone");
    expect(b.textContent).not.toContain("Missing microphone");
    act(() => findButtonByText(a, "Voice settings")!.click());
    expect(useCockpitStore.getState().settingsModalTab).toBe("voice");
    act(() => button("Dismiss error").click());
    expect(button("Start recording")).not.toBeNull();
  });
});
