import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { setNativeValue, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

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
      name: "Claude Opus 4.6 with an unusually long marketing name",
      shortName: "Opus 4.6 with an unusually long marketing name",
      isDefault: true,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

function pane(
  threadId: string,
  recipient: string,
  onSubmitMessage: (payload: ComposerSubmitPayload) => Promise<void>,
) {
  return (
    <div data-pane={threadId}>
      <Composer
        recipient={recipient}
        draftKey={threadId}
        threadId={threadId}
        providers={[provider]}
        modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
        runtimeMode="auto"
        interactionMode="default"
        hasActiveRun={false}
        textareaRef={createRef<HTMLTextAreaElement>()}
        onChangeModelSelection={vi.fn()}
        onChangeRuntimeMode={vi.fn()}
        onChangeInteractionMode={vi.fn()}
        onSubmitMessage={onSubmitMessage}
      />
    </div>
  );
}

describe("Composer in mixed panes", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  function renderTwo() {
    const submitA = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    const submitB = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValue(undefined);
    useCockpitStore.setState({ providers: [provider] });
    act(() => {
      root.render(
        <>
          {pane("thread-a", "To 01 / Hobotnica / Orbit", submitA)}
          {pane("thread-b", "To 02 / Arcade / Scores", submitB)}
        </>,
      );
    });
    const textarea = (id: string) =>
      container.querySelector<HTMLTextAreaElement>(`[data-pane="${id}"] textarea`)!;
    return { submitA, submitB, textarea };
  }

  it("names each pane's destination with a unique id the draft input is described by", () => {
    const { textarea } = renderTwo();
    const a = textarea("thread-a");
    const b = textarea("thread-b");
    const aRecipient = a.getAttribute("aria-describedby")!;
    const bRecipient = b.getAttribute("aria-describedby")!;
    expect(aRecipient).not.toBe(bRecipient);
    expect(document.getElementById(aRecipient)?.textContent).toBe("To 01 / Hobotnica / Orbit");
    expect(document.getElementById(bRecipient)?.textContent).toBe("To 02 / Arcade / Scores");

    // Default access stays readable as text, not only as a shield glyph.
    const perm = container.querySelector<HTMLButtonElement>(
      '[data-pane="thread-a"] button[aria-label="Permissions: Auto"]',
    )!;
    expect(perm.getAttribute("data-permissions-compact")).toBe("true");
    expect(perm.textContent).toBe("Auto");

    // A long model name keeps a full tooltip while the chip truncates.
    const model = container.querySelector<HTMLButtonElement>(
      '[data-pane="thread-b"] [data-chip="mdl"] [data-model-trigger]',
    )!;
    expect(model.getAttribute("title")).toBe("Opus 4.6 with an unusually long marketing name");
  });

  it("routes the slash menu, active option and Enter to the pane that owns the caret", () => {
    const { submitA, submitB, textarea } = renderTwo();
    const a = textarea("thread-a");
    const b = textarea("thread-b");
    act(() => setNativeValue(a, "/"));

    const menuId = a.getAttribute("aria-controls")!;
    const menu = document.getElementById(menuId)!;
    expect(menu.getAttribute("role")).toBe("listbox");
    expect(container.querySelector('[data-pane="thread-a"]')!.contains(menu)).toBe(true);
    expect(b.getAttribute("aria-controls")).toBeNull();
    expect(container.querySelectorAll('[role="listbox"]')).toHaveLength(1);

    const firstActive = a.getAttribute("aria-activedescendant")!;
    expect(document.getElementById(firstActive)?.getAttribute("aria-selected")).toBe("true");
    act(() => {
      a.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const nextActive = a.getAttribute("aria-activedescendant")!;
    expect(nextActive).not.toBe(firstActive);
    expect(document.getElementById(nextActive)?.getAttribute("aria-selected")).toBe("true");

    act(() => setNativeValue(b, "ship pane b"));
    act(() => {
      b.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(submitB).toHaveBeenCalledTimes(1);
    expect(submitB.mock.calls[0]![0]).toMatchObject({ text: "ship pane b", intent: "send" });
    expect(submitA).not.toHaveBeenCalled();
    expect(a.value).toBe("/");
  });

  it("does not send on an IME commit Enter", () => {
    const { submitA, textarea } = renderTwo();
    const a = textarea("thread-a");
    act(() => setNativeValue(a, "かな"));
    act(() => {
      a.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
    });
    expect(submitA).not.toHaveBeenCalled();
  });

  it("keeps the permissions menu open while an IME composition consumes Escape", () => {
    renderTwo();
    const perm = container.querySelector<HTMLButtonElement>(
      '[data-pane="thread-a"] button[aria-label="Permissions: Auto"]',
    )!;
    act(() => perm.click());
    expect(perm.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true }));
    });
    expect(perm.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(perm.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(perm);
  });
});
