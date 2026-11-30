import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ModelPickerPopover } from "./ModelPickerPopover.tsx";

describe("ModelPickerPopover", () => {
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

  it("shows Grok in the rail and lets users browse, search, and select its models", () => {
    const grok: WireProviderStatus = {
      instanceId: "grok",
      driver: "grok",
      displayName: "Grok",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-27T12:00:00.000Z",
      models: [
        { slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null },
        { slug: "grok-4.5", name: "Grok 4.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const onSelectModel = vi.fn();
    act(() => {
      root.render(
        <ModelPickerPopover
          providers={[grok]}
          modelSelection={null}
          interactionMode="default"
          align="left"
          placement="bottom"
          onSelectModel={onSelectModel}
          onClose={vi.fn()}
        />,
      );
    });

    const tab = container.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Grok"]');
    expect(tab).not.toBeNull();
    act(() => tab!.click());
    const model47 = 'button[title="Grok 4.7 (grok-4.7)"]';
    const model45 = 'button[title="Grok 4.5 (grok-4.5)"]';
    expect(container.querySelector(model47)).not.toBeNull();
    expect(container.querySelector(model45)).not.toBeNull();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        search,
        "grok-4.5",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(model47)).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>(model45)!.click());
    expect(onSelectModel).toHaveBeenCalledWith({ instanceId: "grok", model: "grok-4.5" });
  });
});
