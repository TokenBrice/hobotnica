import type { WireProviderStatus } from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeProvider, useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";

function makeCodexProvider(overrides: Partial<WireProviderStatus> = {}): WireProviderStatus {
  return makeProvider({
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        shortName: "GPT-5.4",
        isDefault: true,
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-5.4-mini",
        name: "GPT-5.4 Mini",
        shortName: "5.4 Mini",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select",
              role: "reasoning",
              currentValue: "low",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "medium", label: "Medium" },
              ],
            },
          ],
        },
      },
      {
        slug: "gpt-4.1-legacy",
        name: "GPT-4.1 Legacy",
        isCustom: false,
        isLegacy: true,
        capabilities: null,
      },
    ],
    ...overrides,
  });
}

describe("ModelPicker", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view), { currentRoot: () => root });

  it("swallows failed hover prefetch without unhandled rejection and recovers ModelPickerPopover on Retry after a failed open", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 1. Failed hover prefetch produces zero unhandled rejection.
      vi.resetModules();
      vi.doMock("./ModelPickerPopover.tsx", () => {
        throw new Error("Popover prefetch network failure");
      });
      const { ModelPicker: PrefetchIsolatedPicker } = await import("./ModelPicker.tsx");

      act(() => {
        root.render(
          <PrefetchIsolatedPicker
            providers={[makeCodexProvider()]}
            modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          />,
        );
      });

      const hoverTrigger = container.querySelector<HTMLButtonElement>(
        "button[aria-haspopup='dialog']",
      )!;
      await act(async () => {
        hoverTrigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        hoverTrigger.focus();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(unhandledRejections).toHaveLength(0);

      // 2. Failing first open then clicking Retry re-fetches and opens ModelPickerPopover cleanly.
      vi.resetModules();
      let openAttempts = 0;
      vi.doMock("./ModelPickerPopover.tsx", () => ({
        get ModelPickerPopover() {
          openAttempts += 1;
          if (openAttempts === 1) {
            throw new Error("Popover chunk failed on first open");
          }
          return function RecoveredModelPickerPopover() {
            return <div role="dialog">Recovered Model Picker Popover</div>;
          };
        },
      }));
      const { ModelPicker: RetryIsolatedPicker } = await import("./ModelPicker.tsx");

      act(() => {
        root.render(
          <RetryIsolatedPicker
            providers={[makeCodexProvider()]}
            modelSelection={{ instanceId: "codex", model: "gpt-5.4" }}
          />,
        );
      });

      const retryTrigger = container.querySelector<HTMLButtonElement>(
        "button[aria-haspopup='dialog']",
      )!;
      await act(async () => {
        retryTrigger.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(openAttempts).toBe(1);
      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Popover chunk failed on first open");

      const retryBtn = Array.from(alert!.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Retry",
      )!;
      expect(retryBtn).toBeDefined();

      await act(async () => {
        retryBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(openAttempts).toBe(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('[role="dialog"]')?.textContent).toBe(
        "Recovered Model Picker Popover",
      );
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      consoleErrorSpy.mockRestore();
      vi.doUnmock("./ModelPickerPopover.tsx");
      vi.resetModules();
    }
  });
});
