import type {
  WireOrchestrationV2DynamicToolTurnItem,
  WireVerifyGateResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { App } from "../App.tsx";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { CommandRow } from "./CommandRow.tsx";

const T0 = "2026-11-29T10:00:00.000Z";
const TREE = "a".repeat(40);
const COMMIT = "b".repeat(40);
const HEAD = "c".repeat(40);
const HASH = "d".repeat(64);

const greenResult: WireVerifyGateResult = {
  gate: "check",
  definitionHash: HASH,
  passed: true,
  verifiedGreen: true,
  exitCode: 0,
  durationMs: 4_200,
  treeOid: TREE,
  submoduleOids: { "vendor/lib": { commitOid: COMMIT, treeOid: TREE } },
  commitOid: COMMIT,
  headSha: HEAD,
  scopeId: null,
  runId: "run-1",
  tailOutput: "All checks passed",
  consecutiveFailures: 0,
  maxConsecutiveFailures: 3,
};

function makeItem(verifyGate: WireVerifyGateResult): WireOrchestrationV2DynamicToolTurnItem {
  return {
    id: "item-gate",
    type: "dynamic_tool",
    threadId: "thread-1",
    runId: "run-1",
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    toolName: "mcp__hobotnica__hobotnica_verify_gate",
    input: { gate: verifyGate.gate },
    verifyGate,
  };
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

describe("verification gate timeline item", () => {
  const originalStoreState = useCockpitStore.getState();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
      writable: true,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.setState(originalStoreState, true);
    useCockpitStore.getState().reset();
    localStorage.clear();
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

  function renderRow(result: WireVerifyGateResult) {
    act(() => {
      root.render(<CommandRow threadId="thread-1" item={makeItem(result)} onOpenImage={vi.fn()} />);
    });
  }

  it("copies the owning thread and verification item as a receipt reference", async () => {
    const writeText = vi.fn(async () => undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      renderRow(greenResult);
      await act(async () => {
        findButton(container, "Copy receipt reference")!.click();
      });
      expect(writeText).toHaveBeenCalledWith(
        JSON.stringify({ threadId: "thread-1", itemId: "item-gate" }),
      );
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("badges a verified green run with metadata, output and the read-only diff entry point", () => {
    renderRow(greenResult);
    const card = container.querySelector('[data-verify-gate="check"]')!;
    expect(card.querySelector("[data-verify-status]")?.textContent).toBe("Verified green");
    expect(card.textContent).toContain("4.2s");
    expect(card.textContent).toContain(`def ${HASH.slice(0, 12)}`);
    expect(card.textContent).toContain(`tree ${TREE.slice(0, 12)}`);
    expect(card.textContent).toContain("1 submodule");
    expect(card.textContent).not.toContain("All checks passed");
    act(() => {
      findButton(card, "Output")!.click();
    });
    expect(card.textContent).toContain("All checks passed");
    expect(findButton(card, "Inspect diff since last green")).toBeDefined();
  });

  it("marks a pass without a trustworthy snapshot as unverified and explains why", () => {
    renderRow({
      ...greenResult,
      verifiedGreen: false,
      verificationReason: "workspace_mutated_during_gate",
    });
    const card = container.querySelector('[data-verify-gate="check"]')!;
    expect(card.querySelector("[data-verify-status]")?.textContent).toBe("Passed (unverified)");
    expect(card.textContent).toContain("Workspace changed while the gate ran");
    expect(findButton(card, "Inspect diff since last green")).toBeUndefined();
  });

  it("shows a failure with exit code and the consecutive failure budget", () => {
    renderRow({
      ...greenResult,
      passed: false,
      verifiedGreen: false,
      verificationReason: "command_failed",
      exitCode: 2,
      treeOid: null,
      consecutiveFailures: 2,
      maxConsecutiveFailures: 3,
    });
    const card = container.querySelector('[data-verify-gate="check"]')!;
    expect(card.querySelector("[data-verify-status]")?.textContent).toBe("Failed");
    expect(card.textContent).toContain("exit 2 · 2/3 consecutive failures");
    expect(findButton(card, "Inspect diff since last green")).toBeUndefined();
  });

  it("opens the read-only diff, renders truncation, offers no rollback, and closes on Escape", async () => {
    const fetchVerifyGateDiff = vi.fn().mockResolvedValue({
      diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      truncated: true,
      treeOid: TREE,
      headSha: HEAD,
      changedFiles: ["src/a.ts"],
    });
    useCockpitStore.setState({
      authStatus: "authenticated",
      connectionState: "connected",
      initialize: vi.fn().mockResolvedValue({ authenticated: true }),
      fetchVerifyGateDiff,
      shell: { ...createInitialShellState(), synchronized: true },
      activeThreadId: null,
    });
    await Promise.all([
      import("./VerifyGateDiffModal.tsx"),
      import("./UnifiedDiffView.tsx"),
      import("./NewThreadDraft.tsx"),
    ]);
    await act(async () => {
      root.render(<App />);
      await vi.dynamicImportSettled();
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const rowRoot = createRoot(host);
    act(() => {
      rowRoot.render(
        <CommandRow threadId="thread-1" item={makeItem(greenResult)} onOpenImage={vi.fn()} />,
      );
    });
    await act(async () => {
      findButton(host, "Inspect diff since last green")!.click();
      await vi.dynamicImportSettled();
    });
    expect(fetchVerifyGateDiff).toHaveBeenCalledWith({
      threadId: "thread-1",
      treeOid: TREE,
      baseCommitOid: COMMIT,
      resultId: makeItem(greenResult).id,
    });

    const dialog = () =>
      container.querySelector('[role="dialog"][aria-label="Diff since last green: check"]');
    await vi.waitFor(async () => {
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(dialog()?.textContent).toContain("src/a.ts");
    });
    expect(dialog()!.textContent).toContain("Diff truncated");
    expect(dialog()!.textContent).toContain(HEAD);
    expect(dialog()!.textContent).toContain("+new");
    const labels = Array.from(dialog()!.querySelectorAll("button"), (button) =>
      `${button.textContent ?? ""} ${button.getAttribute("aria-label") ?? ""}`.toLowerCase(),
    );
    for (const forbidden of ["rollback", "roll back", "revert", "restore", "reset", "checkout"]) {
      expect(labels.some((label) => label.includes(forbidden))).toBe(false);
    }

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(dialog()).toBeNull();
    expect(useCockpitStore.getState().verifyGateDiffTarget).toBeNull();

    act(() => {
      rowRoot.unmount();
    });
    host.remove();
  });

  it("requires two steps to restore an eligible verification receipt", async () => {
    const { VerifyGateDiffModal } = await import("./VerifyGateDiffModal.tsx");
    const resultId = makeItem(greenResult).id;
    const applyCheckpoint = vi.fn().mockResolvedValue({ requestId: "restore", sequence: 1 });
    useCockpitStore.setState({
      applyCheckpoint,
      fetchVerifyGateDiff: vi.fn().mockResolvedValue({
        diff: "",
        truncated: false,
        treeOid: TREE,
        headSha: HEAD,
        changedFiles: [],
        restoreResultId: resultId,
      }),
    });
    await act(async () => {
      root.render(
        <VerifyGateDiffModal
          target={{ threadId: "thread-1", gate: "check", treeOid: TREE, resultId }}
        />,
      );
    });
    act(() => findButton(container, "Restore last verified green")!.click());
    expect(applyCheckpoint).not.toHaveBeenCalled();
    expect(container.textContent).toContain("populated submodules");
    expect(container.textContent).toContain("later non-ignored untracked files");
    expect(container.textContent).toContain("recorded HEAD");
    act(() => findButton(container, "Cancel")!.click());
    expect(useCockpitStore.getState().verifyGateConfirming).toBe(false);
    act(() => findButton(container, "Restore last verified green")!.click());
    await act(async () => findButton(container, "Confirm restore")!.click());
    expect(applyCheckpoint).toHaveBeenCalledOnce();
    expect(applyCheckpoint).toHaveBeenCalledWith({
      threadId: "thread-1",
      commandId: expect.any(String),
      operation: { type: "restore_green", expectedResultId: resultId },
    });
  });

  it("shows the server error when the diff cannot be read", async () => {
    const { VerifyGateDiffModal } = await import("./VerifyGateDiffModal.tsx");
    useCockpitStore.setState({
      fetchVerifyGateDiff: vi
        .fn()
        .mockRejectedValue(new Error("This thread has no matching verified green snapshot.")),
    });
    await act(async () => {
      root.render(
        <VerifyGateDiffModal target={{ threadId: "thread-1", gate: "check", treeOid: TREE }} />,
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "This thread has no matching verified green snapshot.",
    );
  });
});
