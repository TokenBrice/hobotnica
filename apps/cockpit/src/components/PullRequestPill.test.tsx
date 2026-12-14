import type {
  WirePullRequestChecks,
  WirePullRequestSummary,
  WireThreadPullRequestLink,
  WireThreadPullRequestWatch,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import {
  aggregateOpenChecksState,
  PullRequestPill,
  stateTextColor,
  type PullRequestPillProps,
} from "./PullRequestPill.tsx";
import { formatOpenPullRequestLabel } from "./PullRequestPopover.tsx";
import {
  T0 as FIXTURE_T0,
  T1,
  makeThreadShell,
  useCockpitTestRoot,
} from "../testUtils/cockpitFixtures.ts";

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
  const container = document.body;
  let root: Root;

  useCockpitTestRoot((view) => ({ root } = view));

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

    const anchor = vi
      .spyOn(trigger, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(80, 32, 100, 24));
    // Open popover and await lazy chunk + initial fetch.
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.style.left).toBe("80px");
    expect(dialog.style.top).toBe("62px");
    expect(dialog.className.split(" ")).toContain("fixed");
    const width = vi.spyOn(dialog, "offsetWidth", "get").mockReturnValue(380);
    anchor.mockReturnValue(new DOMRect(window.innerWidth - 62, 40, 50, 26));
    act(() => window.dispatchEvent(new Event("resize")));
    expect(dialog.style.left).toBe(window.innerWidth - 388 + "px");
    expect(dialog.style.top).toBe("72px");
    width.mockRestore();
    anchor.mockRestore();
    act(() => dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(dialog.isConnected).toBe(true);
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
    expect(trigger?.className).toContain("rounded-[var(--radius-control)]");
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

    // The aggregated worst open checks state lights the Checks node of the circuit.
    const checksNode = trigger?.querySelector('[data-circuit-node="checks"]');
    expect(checksNode?.getAttribute("data-state")).toBe("fail");
    expect(trigger?.getAttribute("aria-label")).toContain("Checks failing");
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

describe("PullRequestPill checks and merge confirmation", () => {
  const container = document.body;
  let root: Root;
  useCockpitTestRoot((view) => ({ root } = view), { windowWidth: 1440 });

  it("PullRequestPill loads summary/checks, re-fetches on prRefreshGeneration, requires confirmation before merge with expectedHeadSha, and opens external URLs", async () => {
    const initialSummary: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 42,
      title: "Add cockpit Stage 3 spatial layout",
      url: "https://github.com/acme/hobotnica/pull/42",
      state: "open",
      isDraft: false,
      headBranch: "feat/stage3",
      baseBranch: "main",
      updatedAt: FIXTURE_T0,
      additions: 412,
      deletions: 38,
      changedFiles: 9,
      reviewDecision: "approved",
      checksState: "passing",
      mergeability: "mergeable",
      headSha: "abc123def456",
    };
    const refreshedSummary: WirePullRequestSummary = {
      ...initialSummary,
      title: "Add cockpit Stage 3 spatial layout (updated)",
      headSha: "deadbeef9999",
    };
    const checksPayload: WirePullRequestChecks = {
      state: "open",
      checks: [
        {
          name: "CI / typecheck",
          status: "success",
          description: "Passed in 18s",
          url: "https://github.com/acme/hobotnica/actions/runs/99",
          required: true,
        },
      ],
    };

    const getPullRequestSummary = vi
      .fn()
      .mockResolvedValueOnce(initialSummary)
      .mockResolvedValueOnce(refreshedSummary)
      .mockResolvedValueOnce({ ...refreshedSummary, state: "merged" });
    const getPullRequestChecks = vi.fn().mockResolvedValue(checksPayload);
    const runPullRequestAction = vi
      .fn()
      .mockResolvedValue({ ...refreshedSummary, state: "merged" });
    const openExternal = vi.fn().mockResolvedValue(undefined);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      openExternal,
      prRefreshGeneration: 0,
    });

    const thread = makeThreadShell("thread-pr", {
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 42,
          url: "https://github.com/acme/hobotnica/pull/42",
          source: "agent",
          linkedAt: FIXTURE_T0,
          snapshot: {
            state: "open",
            title: "Add cockpit Stage 3 spatial layout",
            headBranch: "feat/stage3",
            baseBranch: "main",
            isDraft: false,
            updatedAt: FIXTURE_T0,
            syncedAt: FIXTURE_T0,
            checksState: "passing",
          },
          stack: null,
        },
        {
          host: "github.com",
          repository: "acme/hobotnica",
          number: 41,
          url: "https://github.com/acme/hobotnica/pull/41",
          source: "manual",
          linkedAt: FIXTURE_T0,
          snapshot: {
            state: "merged",
            title: "Stage 2 foundation",
            headBranch: "feat/stage2",
            baseBranch: "main",
            isDraft: false,
            updatedAt: FIXTURE_T0,
            syncedAt: FIXTURE_T0,
          },
          stack: null,
        },
      ],
    });

    act(() => {
      root.render(<PullRequestPill thread={thread} />);
    });

    const pillButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #42"]',
    );
    expect(pillButton).not.toBeNull();
    expect(pillButton?.textContent).toContain("#42");
    expect(pillButton?.textContent).toContain("open");
    expect(pillButton?.textContent).toContain("+1");

    await import("./PullRequestPopover.tsx");
    await act(async () => {
      pillButton!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);
    expect(getPullRequestSummary).toHaveBeenCalledWith({
      projectId: "proj-1",
      host: "github.com",
      repository: "acme/hobotnica",
      number: 42,
    });
    expect(getPullRequestChecks).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Add cockpit Stage 3 spatial layout");
    expect(container.textContent).toContain("feat/stage3 -> main");
    expect(container.textContent).toContain("+412");
    expect(container.textContent).toContain("-38");
    expect(container.textContent).toContain("9 files");
    expect(container.textContent).toContain("CI / typecheck");
    expect(container.textContent).toContain("required");

    // Re-fetches automatically when prRefreshGeneration increments while open.
    await act(async () => {
      useCockpitStore.setState({ prRefreshGeneration: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(2);
    expect(getPullRequestChecks).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("(updated)");

    // External URLs open via openExternal.
    const openGitHubBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open on GitHub"),
    );
    const checkLinkBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open check CI / typecheck"]',
    );
    expect(openGitHubBtn).toBeDefined();
    expect(checkLinkBtn).not.toBeNull();

    await act(async () => {
      openGitHubBtn!.click();
      checkLinkBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/hobotnica/pull/42");
    expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/hobotnica/actions/runs/99");

    // First click on Merge asks for confirmation rather than merging immediately.
    const mergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    );
    expect(mergeBtn).toBeDefined();
    act(() => {
      mergeBtn!.click();
    });
    expect(runPullRequestAction).not.toHaveBeenCalled();

    const confirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Confirm Squash"),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(runPullRequestAction).toHaveBeenCalledWith({
      projectId: "proj-1",
      threadId: "thread-pr",
      host: "github.com",
      repository: "acme/hobotnica",
      number: 42,
      action: "merge",
      mergeMethod: "squash",
      expectedHeadSha: "deadbeef9999",
      replyWithSummary: true,
    });
  });

  it("PullRequestPill disables merge until headSha loads, invalidates confirmation across PR switch, avoids re-fetching on unrelated thread updates, and stops Escape cascade", async () => {
    let resolveSummary42: ((value: WirePullRequestSummary) => void) | null = null;
    const summary42: WirePullRequestSummary = {
      provider: "github",
      projectId: "proj-1",
      repository: "acme/hobotnica",
      number: 42,
      title: "PR 42",
      url: "https://github.com/acme/hobotnica/pull/42",
      state: "open",
      isDraft: false,
      headBranch: "feat/pr-42",
      baseBranch: "main",
      updatedAt: FIXTURE_T0,
      checksState: "passing",
      mergeability: "mergeable",
      headSha: "sha-pr-42",
    };
    const summary43: WirePullRequestSummary = {
      ...summary42,
      number: 43,
      title: "PR 43",
      url: "https://github.com/acme/hobotnica/pull/43",
      headBranch: "feat/pr-43",
      headSha: "sha-pr-43",
    };

    const getPullRequestSummary = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<WirePullRequestSummary>((resolve) => {
            resolveSummary42 = resolve;
          }),
      )
      .mockResolvedValueOnce(summary43);
    const getPullRequestChecks = vi.fn().mockResolvedValue({ state: "open", checks: [] });
    const runPullRequestAction = vi.fn().mockResolvedValue(summary42);

    useCockpitStore.setState({
      getPullRequestSummary,
      getPullRequestChecks,
      runPullRequestAction,
      prRefreshGeneration: 0,
    });

    const makePrThread = (updatedAt: string) =>
      makeThreadShell("thread-pr-guard", {
        updatedAt,
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/hobotnica",
            number: 42,
            url: "https://github.com/acme/hobotnica/pull/42",
            source: "agent",
            linkedAt: FIXTURE_T0,
            snapshot: {
              state: "open",
              title: "PR 42",
              headBranch: "feat/pr-42",
              baseBranch: "main",
              isDraft: false,
              updatedAt: FIXTURE_T0,
              syncedAt: FIXTURE_T0,
            },
            stack: null,
          },
          {
            host: "github.com",
            repository: "acme/hobotnica",
            number: 43,
            url: "https://github.com/acme/hobotnica/pull/43",
            source: "agent",
            linkedAt: FIXTURE_T0,
            snapshot: {
              state: "open",
              title: "PR 43",
              headBranch: "feat/pr-43",
              baseBranch: "main",
              isDraft: false,
              updatedAt: FIXTURE_T0,
              syncedAt: FIXTURE_T0,
            },
            stack: null,
          },
        ],
      });

    act(() => {
      root.render(<PullRequestPill thread={makePrThread(FIXTURE_T0)} />);
    });

    const pillButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Pull request #42"]',
    )!;
    await import("./PullRequestPopover.tsx");
    await act(async () => {
      pillButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // While summary / headSha has not loaded yet, Merge is disabled and shows Loading head SHA...
    const loadingMergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Loading head SHA"),
    );
    expect(loadingMergeBtn).toBeDefined();
    expect(loadingMergeBtn?.disabled).toBe(true);
    act(() => {
      loadingMergeBtn!.click();
    });
    expect(runPullRequestAction).not.toHaveBeenCalled();

    // Resolve summary #42 -> Merge unlocks.
    await act(async () => {
      resolveSummary42!(summary42);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Unrelated thread streaming updates (new object + updatedAt) do NOT re-fetch summary/checks.
    await act(async () => {
      root.render(<PullRequestPill thread={makePrThread(T1)} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPullRequestSummary).toHaveBeenCalledTimes(1);

    // Open Confirm on PR #42, then switch to PR #43 -> confirmation MUST reset and NEVER merge #43.
    const mergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Merge (Squash)"),
    )!;
    act(() => {
      mergeBtn.click();
    });
    expect(container.textContent).toContain("Confirm Squash");

    const pr43Tab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "#43",
    )!;
    await act(async () => {
      pr43Tab.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Confirm Squash");
    expect(runPullRequestAction).not.toHaveBeenCalled();

    // Switching to PR #43 when summary lacks headSha disables merge with "Head SHA unavailable".
    getPullRequestSummary.mockResolvedValueOnce({ ...summary43, headSha: undefined });
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh pull request"]',
    )!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const unavailableMergeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Head SHA unavailable"),
    );
    expect(unavailableMergeBtn).toBeDefined();
    expect(unavailableMergeBtn?.disabled).toBe(true);

    // Escape closes ONLY the popover in capture phase and stops propagation to window bubble listeners.
    const bubbleEscapeListener = vi.fn();
    window.addEventListener("keydown", bubbleEscapeListener);
    try {
      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(bubbleEscapeListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", bubbleEscapeListener);
    }
  });
});

describe("PullRequestPill delivery circuit", () => {
  const container = document.body;
  let root: Root;

  useCockpitTestRoot((view) => ({ root } = view));

  const baseLink = makePrThread().pullRequests![0]!;
  const CIRCUIT_THREAD_ID = "thread-pr-circuit";

  function withSnapshot(
    patch: Partial<NonNullable<WireThreadPullRequestLink["snapshot"]>>,
  ): WireThreadPullRequestLink {
    return { ...baseLink, snapshot: { ...baseLink.snapshot!, ...patch } };
  }

  function watch(patch: Partial<WireThreadPullRequestWatch>): WireThreadPullRequestWatch {
    return {
      headSha: "abc",
      startedAt: T0,
      conflicting: false,
      failedChecks: [],
      remarkIds: [],
      passed: false,
      remarksThrough: T0,
      wakes: 0,
      passedChecks: [],
      ...patch,
    };
  }

  function setupSnapshot(
    phase: WireWorktreeSetupSnapshot["phase"],
    checkoutStatus: WireWorktreeSetupSnapshot["stages"][number]["status"],
  ): WireWorktreeSetupSnapshot {
    return {
      threadId: CIRCUIT_THREAD_ID,
      phase,
      startedAt: T0,
      endedAt: null,
      branch: "feat/lazy-popover",
      baseRef: "main",
      worktreePath: "/repo/wt",
      setupScript: null,
      stages: [
        {
          id: "checkout",
          status: checkoutStatus,
          startedAt: T0,
          endedAt: null,
          percent: null,
          detail: null,
          tail: [],
        },
      ],
      error: null,
      sequence: 1,
    };
  }

  function renderCircuit(
    link: WireThreadPullRequestLink,
    options: {
      readonly drift?: boolean;
      readonly setup?: WireWorktreeSetupSnapshot;
    } = {},
  ): { readonly nodes: ReadonlyArray<string>; readonly blocked: string | null } {
    useCockpitStore.setState({
      worktreeSetupByThreadId:
        options.setup === undefined ? {} : { [CIRCUIT_THREAD_ID]: options.setup },
    });
    act(() => {
      root.render(
        <PullRequestPill
          thread={{ ...makePrThread(), id: CIRCUIT_THREAD_ID, pullRequests: [link] }}
          checkoutDrift={options.drift === true}
        />,
      );
    });
    const nodes = Array.from(container.querySelectorAll("[data-circuit-node]")).map(
      (node) => `${node.getAttribute("data-circuit-node")}:${node.getAttribute("data-state")}`,
    );
    const blocked =
      container.querySelector("[data-blocked-stage]")?.getAttribute("data-blocked-stage") ?? null;
    return { nodes, blocked };
  }

  it("derives passing, pending, failing, conflict, rebase, and unknown stages", () => {
    expect(
      renderCircuit(withSnapshot({ reviewDecision: "approved", mergeability: "mergeable" })),
    ).toEqual({
      nodes: ["checkout:pass", "setup:pass", "checks:pass", "review:pass", "merge:pending"],
      blocked: "merge",
    });

    // Unreported checks, no review decision, and unknown mergeability stay distinct from failure.
    expect(renderCircuit(withSnapshot({ checksState: null })).nodes).toEqual([
      "checkout:pass",
      "setup:pass",
      "checks:unknown",
      "review:unknown",
      "merge:unknown",
    ]);

    expect(
      renderCircuit(
        withSnapshot({ checksState: "pending", isDraft: true, mergeability: "conflicting" }),
      ),
    ).toEqual({
      nodes: ["checkout:pass", "setup:pass", "checks:pending", "review:pending", "merge:conflict"],
      blocked: "checks",
    });

    // The PR watch can report failures and rebases ahead of the snapshot.
    expect(
      renderCircuit({
        ...withSnapshot({ reviewDecision: "changes-requested" }),
        watch: watch({ failedChecks: ["ci / test"], rebaseRequired: true }),
      }),
    ).toEqual({
      nodes: ["checkout:pass", "setup:pass", "checks:fail", "review:fail", "merge:conflict"],
      blocked: "checks",
    });
    const trigger = container.querySelector<HTMLButtonElement>("button[aria-haspopup]")!;
    expect(trigger.getAttribute("aria-label")).toBe("Pull request #77 (open), Checks failing");
    expect(trigger.title).toBe(
      "Checkout: on branch ▸ Setup: ready ▸ Checks: failing ▸ Review: changes requested ▸ Merge: rebase required",
    );

    // Checkout drift and worktree setup progress drive the first two nodes.
    expect(renderCircuit(baseLink, { drift: true }).nodes.slice(0, 2)).toEqual([
      "checkout:conflict",
      "setup:pass",
    ]);
    expect(
      renderCircuit(baseLink, { setup: setupSnapshot("running", "running") }).nodes.slice(0, 2),
    ).toEqual(["checkout:pending", "setup:pending"]);
    expect(
      renderCircuit(baseLink, { setup: setupSnapshot("failed", "failed") }).nodes.slice(0, 2),
    ).toEqual(["checkout:fail", "setup:fail"]);

    // Merged PRs light Merge and report no blocked stage; closed ones fail Merge.
    const merged = renderCircuit(withSnapshot({ state: "merged", checksState: null }));
    expect(merged.nodes.at(-1)).toBe("merge:pass");
    expect(merged.blocked).toBe("none");
    expect(renderCircuit(withSnapshot({ state: "closed" })).nodes.at(-1)).toBe("merge:fail");
  });

  it("renders the five-node circuit in the pill and names the blocked stage", async () => {
    useCockpitStore.setState({
      getPullRequestSummary: vi.fn().mockReturnValue(new Promise<never>(() => {})),
      getPullRequestChecks: vi.fn().mockReturnValue(new Promise<never>(() => {})),
      prRefreshGeneration: 0,
    });
    const thread: PullRequestPillProps["thread"] = {
      ...makePrThread(),
      pullRequests: [
        withSnapshot({
          checksState: "passing",
          reviewDecision: "approved",
          mergeability: "conflicting",
        }),
      ],
    };

    act(() => {
      root.render(<PullRequestPill thread={thread} checkoutDrift={false} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Pull request #77"]',
    )!;
    expect(trigger.getAttribute("aria-label")).toBe("Pull request #77 (open), Merge conflicts");
    expect(trigger.title).toBe(
      "Checkout: on branch ▸ Setup: ready ▸ Checks: passing ▸ Review: approved ▸ Merge: conflicts",
    );
    const nodes = Array.from(trigger.querySelectorAll("[data-circuit-node]"));
    expect(nodes.map((node) => node.getAttribute("data-circuit-node"))).toEqual([
      "checkout",
      "setup",
      "checks",
      "review",
      "merge",
    ]);
    expect(nodes.map((node) => node.getAttribute("data-state"))).toEqual([
      "pass",
      "pass",
      "pass",
      "pass",
      "conflict",
    ]);
    // Conflicts render as a diamond so the state never depends on hue alone.
    expect(nodes[4]?.tagName.toLowerCase()).toBe("path");
    expect(
      container.querySelector("[data-blocked-stage]")?.getAttribute("data-blocked-stage"),
    ).toBe("merge");

    act(() => {
      root.render(<PullRequestPill thread={thread} checkoutDrift={true} />);
    });
    expect(trigger.getAttribute("aria-label")).toBe("Pull request #77 (open), Checkout drifted");
    expect(
      container.querySelector("[data-blocked-stage]")?.getAttribute("data-blocked-stage"),
    ).toBe("checkout");

    // Clicking the circuit opens the existing PR popover.
    await act(async () => {
      trigger.click();
    });
    await flushLazyPopover();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
