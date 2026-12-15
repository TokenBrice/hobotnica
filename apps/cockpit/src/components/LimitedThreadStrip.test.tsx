import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import {
  makeActiveRun,
  makeCodexProjection,
  makeProvider,
  makeRunningTurn,
  T0,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { LimitedThreadStrip } from "./LimitedThreadStrip.tsx";

describe("LimitedThreadStrip", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  afterEach(() => act(() => void setLanguage("en")));

  it("offers same-instance resume only for the latest root quota failure, even after a cancelled queue entry", async () => {
    const threadId = "thread-limited";
    const failed = {
      ...makeActiveRun(threadId, "limited"),
      status: "failed" as const,
      completedAt: T0,
    };
    const turn = makeRunningTurn(failed, { supportsNativeResume: true });
    const error = {
      id: "limit",
      type: "error" as const,
      runId: failed.id,
      threadId,
      nodeId: failed.rootNodeId,
      status: "failed" as const,
      ordinal: 1,
      startedAt: T0,
      updatedAt: T0,
      completedAt: T0,
      title: null,
      providerThreadId: null,
      providerTurnId: null,
      parentItemId: null,
      nativeItemRef: null,
      failure: { class: "usage_limit" as const, message: "Limited", code: null, retryable: null },
    };
    const other = {
      ...error,
      id: "other",
      ordinal: 2,
      failure: { ...error.failure, class: "unknown" as const },
    };
    const projection = makeCodexProjection(threadId, {
      ...turn,
      runs: [
        ...turn.runs,
        { ...failed, id: "cancelled", status: "cancelled", ordinal: 2, startedAt: null },
      ],
      turnItems: [error, { ...other, nodeId: "child" }],
    });
    const activeThread = { ...useCockpitStore.getState().activeThread, threadId, projection };
    const resumeStoppedRun = vi.fn();
    useCockpitStore.setState({
      activeThread,
      providers: [makeProvider()],
      getQuotaSwitchOffer: vi.fn().mockResolvedValue(null),
      resumeStoppedRun,
    });
    await act(async () => {
      root.render(<LimitedThreadStrip threadId={threadId} resetAt={null} />);
    });
    const resume = () =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Resume",
      );
    act(() => resume()!.click());
    expect(resumeStoppedRun).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, sourceRunId: failed.id }),
    );
    act(() =>
      useCockpitStore.setState({
        activeThread: { ...activeThread, projection: { ...projection, turnItems: [other, error] } },
      }),
    );
    expect(resume()).toBeUndefined();
  });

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

  it("switches its quota copy to Serbian while mounted and keeps provider labels and feedback live", async () => {
    const switchQuotaAndContinue = vi.fn().mockRejectedValue(new Error("offline"));
    useCockpitStore.setState({
      getQuotaSwitchOffer: vi.fn().mockResolvedValue({
        expectedRunId: "run-3",
        sourceSelection: { instanceId: "source", model: "opus" },
        targets: [{ selection: { instanceId: "alpha", model: "m1" }, quota: "unknown" }],
      }),
      switchQuotaAndContinue,
    });
    await act(async () => {
      root.render(<LimitedThreadStrip threadId="thread-3" resetAt={null} />);
    });

    await act(() => setLanguage("sr-Cyrl"));
    const strip = container.querySelector('[aria-label="Ограничење квоте нити"]')!;
    expect(strip.querySelector('[data-state="exhausted"]')?.textContent).toBe(
      "Исцрпљеноsource · opus",
    );
    expect(strip.querySelector('[data-quota="unknown"]')?.textContent).toContain(
      "Доступне резерве",
    );
    const target = strip.querySelector<HTMLButtonElement>(".hud-failover-switch")!;
    expect(target.textContent).toBe("Пребаци и настави са alpha · m1Квота непозната");
    await act(async () => target.click());
    expect(switchQuotaAndContinue).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRunId: "run-3",
        target: { instanceId: "alpha", model: "m1" },
      }),
    );
    expect(strip.querySelector('[role="status"]')?.textContent).toBe(
      "Пребацивање провајдера није успело. Покушајте поново.",
    );

    await act(() => setLanguage("en"));
    expect(strip.querySelector('[role="status"]')?.textContent).toBe(
      "Could not switch providers. Try again.",
    );
  });
});
