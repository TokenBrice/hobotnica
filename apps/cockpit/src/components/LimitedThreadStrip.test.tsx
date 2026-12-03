import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitTestRoot } from "../testUtils/cockpitFixtures.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { LimitedThreadStrip } from "./LimitedThreadStrip.tsx";

describe("LimitedThreadStrip", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("shows the reset and the server's offer, refreshes stale offers, and opens provider settings", async () => {
    const target = { instanceId: "backup", model: "model" };
    const getQuotaSwitchOffer = vi
      .fn()
      .mockResolvedValueOnce({
        expectedRunId: "run-1",
        sourceSelection: { instanceId: "source", model: "model" },
        targets: [{ selection: target, quota: "confirmed" }],
      })
      .mockResolvedValueOnce({
        expectedRunId: "run-2",
        sourceSelection: { instanceId: "source", model: "model" },
        targets: [{ selection: { ...target, instanceId: "reserve" }, quota: "unknown" }],
      });
    const switchQuotaAndContinue = vi.fn().mockResolvedValue({ status: "stale-offer" });
    const openSettingsModal = vi.fn();
    useCockpitStore.setState({ getQuotaSwitchOffer, switchQuotaAndContinue, openSettingsModal });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-01T12:00:00.000Z"));
    const button = (label: string) =>
      Array.from(container.querySelectorAll("button")).find((button) =>
        button.textContent?.includes(label),
      )!;
    await act(async () => {
      root.render(<LimitedThreadStrip threadId="thread-1" resetAt="2026-08-01T12:05:00.000Z" />);
    });
    expect(container.textContent).toContain("Limited");
    expect(container.textContent).toContain("Resets in 5m");
    await act(async () => {
      button("Switch & Continue with backup").click();
    });
    expect(switchQuotaAndContinue).toHaveBeenCalledWith({
      commandId: expect.any(String),
      threadId: "thread-1",
      expectedRunId: "run-1",
      target,
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Switch options changed",
    );
    expect(button("Switch & Continue with reserve")).toBeDefined();
    expect(container.textContent).toContain("Quota unknown");
    act(() => button("Providers & Auth").click());
    expect(openSettingsModal).toHaveBeenCalledWith("providers");
  });
});
