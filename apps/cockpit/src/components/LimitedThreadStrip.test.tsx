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
  it("routes the exhausted source to confirmed and fallback targets with one-click switches", async () => {
    const getQuotaSwitchOffer = vi.fn().mockResolvedValue({
      expectedRunId: "run-9",
      sourceSelection: { instanceId: "source", model: "opus" },
      targets: [
        { selection: { instanceId: "alpha", model: "m1" }, quota: "confirmed" },
        { selection: { instanceId: "beta", model: "m2" }, quota: "unknown" },
        { selection: { instanceId: "gamma", model: "m3" }, quota: "confirmed" },
      ],
    });
    const switchQuotaAndContinue = vi.fn().mockResolvedValue({ status: "accepted" });
    useCockpitStore.setState({ getQuotaSwitchOffer, switchQuotaAndContinue });
    await act(async () => {
      root.render(<LimitedThreadStrip threadId="thread-9" resetAt={null} />);
    });

    const route = container.querySelector<HTMLElement>('[data-failover-route="true"]')!;
    expect(route.querySelector('[data-state="exhausted"]')?.textContent).toBe(
      "Exhaustedsource · opus",
    );
    expect(container.querySelector("select")).toBeNull();
    const groups = Array.from(route.querySelectorAll<HTMLElement>(".hud-failover-group")).map(
      (group) => [
        group.dataset.quota,
        group.querySelector(".hud-failover-key")?.textContent,
        Array.from(group.querySelectorAll("button"), (button) => button.textContent),
      ],
    );
    expect(groups).toEqual([
      [
        "confirmed",
        "Confirmed",
        ["Switch & Continue with alpha · m1", "Switch & Continue with gamma · m3"],
      ],
      ["unknown", "Available fallbacks", ["Switch & Continue with beta · m2Quota unknown"]],
    ]);

    await act(async () => {
      route.querySelectorAll<HTMLButtonElement>(".hud-failover-switch")[1]!.click();
    });
    expect(switchQuotaAndContinue).toHaveBeenCalledWith({
      commandId: expect.any(String),
      threadId: "thread-9",
      expectedRunId: "run-9",
      target: { instanceId: "gamma", model: "m3" },
    });
  });
});
