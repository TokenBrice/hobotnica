import type {
  WireChatAttachment,
  WireOrchestrationV2Run,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireProviderStatus,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialShellState } from "../state/shellReducer.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { AuthGate } from "./AuthGate.tsx";
import { AuthTokenForm } from "./AuthTokenForm.tsx";
import { Composer, type ComposerSubmitPayload } from "./Composer.tsx";
import { HtmlRenderFrame } from "./HtmlRenderFrame.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { NewThreadDraft } from "./NewThreadDraft.tsx";
import { QueueTray } from "./QueueTray.tsx";
import { WorktreeSetupStrip } from "./WorktreeSetupStrip.tsx";
import {
  makeClaudeProvider,
  makeRunningTurn,
  makeActiveRun,
  useCockpitTestRoot,
  makeProjection,
  makeThreadShell,
} from "../testUtils/cockpitFixtures.ts";

const T0 = "2026-11-27T10:00:00.000Z";
const T1 = "2026-11-27T10:02:00.000Z";

function makeClaudeProviderWithUsageLimits(): WireProviderStatus {
  const { shortName: _shortName, ...opus } = makeClaudeProvider().models[0]!;
  return makeClaudeProvider({
    models: [opus],
    slashCommands: [{ name: "review", description: "Review code changes" }],
    usageLimits: {
      checkedAt: T0,
      windows: [
        {
          id: "5h",
          kind: "session",
          label: "5h session",
          usedPercent: 88,
          resetsAt: "2026-11-27T12:00:00.000Z",
        },
      ],
    },
  });
}

function makeBaseProjection(): WireOrchestrationV2ThreadProjection {
  return makeProjection("thread-1", {}, { title: "Cockpit Test", branch: "main" });
}

// The tray mounts only the selected card until a person opens "Show all".
function showAllNeedsYouCards(container: HTMLElement): void {
  const toggle = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Show all",
  );
  if (toggle) act(() => toggle.click());
}

function setNativeInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("cockpit core MVP components", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it("HtmlRenderFrame enforces opaque sandbox, clamps fileName <= 255, and always gates open-link behind explicit parent-origin confirmation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T0));
    const mintAssetUrl = vi.fn().mockResolvedValue({
      relativeUrl: "/api/assets/tok-html/chart.html",
      expiresAt: 1_900_000_000_000,
    });
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const onOpenImage = vi.fn();
    const onForwardedShortcut = vi.fn();

    useCockpitStore.setState({ mintAssetUrl, openExternal });

    const longTitle = `Latency Chart ${"x".repeat(320)}`;
    await act(async () => {
      root.render(
        <HtmlRenderFrame
          meta={{ attachmentId: "att-html-1", title: longTitle, height: 300 }}
          onOpenImage={onOpenImage}
          onForwardedShortcut={onForwardedShortcut}
        />,
      );
      await Promise.resolve();
    });

    expect(mintAssetUrl).toHaveBeenCalledTimes(1);
    const mintedFileName = mintAssetUrl.mock.calls[0]?.[0]?.resource?.fileName as string;
    expect(mintedFileName.length).toBeLessThanOrEqual(255);
    expect(mintedFileName.endsWith(".html")).toBe(true);

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe?.getAttribute("src")).toContain(
      "/api/assets/tok-html/chart.html#hobotnica-theme=",
    );
    expect(iframe?.getAttribute("src")).toContain("&hobotnica-contain-scroll");
    expect(iframe?.getAttribute("src")).toMatch(/&t3-theme=.+&t3-contain-scroll$/);

    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe!, "contentWindow", {
      value: fakeFrameWindow,
      configurable: true,
    });
    act(() => {
      iframe!.dispatchEvent(new Event("load"));
    });
    expect(postMessageSpy.mock.calls.map(([message]) => message.method)).toEqual([
      "ui/notifications/host-context-changed",
      "t3/notifications/shortcuts",
      "hobotnica/notifications/shortcuts",
    ]);

    // Foreign event.source must be ignored completely.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: {} as Window,
          data: {
            jsonrpc: "2.0",
            id: "forged",
            method: "ui/open-link",
            params: { url: "https://evil.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();

    // Unprompted open-link without interaction must NOT auto-open; it shows the parent confirmation bar.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "unprompted-1",
            method: "ui/open-link",
            params: { url: "https://unprompted.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Render wants to open");
    expect(container.textContent).toContain("https://unprompted.example");

    const confirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open link"),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledWith("https://unprompted.example");
    openExternal.mockClear();

    // Hovering over the wrapper or iframe (pointerenter / mouseenter) must NEVER authorize auto-open.
    act(() => {
      container.firstElementChild?.dispatchEvent(new Event("pointerenter", { bubbles: true }));
      container.firstElementChild?.dispatchEvent(new Event("mouseenter", { bubbles: true }));
      iframe!.dispatchEvent(new Event("pointerenter", { bubbles: true }));
      iframe!.dispatchEvent(new Event("mouseenter", { bubbles: true }));
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "hover-link-1",
            method: "ui/open-link",
            params: { url: "https://hover-blocked.example" },
          },
        }),
      );
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("https://hover-blocked.example");

    const dismissBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss link request"]',
    );
    expect(dismissBtn).not.toBeNull();
    act(() => {
      dismissBtn!.click();
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("https://hover-blocked.example");

    // Unfocused iframe posting keydown must be ignored.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "k",
              code: "KeyK",
              altKey: false,
              ctrlKey: true,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
    });
    expect(onForwardedShortcut).not.toHaveBeenCalled();

    // Even after iframe focus + window blur (self-satisfiable via iframe window.focus()), ui/open-link MUST STILL require clicking the parent confirmation button!
    postMessageSpy.mockClear();
    vi.spyOn(document, "activeElement", "get").mockReturnValue(iframe!);
    act(() => {
      iframe!.dispatchEvent(new Event("focus", { bubbles: false }));
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            id: "link-1",
            method: "ui/open-link",
            params: { url: "https://hobotnica.dev" },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "ui/notifications/size-changed",
            params: { height: 520 },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/open-image",
            params: { src: "https://evil.example/track.png", name: "Blocked" },
          },
        }),
      );
      // Advance past the 16ms pre-parse open-image frame gate before sending the valid image.
      vi.advanceTimersByTime(20);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/open-image",
            params: { src: "/api/assets/tok-img/chart.png", name: "Chart" },
          },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "u",
              code: "KeyU",
              altKey: true,
              ctrlKey: false,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
      // Immediate second keydown within 150ms throttle window is dropped.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWindow,
          data: {
            jsonrpc: "2.0",
            method: "hobotnica/notifications/keydown",
            params: {
              key: "k",
              code: "KeyK",
              altKey: false,
              ctrlKey: true,
              metaKey: false,
              shiftKey: false,
            },
          },
        }),
      );
    });

    expect(openExternal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("https://hobotnica.dev");
    expect(postMessageSpy).toHaveBeenCalledWith(
      {
        jsonrpc: "2.0",
        id: "link-1",
        error: { code: -32000, message: "User confirmation required" },
      },
      "*",
    );

    // Explicit click on parent-origin "Open link" opens the URL.
    const focusedConfirmBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Open link"),
    );
    expect(focusedConfirmBtn).toBeDefined();
    await act(async () => {
      focusedConfirmBtn!.click();
      await Promise.resolve();
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith("https://hobotnica.dev");

    expect(iframe?.style.height).toBe("520px");
    expect(onOpenImage).toHaveBeenCalledTimes(1);
    expect(onOpenImage).toHaveBeenCalledWith(
      [{ src: "/api/assets/tok-img/chart.png", name: "Chart" }],
      0,
    );
    expect(onForwardedShortcut).toHaveBeenCalledTimes(1);
    expect(onForwardedShortcut).toHaveBeenCalledWith(
      expect.objectContaining({ code: "KeyU", altKey: true }),
    );
  });

  it("NeedsYouTray submits ask_question answers and multi-field request_secret with new-password autocomplete and no localStorage writes", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
    const answerSecretRequest = vi.fn().mockResolvedValue(undefined);

    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      runtimeRequests: [
        {
          id: "req-q-1",
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-q-1",
          type: "user_input_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Choose DB",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-q-1",
          questions: [
            {
              id: "db",
              header: "Database",
              question: "Which engine?",
              initialAnswer: "sqlite",
              options: [
                {
                  label: "SQLite",
                  value: "sqlite",
                  description: "Embedded",
                  preview: "statev2.sqlite",
                },
                { label: "Postgres", value: "pg", description: "Server" },
              ],
            },
          ],
        },
        {
          id: "item-sec-1",
          type: "secret_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-2",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "waiting",
          title: "Registry Login",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          label: "Registry Credentials",
          reason: "Needed to pull private package",
          secretStatus: "pending",
          fields: [
            { name: "email", label: "Email", secret: false },
            { name: "token", label: "API Token", secret: true },
          ],
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      dispatchCommand,
      answerSecretRequest,
    });

    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });
    showAllNeedsYouCards(container);

    expect(container.textContent).toContain("Needs You");
    expect(container.textContent).toContain("statev2.sqlite");

    const emailInput = container.querySelector<HTMLInputElement>("#secret-item-sec-1-email");
    const tokenInput = container.querySelector<HTMLInputElement>("#secret-item-sec-1-token");
    expect(emailInput?.type).toBe("text");
    expect(emailInput?.getAttribute("autocomplete")).toBe("off");
    expect(tokenInput?.type).toBe("password");
    expect(tokenInput?.getAttribute("autocomplete")).toBe("new-password");

    const forms = Array.from(container.querySelectorAll("form"));
    expect(forms.length).toBe(2);

    await act(async () => {
      forms[0]!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-1",
        requestId: "req-q-1",
        answers: { db: "sqlite" },
      }),
    );

    await act(async () => {
      setNativeInputValue(emailInput!, "ops@hobotnica.dev");
      setNativeInputValue(tokenInput!, "super-secret-value-999");
      forms[1]!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(answerSecretRequest).toHaveBeenCalledWith({
      threadId: "thread-1",
      turnItemId: "item-sec-1",
      answer: {
        type: "save",
        values: {
          email: "ops@hobotnica.dev",
          token: "super-secret-value-999",
        },
      },
    });
    expect(JSON.stringify(localStorage)).not.toContain("super-secret-value-999");
  });

  it("NeedsYouTray sends approval feedback only on decline, surfaces dispatch errors, emits [] for optional multi-select message mode, handles missing items, and surfaces child subagent requests", async () => {
    const dispatchCommand = vi
      .fn()
      .mockResolvedValueOnce({ sequence: 1 })
      .mockRejectedValueOnce(new Error("Server rejected approval"))
      .mockResolvedValueOnce({ sequence: 2 })
      .mockResolvedValueOnce({ sequence: 3 });

    const childDetails = Promise.withResolvers<void>();
    const getTurnItem = vi.fn().mockImplementation(async (targetThreadId: string) => {
      if (targetThreadId === "thread-child-1") {
        await childDetails.promise;
        return {
          item: {
            id: "turn-item:runtime-request:req-child-1",
            type: "approval_request",
            threadId: "thread-child-1",
            runId: "run-child-1",
            nodeId: "node-child-1",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: "Run child deploy check",
            startedAt: T0,
            completedAt: null,
            updatedAt: T0,
            requestId: "req-child-1",
            requestKind: "command",
            prompt: "vp test run",
          },
        };
      }
      return { item: null };
    });

    const childThread: WireOrchestrationV2ThreadShell = makeThreadShell("thread-child-1", {
      title: "Worker A",
      createdBy: "agent",
      creationSource: "provider",
      runtimeMode: "approval-required",
      branch: "main",
      latestRunId: "run-child-1",
      activeRunId: "run-child-1",
      status: "waiting",
      pendingRuntimeRequest: {
        id: "req-child-1",
        kind: "command",
        createdAt: T0,
      },
      itemCount: 1,
      visibleItemCount: 1,
      lineage: {
        parentThreadId: "thread-1",
        relationshipToParent: "subagent",
        rootThreadId: "thread-1",
      },
    });

    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      runtimeRequests: [
        {
          id: "req-app-1",
          nodeId: "node-app",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: "sess-1",
            supportsFeedback: true,
          },
          createdAt: T0,
          resolvedAt: null,
        },
        {
          id: "req-msg-q",
          nodeId: "node-q",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: T0,
          resolvedAt: null,
        },
        {
          id: "req-missing-q",
          nodeId: "node-missing",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-app-1",
          type: "approval_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-app",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Run rm -rf build",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-app-1",
          requestKind: "command",
          prompt: "rm -rf build",
        },
        {
          id: "item-msg-q",
          type: "user_input_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-q",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "waiting",
          title: "Optional extras",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-msg-q",
          responseMode: "message",
          questions: [
            {
              id: "extras",
              header: "Extras",
              question: "Select optional plugins",
              required: false,
              multiSelect: true,
              options: [{ label: "Metrics", value: "metrics", description: "Emit metrics" }],
            },
          ],
        },
      ],
    };

    const rootThread: WireOrchestrationV2ThreadShell = {
      ...childThread,
      createdBy: "user",
      creationSource: "web",
      id: "thread-1",
      title: "Root thread",
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: "thread-1",
      },
      pendingRuntimeRequest: null,
      status: "running",
    };

    const shell = {
      ...createInitialShellState(),
      threadsById: { "thread-1": rootThread, "thread-child-1": childThread },
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      shell,
      dispatchCommand,
      getTurnItem,
    });

    await act(async () => {
      root.render(<NeedsYouTray threadId="thread-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    showAllNeedsYouCards(container);

    for (const updatedAt of ["2026-11-27T10:01:00.000Z", "2026-11-27T10:02:00.000Z"]) {
      await act(async () => {
        useCockpitStore.setState((state) => ({
          activeThread: { ...state.activeThread, projection: { ...projection, updatedAt } },
        }));
      });
    }
    await act(async () => {
      childDetails.resolve();
    });
    expect(
      getTurnItem.mock.calls.filter(([targetThreadId]) => targetThreadId === "thread-child-1"),
    ).toHaveLength(1);

    // Missing question details must settle cleanly to unavailable + Retry (never spin forever).
    expect(container.textContent).toContain("Request details unavailable");
    // Child subagent pending request renders with Subagent badge and fetched details!
    expect(container.textContent).toContain("Subagent · Worker A");
    expect(container.textContent).toContain("Run child deploy check");
    expect(getTurnItem).toHaveBeenCalledWith(
      "thread-child-1",
      "turn-item:runtime-request:req-child-1",
    );

    // Type feedback on approval card, click Approve -> feedback MUST NOT be included!
    const feedbackInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Approval feedback"]',
    )!;
    expect(feedbackInput.placeholder).toBe("Optional decline reason...");
    act(() => {
      setNativeInputValue(feedbackInput, "Too risky");
    });

    const allButtons = Array.from(container.querySelectorAll("button"));
    const approveButtons = allButtons.filter((btn) => btn.textContent === "Approve");
    const denyButtons = allButtons.filter((btn) => btn.textContent === "Deny");

    await act(async () => {
      approveButtons[0]!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-1",
        requestId: "req-app-1",
        decision: "accept",
      }),
    );
    expect(dispatchCommand.mock.calls[0]?.[0]).not.toHaveProperty("feedback");

    // Click Deny -> feedback IS included, and rejected dispatch renders visible alert inside card!
    await act(async () => {
      denyButtons[0]!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-1",
        requestId: "req-app-1",
        decision: "decline",
        feedback: "Too risky",
      }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Server rejected approval",
    );

    // Optional multi-select in message mode emits [] when nothing is selected!
    const questionForm = container.querySelector("form")!;
    await act(async () => {
      questionForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-1",
        requestId: "req-msg-q",
        answers: { extras: [] },
      }),
    );

    // Approving child subagent card dispatches to child threadId!
    await act(async () => {
      approveButtons[1]!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        type: "runtime-request.respond",
        threadId: "thread-child-1",
        requestId: "req-child-1",
        decision: "accept",
      }),
    );
  });

  it("QueueTray renders held-queue banner and dispatches resume and promote-to-steer", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 3 });
    const active = makeRunningTurn({
      ...makeActiveRun("thread-1", "run-active"),
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    });
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      ...active,
      runs: [
        ...active.runs,
        {
          id: "run-queued-1",
          threadId: "thread-1",
          ordinal: 2,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-2",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 0,
          queueHeld: true,
          requestedAt: T0,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        {
          id: "msg-2",
          threadId: "thread-1",
          runId: "run-queued-1",
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Follow up on tests",
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      dispatchCommand,
    });

    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });

    expect(container.textContent).toContain("Queue paused");
    expect(container.textContent).toContain("Follow up on tests");

    const resumeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Resume Queue"),
    );
    const steerBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Promote queued message to steer"]',
    );

    await act(async () => {
      resumeBtn?.click();
      steerBtn?.click();
      await Promise.resolve();
    });

    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "queue.resume", threadId: "thread-1" }),
    );
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "queued-message.promote-to-steer",
        threadId: "thread-1",
        queuedRunId: "run-queued-1",
        targetRunId: "run-active",
      }),
    );

    for (const constraints of [{ freshContext: true }, { outputSchema: { type: "object" } }]) {
      act(() =>
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: {
              ...projection,
              runs: [...active.runs, { ...projection.runs[1]!, ...constraints }],
            },
          },
        })),
      );
      expect(container.querySelector('[aria-label="Promote queued message to steer"]')).toBeNull();
      expect(container.querySelector('[aria-label="Start queued message now"]')).toBeNull();
    }
  });

  it("QueueTray ignores Escape during IME composition and closes inline editor on plain Escape", () => {
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeBaseProjection(),
      runs: [
        {
          id: "run-queued-ime",
          threadId: "thread-1",
          ordinal: 1,
          providerInstanceId: "claudeAgent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          providerThreadId: null,
          userMessageId: "msg-ime",
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          queuePosition: 0,
          queueHeld: false,
          requestedAt: T0,
          startedAt: null,
          completedAt: null,
          contextHandoffId: null,
        },
      ],
      messages: [
        {
          id: "msg-ime",
          threadId: "thread-1",
          runId: "run-queued-ime",
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Queued prompt",
          attachments: [],
          streaming: false,
          createdAt: T0,
          updatedAt: T0,
        },
      ],
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
    });

    act(() => {
      root.render(<QueueTray threadId="thread-1" />);
    });

    const editBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit queued message"]',
    );
    expect(editBtn).not.toBeNull();
    act(() => {
      editBtn!.click();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit queued prompt"]',
    );
    expect(textarea).not.toBeNull();

    // IME composing Escape must not close the inline editor.
    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).not.toBeNull();

    // Legacy WebKitGTK/Chromium IME keyCode 229 must also keep the inline editor open.
    act(() => {
      const legacyImeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      Object.defineProperty(legacyImeEvent, "keyCode", { value: 229 });
      textarea!.dispatchEvent(legacyImeEvent);
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).not.toBeNull();

    // Plain Escape closes the inline editor.
    act(() => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: false, bubbles: true }),
      );
    });
    expect(container.querySelector('textarea[aria-label="Edit queued prompt"]')).toBeNull();
  });

  it("Composer resets non-sticky ultrathink after sending, routes Enter vs Ctrl+Enter, and avoids draft clobbering during upload/send", async () => {
    let resolveSubmit: (() => void) | null = null;
    const onSubmitMessage = vi
      .fn<(payload: ComposerSubmitPayload) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSubmit = resolve;
          }),
      );
    const onChangeModelSelection = vi.fn();
    const onChangeInteractionMode = vi.fn();
    const textareaRef = createRef<HTMLTextAreaElement>();

    let resolveUpload: ((attachment: WireChatAttachment) => void) | null = null;
    const uploadAttachment = vi.fn(
      () =>
        new Promise<WireChatAttachment>((resolve) => {
          resolveUpload = resolve;
        }),
    );

    useCockpitStore.setState({
      providers: [makeClaudeProviderWithUsageLimits()],
      uploadAttachment,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeProjection(
          "thread-1",
          makeRunningTurn({
            ...makeActiveRun("thread-1", "run-live"),
            providerInstanceId: "claudeAgent",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          }),
        ),
      },
      draftsByThreadId: { "thread-1": { text: "", attachments: [], ultrathink: true } },
    });

    act(() => {
      root.render(
        <Composer
          draftKey="thread-1"
          threadId="thread-1"
          providers={[makeClaudeProviderWithUsageLimits()]}
          modelSelection={{ instanceId: "claudeAgent", model: "claude-opus-4-6" }}
          interactionMode="default"
          hasActiveRun={true}
          textareaRef={textareaRef}
          onChangeModelSelection={onChangeModelSelection}
          onChangeInteractionMode={onChangeInteractionMode}
          onSubmitMessage={onSubmitMessage}
        />,
      );
    });

    const ultrathinkBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Ultrathink"),
    );
    expect(ultrathinkBtn).toBeDefined();
    expect(ultrathinkBtn?.getAttribute("aria-pressed")).toBe("true");
    act(() => {
      ultrathinkBtn!.click();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.ultrathink).toBe(false);
    act(() => {
      useCockpitStore
        .getState()
        .updateThreadDraft("thread-1", (prev) => ({ ...prev, ultrathink: true }));
    });
    expect(
      Array.from(container.querySelectorAll("button"))
        .find((btn) => btn.textContent?.includes("Ultrathink"))
        ?.getAttribute("aria-pressed"),
    ).toBe("true");

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      setNativeInputValue(textarea, "Steer with deep reasoning");
    });

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });

    expect(onSubmitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Steer with deep reasoning",
        intent: "steer",
        modelSelection: expect.objectContaining({
          options: expect.arrayContaining([{ id: "effort", value: "ultrathink" }]),
        }),
      }),
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]).toBeUndefined();

    // Plain Enter while active run exists routes to queue.
    act(() => {
      setNativeInputValue(textarea, "Queue next check");
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(onSubmitMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "Queue next check",
        intent: "queue",
      }),
    );

    // Upload race: start upload, type text while upload is in flight, resolve upload -> text stays intact!
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const mockFile = new File(["png"], "shot.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [mockFile], configurable: true });
    act(() => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    act(() => {
      setNativeInputValue(textarea, "Typed while uploading");
    });
    await act(async () => {
      resolveUpload!({
        type: "image",
        id: "att-shot-1",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      });
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "Typed while uploading",
    );
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.attachments).toHaveLength(1);

    // Send race: submit, type new text while submit promise is in flight -> newly typed text is preserved!
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    act(() => {
      setNativeInputValue(textarea, "Next follow-up typed mid-send");
    });
    await act(async () => {
      resolveSubmit!();
      await Promise.resolve();
    });
    expect(useCockpitStore.getState().draftsByThreadId["thread-1"]?.text).toBe(
      "Next follow-up typed mid-send",
    );
  });

  it("retains the failed parallel setup output until dismissed and clears dismissal on a new setup", () => {
    const render = (startedAt: string, status: "failed" | "done" | "skipped") => {
      const snapshot: WireWorktreeSetupSnapshot = {
        threadId: "thread-wt",
        phase: "done",
        startedAt,
        endedAt: T1,
        branch: "feature",
        baseRef: "main",
        worktreePath: "/worktree",
        setupScript:
          status === "skipped"
            ? null
            : { name: "Install", command: "vp i", terminalId: "setup-deps" },
        stages: [
          {
            id: "setup-script",
            status,
            startedAt,
            endedAt: T1,
            percent: null,
            detail: status === "failed" ? "exited with 1" : null,
            tail: ["install error"],
          },
          {
            id: "agent",
            status: "done",
            startedAt,
            endedAt: T1,
            percent: null,
            detail: null,
            tail: [],
          },
        ],
        error: null,
        sequence: 10,
      };
      act(() =>
        root.render(
          <WorktreeSetupStrip
            snapshot={snapshot}
            threadId={snapshot.threadId}
            retryableRun={null}
          />,
        ),
      );
    };
    render(T0, "failed");
    expect(container.textContent).toContain("Install exited with 1");
    expect(container.textContent).not.toContain("Worktree ready");
    expect(container.textContent).not.toContain("Retry setup");
    expect(container.querySelector("pre")?.textContent).toContain("install error");
    const logs = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(logs.textContent).toContain("setup-deps");
    act(() => logs.click());
    expect(container.querySelector("pre")).toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Dismiss worktree setup notice"]')!
        .click(),
    );
    render(T0, "failed");
    expect(container.textContent).toBe("");
    render(T1, "failed");
    expect(container.textContent).toContain("install error");
    render(T1, "done");
    expect(container.textContent).toBe("");
    render(T1, "skipped");
    expect(container.textContent).toBe("");
  });

  it("WorktreeSetupStrip awaits prepared-run.retry before subscribing with ignoreTerminalBefore", async () => {
    const order: string[] = [];
    let resolveDispatch: (() => void) | null = null;
    const dispatchCommand = vi.fn(
      () =>
        new Promise<{ readonly sequence: number }>((resolve) => {
          order.push("dispatch:start");
          resolveDispatch = () => {
            order.push("dispatch:done");
            resolve({ sequence: 5 });
          };
        }),
    );
    const subscribeWorktreeSetup = vi.fn(() => {
      order.push("subscribe");
    });

    useCockpitStore.setState({ dispatchCommand, subscribeWorktreeSetup });

    const snapshot: WireWorktreeSetupSnapshot = {
      threadId: "thread-wt-1",
      phase: "failed",
      startedAt: T0,
      endedAt: T1,
      branch: "feat/retry",
      baseRef: "origin/main",
      worktreePath: null,
      setupScript: null,
      stages: [
        {
          id: "checkout",
          status: "failed",
          startedAt: T0,
          endedAt: T1,
          percent: null,
          detail: "checkout failed",
          tail: ["boom"],
        },
      ],
      error: "git worktree failed",
      sequence: 2,
    };

    const retryableRun: WireOrchestrationV2Run = {
      id: "run-wt-1",
      threadId: "thread-wt-1",
      ordinal: 1,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      providerThreadId: null,
      userMessageId: "msg-wt-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "failed",
      requestedAt: T0,
      startedAt: T0,
      completedAt: T1,
      contextHandoffId: null,
    };

    act(() => {
      root.render(
        <WorktreeSetupStrip
          threadId="thread-wt-1"
          snapshot={snapshot}
          retryableRun={retryableRun}
        />,
      );
    });

    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry setup"),
    )!;
    act(() => {
      retryBtn.click();
    });

    // Must not subscribe until dispatch resolves!
    expect(subscribeWorktreeSetup).not.toHaveBeenCalled();

    await act(async () => {
      resolveDispatch!();
      await Promise.resolve();
    });

    expect(order).toEqual(["dispatch:start", "dispatch:done", "subscribe"]);
    expect(subscribeWorktreeSetup).toHaveBeenCalledWith("thread-wt-1", {
      ignoreTerminalBefore: T1,
    });
  });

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

  it("NewThreadDraft sets loadingRefs while listVcsRefs is pending and clears it in finally", async () => {
    let resolveRefs:
      | ((value: {
          readonly refs: ReadonlyArray<never>;
          readonly isRepo: boolean;
          readonly hasPrimaryRemote: boolean;
          readonly nextCursor: number | null;
          readonly totalCount: number;
        }) => void)
      | null = null;
    const listVcsRefs = vi.fn(
      () =>
        new Promise<{
          readonly refs: ReadonlyArray<never>;
          readonly isRepo: boolean;
          readonly hasPrimaryRemote: boolean;
          readonly nextCursor: number | null;
          readonly totalCount: number;
        }>((resolve) => {
          resolveRefs = resolve;
        }),
    );
    const textareaRef = createRef<HTMLTextAreaElement>();

    const shell = {
      ...createInitialShellState(),
      projectsById: {
        "proj-1": {
          id: "proj-1",
          title: "Hobotnica",
          workspaceRoot: "/workspace/hobotnica",
          defaultModelSelection: null,
          scripts: [],
          createdAt: T0,
          updatedAt: T0,
        },
      },
    };

    useCockpitStore.setState({ shell, listVcsRefs });

    act(() => {
      root.render(<NewThreadDraft preferredProjectId="proj-1" composerTextareaRef={textareaRef} />);
    });

    const workspaceBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Project root"),
    )!;
    act(() => {
      workspaceBtn.click();
    });

    const newWorktreeBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("New worktree"),
    )!;
    act(() => {
      newWorktreeBtn.click();
    });

    expect(container.textContent).toContain("(loading...)");

    await act(async () => {
      resolveRefs!({
        refs: [],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 0,
      });
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("(loading...)");
  });

  it("gives AuthGate and AuthTokenForm vertical scroll containers for zoomed viewports and re-measures Composer fallback textarea height on ResizeObserver width changes", async () => {
    useCockpitStore.setState({
      authStatus: "unknown",
      initialize: vi.fn().mockResolvedValue(null),
    });
    act(() => {
      root.render(
        <AuthGate>
          <div>App</div>
        </AuthGate>,
      );
    });
    const unknownScroller = container.firstElementChild as HTMLElement;
    expect(unknownScroller.className).toContain("overflow-y-auto");
    expect(unknownScroller.className).toContain("overflow-x-hidden");
    expect(unknownScroller.firstElementChild?.className).toContain("min-h-full");

    act(() => {
      root.render(<AuthTokenForm />);
    });
    const formScroller = container.firstElementChild as HTMLElement;
    expect(formScroller.className).toContain("overflow-y-auto");
    expect(formScroller.className).toContain("overflow-x-hidden");
    expect(formScroller.firstElementChild?.className).toContain("min-h-full");

    // Composer fallback path observes textarea ResizeObserver width changes and re-measures scrollHeight when field-sizing: content is unsupported.
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalCssSupports = globalThis.CSS?.supports;
    let observerCallback: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnectSpy();
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    });
    if (globalThis.CSS) {
      globalThis.CSS.supports = () => false;
    }
    vi.resetModules();
    try {
      const [{ Composer: FallbackComposer }, { useCockpitStore: isolatedStore }] =
        await Promise.all([import("./Composer.tsx"), import("../state/cockpitStore.ts")]);
      const textareaRef = createRef<HTMLTextAreaElement>();
      isolatedStore.setState({
        draftsByThreadId: {
          "thread-resize": { text: "Line one\nLine two", attachments: [], updatedAtMs: 1 },
        },
      });
      act(() => {
        root.render(
          <FallbackComposer
            draftKey="thread-resize"
            threadId="thread-resize"
            providers={[]}
            modelSelection={null}
            interactionMode="default"
            hasActiveRun={false}
            textareaRef={textareaRef}
            onChangeModelSelection={vi.fn()}
            onSubmitMessage={vi.fn().mockResolvedValue(undefined)}
          />,
        );
      });
      const textarea = textareaRef.current!;
      let width = 400;
      let scrollHeight = 64;
      Object.defineProperty(textarea, "clientWidth", {
        configurable: true,
        get: () => width,
      });
      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        get: () => scrollHeight,
      });

      width = 280;
      scrollHeight = 112;
      act(() => {
        observerCallback?.([], {} as ResizeObserver);
      });
      expect(textarea.style.height).toBe("112px");

      act(() => {
        root.render(<div />);
      });
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (globalThis.CSS && originalCssSupports) {
        globalThis.CSS.supports = originalCssSupports;
      }
      Object.defineProperty(globalThis, "ResizeObserver", {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
      vi.resetModules();
    }
  });
});
