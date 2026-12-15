import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { AuthGate } from "./AuthGate.tsx";

describe("AuthGate", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("AuthGate renders Retry connection button when unauthenticated with lastError", async () => {
    const initialize = vi.fn().mockRejectedValue(new Error("Failed to fetch"));
    useCockpitStore.setState({
      authStatus: "unauthenticated",
      lastError: "Failed to fetch",
      initialize,
    });

    await act(async () => {
      root.render(
        <AuthGate>
          <div>Authed Workspace</div>
        </AuthGate>,
      );
      await import("./AuthTokenForm.tsx");
    });

    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry connection"),
    );
    expect(retryBtn).toBeDefined();

    initialize.mockClear();
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });
    expect(initialize).toHaveBeenCalledTimes(1);
  });
});
