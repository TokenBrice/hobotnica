import type {
  WirePullRequestChecks,
  WirePullRequestSummary,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  aggregateOpenChecksState,
  PullRequestPill,
  stateTextColor,
  type PullRequestPillProps,
} from "./PullRequestPill.tsx";
import { formatOpenPullRequestLabel } from "./PullRequestPopover.tsx";

const T0 = "2026-11-27T12:00:00.000Z";

function makePrThread(): PullRequestPillProps["thread"] {
  return {
    projectId: "proj-1",
    updatedAt: T0,
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/hobotnica",
        number: 77,
        url: "https://github.com/acme/hobotnica/pull/77",
        source: "agent",
        linkedAt: T0,
        snapshot: {
          state: "open",
          title: "Split PR popover into lazy chunk",
          headBranch: "feat/lazy-popover",
          baseBranch: "main",
          isDraft: false,
          updatedAt: T0,
          syncedAt: T0,
          checksState: "passing",
        },
        stack: null,
      },
    ],
  };
}

async function flushLazyPopover(): Promise<void> {
  await act(async () => {
    await import("./PullRequestPopover.tsx");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("PullRequestPill lazy popover split and focus restoration", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalStoreState = useCockpitStore.getState();

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.getState().reset();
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

  it("mounts popover lazily only when open and restores focus on Escape and Close button", async () => {
    const summary: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 77,
      title: "Split PR popover into lazy chunk",
      url: "https://github.com/acme/hobotnica/pull/77",
      state: "open",
      isDraft: false,
      headBranch: "feat/lazy-popover",
      baseBranch: "main",
      updatedAt: T0,
      checksState: "passing",
      headSha: "sha-77",
    };
    const checks: WirePullRequestChecks = {
      state: "open",
      checks: [],
    };
    const getPullRequestSummary = vi.fn().mockResolvedValue(summary);
    const getPullRequestChecks = vi.fn().mockResolvedValue(checks);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      prRefreshGeneration: 0,
    });

    act(() => {
      root.render(<PullRequestPill thread={makePrThread()} />);
    });

    // Closed pill does not mount dialog or trigger fetches.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(getPullRequestSummary).not.toHaveBeenCalled();

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #77"]',
    )!;
    expect(trigger).not.toBeNull();

    // Open popover and await lazy chunk + initial fetch.
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Move focus inside the popover, then close via Close button -> focus returns to trigger.
    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close pull request popover"]',
    )!;
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    act(() => {
      closeBtn.click();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open, focus refresh button, close via Escape -> focus returns to trigger without bubbling.
    await act(async () => {
      trigger.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh pull request"]',
    )!;
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);

    const bubbleEscape = vi.fn();
    window.addEventListener("keydown", bubbleEscape);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(bubbleEscape).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
    } finally {
      window.removeEventListener("keydown", bubbleEscape);
    }

    // Re-open, click outside -> closes without stealing focus back to trigger.
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    try {
      await act(async () => {
        trigger.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      outsideButton.focus();
      act(() => {
        outsideButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(outsideButton);
    } finally {
      outsideButton.remove();
    }
  });

  it("enforces expectedHeadSha merge confirmation, resets across PR switch, skips unrelated thread re-fetches, and reflects merged state on the pill", async () => {
    let resolveSummary77: ((value: WirePullRequestSummary) => void) | null = null;
    const summary77: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 77,
      title: "Split PR popover into lazy chunk",
      url: "https://github.com/acme/hobotnica/pull/77",
      state: "open",
      isDraft: false,
      headBranch: "feat/lazy-popover",
      baseBranch: "main",
      updatedAt: T0,
      checksState: "passing",
      headSha: "sha-77-head",
    };
    const summary78: WirePullRequestSummary = {
      ...summary77,
      number: 78,
      title: "Second linked PR",
      url: "https://github.com/acme/hobotnica/pull/78",
      headBranch: "feat/pr-78",
      headSha: "sha-78-head",
    };
    const merged78: WirePullRequestSummary = {
      ...summary78,
      state: "merged",
    };

    const getPullRequestSummary = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<WirePullRequestSummary>((resolve) => {
            resolveSummary77 = resolve;
          }),
      )
      .mockResolvedValueOnce(summary78)
      .mockResolvedValueOnce(merged78);
    const getPullRequestChecks = vi.fn().mockResolvedValue({ state: "open", checks: [] });
    const runPullRequestAction = vi.fn().mockResolvedValue(merged78);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      prRefreshGeneration: 0,
    });

    const makeDualPrThread = (updatedAt: string): PullRequestPillProps["thread"] => ({
      ...makePrThread(),
      updatedAt,
      pullRequests: [
        ...makePrThread().pullRequests!,
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 78,
          url: "https://github.com/acme/hobotnica/pull/78",
          source: "manual",
          linkedAt: T0,
          snapshot: {
            state: "open",
            title: "Second linked PR",
            headBranch: "feat/pr-78",
            baseBranch: "main",
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
          },
          stack: null,
        },
      ],
    });

    act(() => {
      root.render(<PullRequestPill thread={makeDualPrThread(T0)} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #77"]',
    )!;
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();

    // Merge stays disabled until headSha resolves.
    const loadingMergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Loading head SHA"),
    );
    expect(loadingMergeBtn?.disabled).toBe(true);

    await act(async () => {
      resolveSummary77!(summary77);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Unrelated thread updates must NOT re-fetch summary/checks.
    await act(async () => {
      root.render(<PullRequestPill thread={makeDualPrThread("2026-11-27T12:05:00.000Z")} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Arm confirm on #77, switch to #78 -> confirm resets and never merges #78 accidentally.
    const merge77Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    )!;
    act(() => {
      merge77Btn.click();
    });
    expect(container.textContent).toContain("Confirm Squash");

    const pr78Tab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "#78",
    )!;
    await act(async () => {
      pr78Tab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Confirm Squash");
    expect(runPullRequestAction).not.toHaveBeenCalled();

    // Confirm merge on #78 sends exact expectedHeadSha for #78.
    const merge78Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    )!;
    act(() => {
      merge78Btn.click();
    });
    const confirm78Btn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Confirm Squash"),
    )!;
    await act(async () => {
      confirm78Btn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(runPullRequestAction).toHaveBeenCalledWith({
      projectId: "proj-1",
      host: "github.com",
      repository: "acme/hobotnica",
      number: 78,
      action: "merge",
      mergeMethod: "squash",
      expectedHeadSha: "sha-78-head",
      replyWithSummary: true,
    });
  });

  it("uses semantic status tokens, responsive @container/header compaction, and aggregates worst open PR checks", () => {
    expect(stateTextColor("open", false)).toBe("var(--status-success)");
    expect(stateTextColor("open", true)).toBe("var(--ink-muted)");
    expect(stateTextColor("merged", false)).toBe("var(--status-merged)");
    expect(stateTextColor("closed", false)).toBe("var(--status-failed)");

    const multiPrThread: PullRequestPillProps["thread"] = {
      projectId: "proj-1",
      updatedAt: T0,
      pullRequests: [
        {
          ...makePrThread().pullRequests![0]!,
          snapshot: {
            ...makePrThread().pullRequests![0]!.snapshot!,
            checksState: "passing",
          },
        },
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 78,
          url: "https://github.com/acme/hobotnica/pull/78",
          source: "manual",
          linkedAt: T0,
          snapshot: {
            state: "open",
            title: "Pending second PR",
            headBranch: "feat/pr-78",
            baseBranch: "main",
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
            checksState: "failing",
          },
          stack: null,
        },
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 76,
          url: "https://github.com/acme/hobotnica/pull/76",
          source: "manual",
          linkedAt: T0,
          snapshot: {
            state: "merged",
            title: "Already merged PR",
            headBranch: "feat/pr-76",
            baseBranch: "main",
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
            checksState: "failing",
          },
          stack: null,
        },
      ],
    };

    // Failing beats pending and passing; merged PRs are excluded from open check aggregation.
    expect(aggregateOpenChecksState("proj-1", multiPrThread.pullRequests!, null)).toBe("failing");
    expect(
      aggregateOpenChecksState(
        "proj-1",
        [multiPrThread.pullRequests![0]!, multiPrThread.pullRequests![2]!],
        null,
      ),
    ).toBe("passing");

    act(() => {
      root.render(<PullRequestPill thread={multiPrThread} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #77"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("h-7");
    expect(trigger?.className).toContain("rounded-md");
    expect(trigger?.className).not.toContain("border-[var(--hairline-subtle)]");

    const stateSpan = Array.from(trigger!.querySelectorAll("span")).find(
      (span) => span.textContent === "open",
    );
    expect(stateSpan?.className).toContain("hidden");
    expect(stateSpan?.className).toContain("@[520px]/header:inline");

    const countBadge = Array.from(trigger!.querySelectorAll("span")).find(
      (span) => span.textContent === "+2",
    );
    expect(countBadge?.className).toContain("hidden");
    expect(countBadge?.className).toContain("@[520px]/header:inline");

    const checksDot = trigger?.querySelector<HTMLSpanElement>('[aria-label="Checks failing"]');
    expect(checksDot?.style.backgroundColor).toBe("var(--status-failed)");
  });

  it("humanizes PR badges, derives host open label, clamps popover width, and supports segmented merge method toggle", async () => {
    expect(formatOpenPullRequestLabel("https://github.com/acme/hobotnica/pull/77")).toBe(
      "Open on GitHub",
    );
    expect(
      formatOpenPullRequestLabel("https://gitlab.acme.dev/acme/hobotnica/-/merge_requests/9"),
    ).toBe("Open on GitLab");
    expect(formatOpenPullRequestLabel("https://codeberg.org/acme/hobotnica/pulls/4")).toBe(
      "Open PR",
    );
    expect(formatOpenPullRequestLabel("not-a-url")).toBe("Open PR");

    const gitlabSummary: WirePullRequestSummary = {
      provider: "gitlab",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 91,
      title: "Polish popover controls",
      url: "https://gitlab.com/acme/hobotnica/-/merge_requests/91",
      state: "open",
      isDraft: false,
      headBranch: "feat/very-long-head-branch-name-that-truncates",
      baseBranch: "main",
      updatedAt: T0,
      reviewDecision: "changes-requested",
      mergeability: "conflicting",
      checksState: "pending",
      headSha: "sha-91-head",
    };

    const getPullRequestSummary = vi.fn().mockResolvedValue(gitlabSummary);
    const getPullRequestChecks = vi.fn().mockResolvedValue({ state: "open", checks: [] });
    const runPullRequestAction = vi.fn().mockResolvedValue({ ...gitlabSummary, state: "merged" });

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      prRefreshGeneration: 0,
    });

    const gitlabThread: PullRequestPillProps["thread"] = {
      projectId: "proj-1",
      updatedAt: T0,
      pullRequests: [
        {
          host: "gitlab.com",
          repository: "acme/hobotnica",
          number: 91,
          url: gitlabSummary.url,
          source: "agent",
          linkedAt: T0,
          snapshot: {
            state: "open",
            title: gitlabSummary.title,
            headBranch: gitlabSummary.headBranch,
            baseBranch: gitlabSummary.baseBranch,
            isDraft: false,
            updatedAt: T0,
            syncedAt: T0,
            checksState: "pending",
          },
          stack: null,
        },
      ],
    };

    act(() => {
      root.render(<PullRequestPill thread={gitlabThread} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #91"]',
    )!;
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();

    const dialog = container.querySelector<HTMLDivElement>('[role="dialog"]')!;
    expect(dialog.className).toContain("z-[var(--z-popover)]");
    expect(dialog.className).toContain("rounded-[var(--radius-shell)]");
    expect(container.textContent).toContain("Changes requested");
    expect(container.textContent).toContain("Conflicting");
    expect(container.textContent).not.toContain("changes-requested");
    expect(container.textContent).toContain("Open on GitLab");
    expect(container.querySelector("select")).toBeNull();

    // Base branch stays unclipped via shrink-0.
    const baseBranchSpan = Array.from(dialog.querySelectorAll("span")).find(
      (span) => span.textContent === "main",
    );
    expect(baseBranchSpan?.className).toContain("shrink-0");

    // Segmented pill toggle offers Squash / Merge / Rebase (omitting unsupported fast-forward) and dispatches exact mergeMethod.
    expect(dialog.querySelector('button[role="radio"][aria-label="Fast-forward"]')).toBeNull();
    const rebaseRadio = dialog.querySelector<HTMLButtonElement>(
      'button[role="radio"][aria-label="Rebase"]',
    )!;
    expect(rebaseRadio).not.toBeNull();
    expect(rebaseRadio.textContent?.trim()).toBe("Rebase");
    act(() => {
      rebaseRadio.click();
    });
    expect(rebaseRadio.getAttribute("aria-checked")).toBe("true");

    const mergeBtn = Array.from(dialog.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Rebase)"),
    )!;
    act(() => {
      mergeBtn.click();
    });
    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Confirm Rebase"),
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runPullRequestAction).toHaveBeenCalledWith({
      projectId: "proj-1",
      host: "gitlab.com",
      repository: "acme/hobotnica",
      number: 91,
      action: "merge",
      mergeMethod: "rebase",
      expectedHeadSha: "sha-91-head",
      replyWithSummary: true,
    });
  });

  it("supports arrow-key, Home, and End keyboard navigation with roving tabIndex on merge-method radiogroup and hardens checks list overflow", async () => {
    const summary: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 77,
      title: "Keyboard nav PR",
      url: "https://github.com/acme/hobotnica/pull/77",
      state: "open",
      isDraft: false,
      headBranch: "feat/kbd-radio",
      baseBranch: "main",
      updatedAt: T0,
      checksState: "passing",
      headSha: "sha-77-kbd",
    };
    const checks: WirePullRequestChecks = {
      state: "open",
      checks: [
        {
          name: "CI / lint",
          status: "success",
          description: "Passed",
          url: null,
          required: true,
        },
      ],
    };

    useCockpitStore.setState({
      getPullRequestSummary: vi.fn().mockResolvedValue(summary),
      getPullRequestChecks: vi.fn().mockResolvedValue(checks),
      prRefreshGeneration: 0,
    });

    act(() => {
      root.render(<PullRequestPill thread={makePrThread()} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #77"]',
    )!;
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();

    const checksList = container.querySelector("ul")!;
    expect(checksList.className).toContain("overflow-x-hidden");
    expect(checksList.className).toContain("overflow-y-auto");

    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] button[role="radio"]'),
    );
    expect(radios).toHaveLength(3);
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(radios[0]!.tabIndex).toBe(0);
    expect(radios[1]!.tabIndex).toBe(-1);
    expect(radios[2]!.tabIndex).toBe(-1);

    radios[0]!.focus();
    act(() => {
      radios[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(radios[1]!.tabIndex).toBe(0);
    expect(document.activeElement).toBe(radios[1]);

    act(() => {
      radios[1]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[2]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[2]);

    act(() => {
      radios[2]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[0]);

    act(() => {
      radios[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[2]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[2]);

    act(() => {
      radios[2]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);

    act(() => {
      radios[1]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
      );
    });
    expect(radios[2]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[2]);
  });
});
