import type {
  WireChatFileAttachment,
  WireOrchestrationV2ApprovalRequestTurnItem,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireDelegatedTaskPause,
  WireOrchestrationV2Subagent,
  WireRunLedgerRollup,
  WireSubagentTelemetryEntry,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Activity, act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import { useCockpitStore } from "../state/cockpitStore.ts";
import { runSessionTeardown } from "../state/store/sessionTeardown.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CockpitRpcError } from "../wire/rpcClient.ts";
import { CommandRow } from "./CommandRow.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { Timeline } from "./Timeline.tsx";
import { deriveAttentionInbox } from "../state/attentionInbox.ts";
import {
  groupFleetAgentsByWave,
  hasPausedDelegatedTask,
  selectPausedTaskParentThreadIds,
  selectThreadFleet,
} from "../state/fleetReducer.ts";
import {
  createInitialShellState,
  selectChildPendingOperatorActionsForRoot,
  selectFlatNavThreads,
  selectGlobalNeedsYouCount,
} from "../state/shellReducer.ts";
import { describeAgentStatus } from "../state/subagentFormat.ts";
import { trayCardKey } from "../state/approvalResolution.ts";
import { DelegationWaveCard } from "./DelegationWaveCard.tsx";
import { FleetRail } from "./FleetRail.tsx";
import { LiveChildInspector } from "./LiveChildInspector.tsx";
import { PausedTaskContinue } from "./PausedTaskContinue.tsx";
import {
  PARENT_THREAD_ID,
  PARENT_WAVE_ID,
  T0 as FIXTURE_T0,
  T0_MS,
  findButton,
  flushMicrotasks,
  makeLaunchShell,
  makeProject,
  makeThreadShell,
  makeParentProjection,
  makePause,
  makePausedTelemetry,
  makeRepoProject,
  makeSeatTelemetry,
  setNativeValue,
  useCockpitTestRoot,
  makeProjection,
} from "../testUtils/cockpitFixtures.ts";
import { resetCockpitSingletonStateForTest } from "../testUtils/testResetHooks.ts";

const T0 = "2026-11-27T10:00:00.000Z";

function makeQuestionProjection(
  questions: Extract<WireOrchestrationV2TurnItem, { type: "user_input_request" }>["questions"],
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    "thread-1",
    {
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
          title: "Pick a rollout",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-q-1",
          questions,
        },
      ],
    },
    { title: "Needs You Test", runtimeMode: "auto", branch: "main" },
  );
}

describe("NeedsYouTray question box", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  it.each([false, true])(
    "submits direct secret values and declines without a secret provider option (%s)",
    async (multiple) => {
      const question = makeQuestionProjection([]);
      const threadId = question.thread.id;
      const original = question.turnItems[0];
      if (original?.type !== "user_input_request") throw new Error("Expected a question fixture");
      const item = {
        ...original,
        type: "secret_request",
        label: "Credentials",
        reason: "Sign in to staging.",
        secretStatus: "pending",
        ...(multiple
          ? {
              fields: [
                { name: "login", label: "Login" },
                { name: "token", label: "Token" },
              ],
            }
          : {}),
      } satisfies WireOrchestrationV2SecretRequestTurnItem;
      const answerSecretRequest = vi.fn(async () => undefined);
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          synchronized: true,
          threadId,
          projection: { ...question, runtimeRequests: [], turnItems: [item] },
        },
        answerSecretRequest,
      });
      act(() => root.render(<NeedsYouTray threadId={threadId} />));
      const button = (label: string) =>
        [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
      const fill = (input: HTMLInputElement, value: string) =>
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
            input,
            value,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      expect(button("Use secret provider")).toBeUndefined();
      expect(container.querySelector("select")).toBeNull();
      expect(button("Submit")?.disabled).toBe(true);
      const literalInputs = [
        ...container.querySelectorAll<HTMLInputElement>('input[type="password"]'),
      ];
      expect(literalInputs).toHaveLength(multiple ? 2 : 1);
      literalInputs.forEach((input, index) => fill(input, `literal-${index}`));
      await act(async () => button("Submit")!.click());
      expect(answerSecretRequest).toHaveBeenLastCalledWith({
        threadId,
        turnItemId: item.id,
        answer: multiple
          ? { type: "save", values: { login: "literal-0", token: "literal-1" } }
          : { type: "save", secret: "literal-0" },
      });
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
      await act(async () => button("Decline")!.click());
      expect(answerSecretRequest).toHaveBeenLastCalledWith({
        threadId,
        turnItemId: item.id,
        answer: { type: "decline" },
      });
    },
  );

  it("waits for the targeted paused task and focuses its card by subagent ID", () => {
    const projection = makeQuestionProjection([]);
    const threadId = projection.thread.id;
    useCockpitStore.setState({
      activeThreadId: threadId,
      activeThread: { ...createInitialActiveThreadState(), threadId, projection },
    });
    act(() => root.render(<NeedsYouTray threadId={threadId} />));
    act(() => useCockpitStore.getState().requestFocusNeedsYou({ pausedSubagentId: "sub-1" }));
    expect(useCockpitStore.getState().consumedFocusNeedsYouNonce).toBe(0);
    expect(document.activeElement?.hasAttribute("data-needs-you-card")).toBe(false);

    act(() =>
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          projection: {
            ...projection,
            subagents: [
              {
                id: "sub-1",
                threadId,
                parentNodeId: "node-1",
                runId: "run-1",
                origin: "app_owned",
                createdBy: "user",
                driver: "codex",
                providerInstanceId: "codex",
                providerThreadId: null,
                childThreadId: "child",
                nativeTaskRef: null,
                prompt: "Check the rollout",
                title: "Rollout worker",
                model: "gpt-6.2-sol",
                status: "waiting",
                result: null,
                startedAt: T0,
                completedAt: null,
                updatedAt: T0,
                workState: "paused",
                pause: {
                  sourceRunId: "child-run-id",
                  reason: "turn_limit",
                  partialSummary: "Rollout checked",
                  requiredNativeSessionId: "session-1",
                  canContinueInSession: true,
                  remainingContinuations: 2,
                },
              },
            ],
          },
        },
      })),
    );
    const pausedCard = container
      .querySelector('[data-paused-task="sub-1"]')
      ?.closest("[data-needs-you-card]");
    expect(pausedCard).toBe(document.activeElement);
    expect(pausedCard?.getAttribute("data-request-id")).toBe("child-run-id");
    expect(useCockpitStore.getState().consumedFocusNeedsYouNonce).toBe(1);
  });

  it("gives long questions a viewport-adaptive scroll budget and lets the tray shrink before the timeline", () => {
    const longQuestion = Array.from(
      { length: 12 },
      (_, index) => `Line ${index + 1}: describe the rollout constraint in detail.`,
    ).join("\n");
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeQuestionProjection([
          {
            id: "rollout",
            header: "Rollout",
            question: longQuestion,
            options: [
              { label: "Canary", value: "canary", description: "Ship to 5% first" },
              { label: "Full", value: "full", description: "Ship to everyone" },
            ],
          },
        ]),
      },
    });

    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });

    const tray = container.querySelector<HTMLElement>(
      'section[aria-label="Needs You action tray"]',
    )!;
    expect(tray).not.toBeNull();
    expect(tray.className).toContain("min-h-0");
    expect(tray.className).toContain("shrink");
    expect(tray.className).not.toContain("shrink-0");

    const card = container.querySelector<HTMLElement>('[data-needs-you-card="true"]')!;
    const scrollBox = card.parentElement!;
    expect(scrollBox.className).toContain("max-h-[clamp(224px,52vh,580px)]");
    expect(scrollBox.className).toContain("min-h-0");
    expect(scrollBox.className).toContain("overflow-y-auto");
    expect(container.innerHTML).not.toContain("max-h-[224px]");
    expect(container.innerHTML).not.toContain("max-h-[244px]");
    expect(container.textContent).toContain("Line 12: describe the rollout constraint in detail.");
  });

  it("bounds mounted cards and detail fetches in a 60-request burst and keeps typed feedback", async () => {
    const single = makeQuestionProjection([]);
    const request = single.runtimeRequests[0]!;
    const indexes = Array.from({ length: 60 }, (_, index) => index);
    const getTurnItem = vi.fn().mockResolvedValue({ item: null });
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      getTurnItem,
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: {
          ...single,
          turnItems: [],
          runtimeRequests: indexes.map((index) => ({
            ...request,
            id: `req-burst-${index}`,
            kind: "command" as const,
            responseCapability: {
              type: "live" as const,
              providerSessionId: "sess-1",
              supportsFeedback: true,
            },
          })),
        },
      },
    });
    await act(async () => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });

    const cards = () => container.querySelectorAll('[data-needs-you-card="true"]');
    const button = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (candidate) =>
          candidate.textContent === label || candidate.getAttribute("aria-label") === label,
      )!;
    const feedback = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="Approval feedback"]')!;
    expect(cards()).toHaveLength(1);
    expect(getTurnItem).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("1 of 60");

    act(() => {
      setNativeValue(feedback(), "Too broad");
    });
    await act(async () => button("Next pending action").click());
    expect(container.textContent).toContain("2 of 60");
    expect(cards()).toHaveLength(1);
    expect(feedback().value).toBe("");
    expect(getTurnItem).toHaveBeenCalledTimes(2);
    await act(async () => button("Previous pending action").click());
    expect(cards()).toHaveLength(1);
    expect(feedback().value).toBe("Too broad");
    expect(getTurnItem).toHaveBeenCalledTimes(2);

    await act(async () => button("Show all").click());
    expect(cards()).toHaveLength(10);
    expect(getTurnItem).toHaveBeenCalledTimes(10);
    expect(container.textContent).toContain("Page 1 of 6");
    await act(async () => button("Next page").click());
    expect(cards()).toHaveLength(10);
    expect(getTurnItem).toHaveBeenCalledTimes(20);
    expect(container.textContent).toContain("Page 2 of 6");
    await act(async () => button("Previous page").click());
    expect(getTurnItem).toHaveBeenCalledTimes(20);

    await act(async () => button("Single").click());
    expect(cards()).toHaveLength(1);
    expect(feedback().value).toBe("Too broad");
  });

  it("keeps the tray header and action tablist rigid so answer controls stay reachable under the timeline at 450px", () => {
    const single = makeQuestionProjection([
      {
        id: "rollout",
        header: "Rollout",
        question: "Which rollout?",
        options: [
          { label: "Canary", value: "canary", description: "Ship to 5% first" },
          { label: "Full", value: "full", description: "Ship to everyone" },
        ],
      },
    ]);
    const request = single.runtimeRequests[0]!;
    const item = single.turnItems[0] as Extract<
      WireOrchestrationV2TurnItem,
      { type: "user_input_request" }
    >;
    const projection: WireOrchestrationV2ThreadProjection = {
      ...single,
      runtimeRequests: [request, { ...request, id: "req-q-2" }],
      turnItems: [item, { ...item, id: "item-q-2", ordinal: 2, requestId: "req-q-2" }],
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
    });

    act(() => {
      root.render(
        <div style={{ height: "450px" }} className="flex min-h-0 flex-col overflow-hidden">
          <Timeline threadId="thread-1" onOpenImage={vi.fn()} />
          <NeedsYouTray threadId="thread-1" />
        </div>,
      );
    });

    const timeline = container.firstElementChild!.firstElementChild as HTMLElement;
    expect(timeline.hasAttribute("data-thread-timeline")).toBe(true);
    expect(timeline.className).toContain("min-h-[min(160px,28vh)]");
    expect(timeline.className).not.toContain("min-h-[160px]");

    const tray = container.querySelector<HTMLElement>(
      'section[aria-label="Needs You action tray"]',
    )!;
    const header = tray.firstElementChild!.firstElementChild as HTMLElement;
    expect(header.textContent).toContain("Needs You");
    expect(header.className.split(" ")).toContain("shrink-0");
    const tablist = tray.querySelector<HTMLElement>(
      '[role="tablist"][aria-label="Pending actions"]',
    )!;
    expect(tablist.querySelectorAll('[role="tab"]')).toHaveLength(2);
    expect(tablist.className.split(" ")).toContain("shrink-0");

    const visibleCard = tray.querySelector<HTMLElement>(
      '[data-needs-you-card="true"]:not([hidden])',
    )!;
    const scrollBody = visibleCard.parentElement!;
    expect(scrollBody.className).toContain("overflow-y-auto");
    expect(scrollBody.hasAttribute("data-tray-cards")).toBe(true);
    expect(scrollBody.className).toContain("[@media(max-height:640px)]:min-h-[120px]");
    expect(scrollBody.className.split(" ")).not.toContain("shrink-0");
    const submit = Array.from(visibleCard.querySelectorAll("button")).find(
      (button) => button.textContent === "Submit",
    );
    expect(submit).toBeDefined();
    expect(visibleCard.querySelectorAll("label")).toHaveLength(2);
  });

  it("preserves the full answer and command ID after an ambiguous submit and remount", async () => {
    const file = new File(["report"], "report.txt", { type: "text/plain" });
    const abandoned = new File(["later"], "later.txt", { type: "text/plain" });
    const attachment = {
      type: "file",
      id: "pending-report",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    } as const;
    const late = Promise.withResolvers<WireChatFileAttachment>();
    const uploadAttachment = vi
      .fn()
      .mockRejectedValueOnce(new Error("Upload failed"))
      .mockResolvedValueOnce(attachment)
      .mockImplementationOnce(() => late.promise);
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    const dispatchCommand = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValue({ sequence: 1 });
    const question = { header: "Details", question: "What happened?", options: [] };
    useCockpitStore.setState({
      uploadAttachment,
      deletePendingAttachment,
      dispatchCommand,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: {
          ...makeQuestionProjection([]),
          runtimeRequests: makeQuestionProjection([]).runtimeRequests.map((request) => ({
            ...request,
            responseCapability: { type: "message" },
          })),
          turnItems: makeQuestionProjection([
            {
              ...question,
              id: "allowed",
              attachmentsAllowed: false,
              attachmentsAllowedInMessage: true,
            },
            {
              ...question,
              id: "denied",
              required: false,
              attachmentsAllowed: false,
              options: [{ label: "One", description: "" }],
            },
            { ...question, id: "old", required: false, attachmentsAllowed: true },
          ]).turnItems,
        },
      },
    });

    const render = (visible: boolean) =>
      act(() => root.render(visible ? <NeedsYouTray threadId="thread-1" /> : null));
    const button = (text: string) =>
      Array.from(container.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === text,
      );
    const step = (name: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
    const drop = (upload: File) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { files: [upload] } });
      button("Drop files or choose files")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };

    render(true);
    act(() => step("Question 2").click());
    expect(button("Drop files or choose files")).toBeUndefined();
    act(() => container.querySelector<HTMLInputElement>('input[type="radio"]')!.click());
    act(() => step("Question 3").click());
    expect(button("Drop files or choose files")).toBeUndefined();
    act(() => step("Question 1").click());

    await act(async () => drop(file));
    expect(container.textContent).toContain("Upload failed");
    expect(button("Send Answer")?.disabled).toBe(true);
    await act(async () => button("Retry")!.click());
    expect(uploadAttachment).toHaveBeenLastCalledWith("thread-1", file);
    act(() => step("Question 2 (answered)").click());
    act(() => step("Question 1 (answered)").click());
    render(false);
    render(true);
    expect(container.textContent).toContain(file.name);

    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const pickerClick = vi.spyOn(picker, "click");
    act(() => button("Drop files or choose files")!.click());
    expect(pickerClick).toHaveBeenCalledOnce();
    Object.defineProperty(picker, "files", { value: [abandoned] });
    act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(button("Send Answer")?.disabled).toBe(true);
    act(() => step("Remove later.txt").click());
    await act(async () => late.resolve({ ...attachment, id: "pending-late" }));
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-late");

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom answer for Details"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Stack trace attached",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => button("Send Answer")!.click());
    expect(container.textContent).toContain("Connection lost");
    expect(container.textContent).toContain(file.name);
    const answer = dispatchCommand.mock.calls[0]?.[0];
    expect(answer).toMatchObject({
      answers: { allowed: "Stack trace attached", denied: "One" },
      attachmentsByQuestionId: { allowed: [attachment] },
    });
    render(false);
    render(true);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Custom answer for Details"]')
        ?.value,
    ).toBe("Stack trace attached");
    act(() => step("Question 2 (answered)").click());
    expect(container.querySelector<HTMLInputElement>('input[type="radio"]')?.checked).toBe(true);
    await act(async () => button("Send Answer")!.click());
    expect(dispatchCommand.mock.calls[1]?.[0]).toEqual(answer);
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-report");
    expect(container.textContent).not.toContain(file.name);

    const dismissed = Promise.withResolvers<WireChatFileAttachment>();
    uploadAttachment.mockImplementationOnce(() => dismissed.promise);
    act(() => step("Question 1").click());
    act(() => drop(file));
    await act(async () => button("Dismiss")!.click());
    await act(async () => dismissed.resolve({ ...attachment, id: "pending-dismissed" }));
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-dismissed");
    expect(container.textContent).not.toContain(file.name);
  });

  it.each(["resolved", "dismissed", "thread deleted"] as const)(
    "clears staged and in-flight files when the question is externally %s",
    async (terminal) => {
      const file = new File(["report"], "report.txt", { type: "text/plain" });
      const attachment = {
        type: "file",
        id: "pending-ready",
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
      } as const;
      const late = Promise.withResolvers<WireChatFileAttachment>();
      const uploadAttachment = vi
        .fn()
        .mockResolvedValueOnce(attachment)
        .mockImplementationOnce(() => late.promise);
      const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
      const projection = makeQuestionProjection([
        {
          id: "details",
          header: "Details",
          question: "What happened?",
          options: [],
          attachmentsAllowed: true,
        },
      ]);
      const activeThread = {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      };
      useCockpitStore.setState({
        activeThreadId: "thread-1",
        activeThread,
        uploadAttachment,
        deletePendingAttachment,
      });
      act(() => root.render(<NeedsYouTray threadId="thread-1" />));
      const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(picker, "files", { value: [file] });
      const chooseFile = () => picker.dispatchEvent(new Event("change", { bubbles: true }));
      await act(async () => chooseFile());
      act(() => chooseFile());
      expect(container.textContent).toContain(file.name);

      act(() =>
        useCockpitStore.setState({
          activeThread: {
            ...activeThread,
            projection:
              terminal === "thread deleted"
                ? { ...projection, thread: { ...projection.thread, deletedAt: T0 } }
                : {
                    ...projection,
                    runtimeRequests: projection.runtimeRequests.map((request) => ({
                      ...request,
                      status: terminal === "resolved" ? "resolved" : "cancelled",
                      resolvedAt: T0,
                    })),
                  },
          },
        }),
      );
      expect(deletePendingAttachment).toHaveBeenCalledExactlyOnceWith("pending-ready");
      await act(async () => late.resolve({ ...attachment, id: "pending-late" }));
      expect(deletePendingAttachment.mock.calls).toEqual([["pending-ready"], ["pending-late"]]);

      act(() => root.render(null));
      act(() => useCockpitStore.setState({ activeThread }));
      act(() => root.render(<NeedsYouTray threadId="thread-1" />));
      expect(container.textContent).not.toContain(file.name);
    },
  );

  it("reconciles switched-away drafts when the shell summary is truncated or later completes", async () => {
    const file = new File(["report"], "report.txt", { type: "text/plain" });
    const attachment = {
      type: "file",
      id: "pending-truncated",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    } as const;
    const late = Promise.withResolvers<WireChatFileAttachment>();
    const uploadAttachment = vi
      .fn()
      .mockResolvedValueOnce(attachment)
      .mockImplementationOnce(() => late.promise);
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    const projection = makeQuestionProjection([
      {
        id: "details",
        header: "Details",
        question: "What happened?",
        options: [],
        attachmentsAllowed: true,
      },
    ]);
    const item = projection.turnItems[0]!;
    const makeActions = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        kind: "question" as const,
        id: `req-other-${idx + 1}`,
        summary: `Other ${idx + 1}`,
        createdAt: T0,
      }));
    const makeShellThread = (
      pendingOperatorActionCount: number,
      listedCount: number,
    ): WireOrchestrationV2ThreadShell => ({
      ...projection.thread,
      latestRunId: "run-1",
      activeRunId: "run-1",
      status: "waiting",
      pendingRuntimeRequest: null,
      pendingOperatorActionCount,
      pendingOperatorActions: makeActions(listedCount),
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 1,
      visibleItemCount: 1,
    });
    const getTurnItem = vi
      .fn()
      .mockResolvedValueOnce({ item: { ...item, status: "completed", completedAt: T0 } });

    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      shell: {
        ...state.shell,
        threadsById: { ...state.shell.threadsById, "thread-1": makeShellThread(10, 8) },
      },
      uploadAttachment,
      deletePendingAttachment,
      getTurnItem,
    }));

    act(() => root.render(<NeedsYouTray threadId="thread-1" />));
    const picker = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, "files", { value: [file] });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    act(() => picker.dispatchEvent(new Event("change", { bubbles: true })));

    // Switch away to another thread, then receive a truncated shell summary (9 pending, 8 listed).
    act(() => root.render(null));
    act(() =>
      useCockpitStore.setState({
        activeThreadId: "thread-2",
        activeThread: { ...createInitialActiveThreadState(), threadId: "thread-2" },
      }),
    );
    await act(async () => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, "thread-1": makeShellThread(9, 8) },
        },
      }));
    });
    expect(getTurnItem).toHaveBeenCalledWith("thread-1", "item-q-1");
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-truncated");
    await act(async () => late.resolve({ ...attachment, id: "pending-truncated-late" }));
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-truncated-late");

    // Also verify complete shell cleanup (8 of 8) even if previousThread already omitted the request.
    deletePendingAttachment.mockClear();
    uploadAttachment.mockResolvedValueOnce({ ...attachment, id: "pending-second" });
    getTurnItem.mockRejectedValueOnce(new Error("offline"));
    act(() =>
      useCockpitStore.setState((state) => ({
        activeThreadId: "thread-1",
        activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, "thread-1": makeShellThread(10, 8) },
        },
      })),
    );
    act(() => root.render(<NeedsYouTray threadId="thread-1" />));
    const picker2 = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker2, "files", { value: [file] });
    await act(async () => picker2.dispatchEvent(new Event("change", { bubbles: true })));

    act(() => root.render(null));
    act(() =>
      useCockpitStore.setState({
        activeThreadId: "thread-2",
        activeThread: { ...createInitialActiveThreadState(), threadId: "thread-2" },
      }),
    );
    await act(async () => {
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, "thread-1": makeShellThread(9, 8) },
        },
      }));
    });
    expect(deletePendingAttachment).not.toHaveBeenCalled();
    act(() =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, "thread-1": makeShellThread(8, 8) },
        },
      })),
    );
    expect(deletePendingAttachment).toHaveBeenCalledWith("pending-second");
  });

  it("keeps the retry command ID across ambiguous RPC fail responses until payload changes", async () => {
    const dispatchCommand = vi
      .fn()
      .mockRejectedValueOnce(
        new CockpitRpcError({
          kind: "fail",
          message: "Failed to dispatch orchestration V2 command",
        }),
      )
      .mockRejectedValueOnce(
        new CockpitRpcError({
          kind: "fail",
          message: "Failed to dispatch orchestration V2 command",
        }),
      )
      .mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      dispatchCommand,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: makeQuestionProjection([
          { id: "details", header: "Details", question: "What happened?", options: [] },
        ]),
      },
    });
    const render = (visible: boolean) =>
      act(() => root.render(visible ? <NeedsYouTray threadId="thread-1" /> : null));
    const button = (text: string) =>
      Array.from(container.querySelectorAll("button")).find(
        (el) => el.textContent?.trim() === text,
      );
    const setAnswer = (value: string) => {
      const input = container.querySelector<HTMLInputElement>(
        'input[aria-label="Custom answer for Details"]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    render(true);
    setAnswer("First explanation");
    await act(async () => button("Submit")!.click());
    const first = dispatchCommand.mock.calls[0]?.[0];

    render(false);
    render(true);
    await act(async () => button("Submit")!.click());
    expect(dispatchCommand.mock.calls[1]?.[0]).toEqual(first);

    setAnswer("Updated explanation");
    await act(async () => button("Submit")!.click());
    const updated = dispatchCommand.mock.calls[2]?.[0];
    expect(updated.commandId).not.toBe(first.commandId);
    expect(updated.answers).toEqual({ details: "Updated explanation" });
  });

  it("uploads pasted question files and leaves accompanying text to the custom answer input", async () => {
    const projection = makeQuestionProjection([
      {
        id: "paste",
        header: "Details",
        question: "Evidence?",
        options: [],
        attachmentsAllowed: true,
      },
    ]);
    const uploadAttachment = vi.fn(async (_thread: string, file: File) => ({
      type: "file" as const,
      id: file.name,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
    }));
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
      uploadAttachment,
    });
    act(() => root.render(<NeedsYouTray threadId="thread-1" />));
    const paste = (text: string, file?: File) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: file ? [{ kind: "file", getAsFile: () => file }] : [],
          getData: () => text,
        },
      });
      container.querySelector('input[type="text"]')!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const image = new File(["png"], "image.png", { type: "image/png" });
    const report = new File(["abc"], "report.csv", { type: "text/csv" });
    await act(async () => {
      expect(paste("text")).toBe(false);
      expect(paste("", image)).toBe(true);
      expect(paste("details", report)).toBe(false);
    });
    expect(uploadAttachment.mock.calls).toEqual([
      ["thread-1", image],
      ["thread-1", report],
    ]);
    expect(container.textContent).toContain("report.csv");
  });

  it("renders resolved question attachments through signed previews and downloads", async () => {
    const projection = makeQuestionProjection([]);
    const item = projection.turnItems[0];
    if (item?.type !== "user_input_request") throw new Error("Expected a question");
    const attachment = {
      type: "image",
      id: "claimed-image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    } as const;
    const file = {
      type: "file",
      id: "claimed-file",
      name: "report.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    } as const;
    const hour = 60 * 60 * 1000;
    vi.setSystemTime(new Date(T0));
    const mintAssetUrl = vi.fn(async () => ({
      relativeUrl: `/api/assets/signed-${Date.now()}`,
      expiresAt: Date.now() + hour,
    }));
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      expect(this.download).toBe(file.name);
      downloads.push(this.getAttribute("href")!);
    });
    useCockpitStore.setState({ mintAssetUrl });
    const onOpenImage = vi.fn();
    await act(async () =>
      root.render(
        <CommandRow
          threadId="thread-1"
          item={{
            ...item,
            status: "completed",
            questionAnswer: {
              requestId: item.requestId,
              answers: {},
              attachmentsByQuestionId: { image: [attachment], document: [file] },
            },
          }}
          onOpenImage={onOpenImage}
        />,
      ),
    );
    const image = container.querySelector("img");
    const firstUrl = `/api/assets/signed-${Date.parse(T0)}`;
    expect(image?.getAttribute("src")).toBe(firstUrl);
    expect(image?.alt).toBe(attachment.name);
    const download = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === file.name,
    )!;
    await act(async () => download.click());
    const afterExpiry = Date.parse(T0) + hour + 1;
    vi.setSystemTime(afterExpiry);
    await act(async () => download.click());
    expect(downloads).toEqual([firstUrl, `/api/assets/signed-${afterExpiry}`]);
    expect(mintAssetUrl).toHaveBeenCalledWith({
      resource: {
        _tag: "attachment",
        attachmentId: file.id,
        fileName: file.name,
        mimeType: file.mimeType,
        disposition: "attachment",
      },
    });
    await act(async () => image?.closest("button")?.click());
    expect(onOpenImage).toHaveBeenCalledWith(
      [{ src: `/api/assets/signed-${afterExpiry}`, name: attachment.name }],
      0,
    );
  });

  it("renders an option description only when it adds text beyond the label", () => {
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeQuestionProjection([
          {
            id: "db",
            header: "Database",
            question: "Which engine?",
            options: [
              { label: "SQLite", value: "sqlite", description: "  SQLite " },
              { label: "Postgres", value: "pg", description: "Server-backed" },
              { label: "Memory", value: "memory", description: "   " },
            ],
          },
        ]),
      },
    });

    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });

    const labels = Array.from(container.querySelectorAll<HTMLLabelElement>("label"));
    const sqliteLabel = labels.find((label) => label.textContent?.includes("SQLite"))!;
    const postgresLabel = labels.find((label) => label.textContent?.includes("Postgres"))!;
    const memoryLabel = labels.find((label) => label.textContent?.includes("Memory"))!;

    expect(sqliteLabel.textContent?.match(/SQLite/gu)).toHaveLength(1);
    expect(postgresLabel.textContent).toContain("Server-backed");
    expect(memoryLabel.querySelectorAll(".text-2xs")).toHaveLength(0);
  });
});

function makeStrikeApproval(
  requestKind: WireOrchestrationV2ApprovalRequestTurnItem["requestKind"],
  overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    "thread-1",
    {
      runtimeRequests: [
        {
          id: "req-strike",
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: requestKind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-strike",
          type: "approval_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Run the gate",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-strike",
          requestKind,
          prompt: "vp test run",
          ...overrides,
        },
      ],
    },
    { title: "Ship Synaptic", runtimeMode: "approval-required", branch: "main" },
  );
}

describe("NeedsYouTray controlled card", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const KEY_A = trayCardKey({ kind: "approval", threadId: "thread-1", requestId: "req-a" });
  const KEY_B = trayCardKey({ kind: "approval", threadId: "thread-1", requestId: "req-b" });

  function seedTwoApprovals() {
    const strike = makeStrikeApproval("command");
    const [request] = strike.runtimeRequests;
    const [item] = strike.turnItems;
    const projection = {
      ...strike,
      runtimeRequests: ["req-a", "req-b"].map((id) => ({ ...request!, id })),
      turnItems: ["req-a", "req-b"].map((id) => ({
        ...(item as WireOrchestrationV2ApprovalRequestTurnItem),
        id: `item-${id}`,
        requestId: id,
      })),
    };
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: { ...createInitialActiveThreadState(), threadId: "thread-1", projection },
    });
  }

  const cards = () =>
    [...container.querySelectorAll<HTMLElement>('[data-needs-you-card="true"]')].map((card) => [
      card.getAttribute("data-request-id"),
      card.getAttribute("data-card-key"),
    ]);
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) =>
        candidate.textContent === label || candidate.getAttribute("aria-label") === label,
    )!;

  it("shows exactly the host's card and reports stepping instead of drifting away from it", () => {
    seedTwoApprovals();
    const onActiveRequestChange = vi.fn();
    const renderTray = (activeRequestKey: string | null) =>
      act(() => {
        root.render(
          <NeedsYouTray
            threadId="thread-1"
            activeRequestKey={activeRequestKey}
            onActiveRequestChange={onActiveRequestChange}
          />,
        );
      });

    renderTray(KEY_B);
    expect(cards()).toEqual([["req-b", KEY_B]]);
    expect(container.textContent).toContain("2 of 2");

    // Stepping asks the host to move; until it does, the tray keeps the host's card.
    act(() => button("Previous pending action").click());
    expect(onActiveRequestChange).toHaveBeenCalledWith(KEY_A);
    expect(cards()).toEqual([["req-b", KEY_B]]);
    renderTray(KEY_A);
    expect(cards()).toEqual([["req-a", KEY_A]]);

    // Show all lasts only for the card it was opened on.
    act(() => button("Show all").click());
    expect(cards()).toHaveLength(2);
    renderTray(KEY_B);
    expect(cards()).toEqual([["req-b", KEY_B]]);
  });
});

describe("NeedsYouTray card stability", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

  const request = (id: string) => ({ ...makeStrikeApproval("command").runtimeRequests[0]!, id });
  const approval = (
    id: string,
    overrides: Partial<WireOrchestrationV2ApprovalRequestTurnItem> = {},
  ) => ({
    ...(makeStrikeApproval("command", overrides)
      .turnItems[0] as WireOrchestrationV2ApprovalRequestTurnItem),
    id: `item-${id}`,
    requestId: id,
  });
  const secret = (id: string): WireOrchestrationV2SecretRequestTurnItem => ({
    ...approval(id),
    type: "secret_request",
    label: "Deploy token",
    reason: "Needed to deploy.",
    secretStatus: "pending",
  });
  const show = (
    approvals: ReadonlyArray<string>,
    items: ReadonlyArray<WireOrchestrationV2TurnItem>,
  ) =>
    useCockpitStore.setState((state) => ({
      activeThreadId: "thread-1",
      shell: { ...state.shell, synchronized: true },
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection: {
          ...makeStrikeApproval("command"),
          runtimeRequests: approvals.map(request),
          turnItems: [...items],
        },
      },
    }));
  const renderTray = () => act(async () => root.render(<NeedsYouTray threadId="thread-1" />));
  const shown = () =>
    container.querySelector("[data-needs-you-card]")?.getAttribute("data-request-id");
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (candidate) =>
        candidate.textContent === label || candidate.getAttribute("aria-label") === label,
    )!;
  const actions = () => [
    ...container.querySelectorAll<HTMLButtonElement>(".hud-strike-actions button"),
  ];

  it("blocks every approval decision during stream resynchronization, including a click before repaint", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
    useCockpitStore.setState({ dispatchCommand });
    show(["req-a"], [approval("req-a")]);
    await renderTray();
    const synchronize = (synchronized: boolean) =>
      useCockpitStore.setState((state) => ({
        activeThread: { ...state.activeThread, synchronized },
      }));
    const approve = button("Approve");
    expect(approve.disabled).toBe(false);
    act(() => {
      synchronize(false);
      approve.click();
    });
    expect(actions().map((option) => option.disabled)).toEqual([true, true, true]);
    act(() => button("Deny").click());
    expect(dispatchCommand).not.toHaveBeenCalled();
    act(() => synchronize(true));
    await act(async () => button("Approve").click());
    expect(dispatchCommand).toHaveBeenCalledOnce();
  });

  describe("while a warm root catches up", () => {
    const question = {
      ...makeQuestionProjection([{ id: "db", header: "Database", question: "Which?", options: [] }])
        .turnItems[0]!,
      id: "item-q",
      requestId: "req-q",
    } as WireOrchestrationV2TurnItem;
    const setWarming = (warming: boolean) =>
      useCockpitStore.setState(({ activeThread: { warming: _warming, ...activeThread } }) => ({
        activeThread: {
          ...activeThread,
          synchronized: !warming,
          ...(warming ? { warming } : {}),
        },
      }));
    const type = (selector: string, value: string) =>
      act(() => setNativeValue(container.querySelector<HTMLInputElement>(selector)!, value));
    const seed = (owner: "root" | "child", kind: "question" | "secret") => {
      const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 2 });
      const answerSecretRequest = vi.fn().mockResolvedValue(undefined);
      const threadId = owner === "root" ? "thread-1" : "child";
      const item = { ...(kind === "question" ? question : secret("req-s")), threadId };
      useCockpitStore.setState({
        dispatchCommand,
        answerSecretRequest,
        getTurnItem: vi.fn().mockResolvedValue({ item }),
        shell: {
          ...createInitialShellState(),
          threadsById: {
            "thread-1": makeThreadShell("thread-1"),
            ...(owner === "root"
              ? {}
              : {
                  child: makeThreadShell("child", {
                    lineage: {
                      parentThreadId: "thread-1",
                      relationshipToParent: "subagent",
                      rootThreadId: "thread-1",
                    },
                    pendingOperatorActions: [
                      {
                        kind,
                        id: kind === "question" ? "req-q" : item.id,
                        summary: "Waiting",
                        createdAt: T0,
                      },
                    ],
                    pendingOperatorActionCount: 1,
                  }),
                }),
          },
        },
      });
      show([], owner === "root" ? [item] : []);
      if (owner === "root" && kind === "question") {
        useCockpitStore.setState((state) => ({
          activeThread: {
            ...state.activeThread,
            projection: {
              ...state.activeThread.projection!,
              runtimeRequests: [{ ...request("req-q"), kind: "user_input" }],
            },
          },
        }));
      }
      return { threadId, dispatchCommand, answerSecretRequest };
    };

    it.each(["root", "child"] as const)("locks a %s question and its draft", async (owner) => {
      const { threadId, dispatchCommand } = seed(owner, "question");
      await renderTray();
      type('input[type="text"]', "SQLite");
      expect([button("Submit").disabled, button("Dismiss").disabled]).toEqual([false, false]);

      // A click can land after the store changes and before React repaints.
      const [submit, dismiss] = [button("Submit"), button("Dismiss")];
      await act(async () => {
        setWarming(true);
        submit.click();
        dismiss.click();
      });
      expect([button("Submit").disabled, button("Dismiss").disabled]).toEqual([true, true]);
      expect(dispatchCommand).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe("SQLite");

      act(() => setWarming(false));
      await act(async () => button("Submit").click());
      expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ threadId, requestId: "req-q", answers: { db: "SQLite" } }),
      );
    });

    it.each(["root", "child"] as const)("locks a %s secret and keeps its value", async (owner) => {
      const { threadId, answerSecretRequest } = seed(owner, "secret");
      await renderTray();
      type('input[type="password"]', "hunter2");
      expect([button("Submit").disabled, button("Decline").disabled]).toEqual([false, false]);

      const [submit, decline] = [button("Submit"), button("Decline")];
      await act(async () => {
        setWarming(true);
        submit.click();
        decline.click();
      });
      expect([button("Submit").disabled, button("Decline").disabled]).toEqual([true, true]);
      expect(answerSecretRequest).not.toHaveBeenCalled();
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
        "hunter2",
      );

      act(() => setWarming(false));
      await act(async () => button("Submit").click());
      expect(answerSecretRequest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ threadId, answer: { type: "save", secret: "hunter2" } }),
      );
    });
  });

  it("skips tray renders when unrelated threads and tool items change", () => {
    show(["req-a"], [approval("req-a")]);
    const onRender = vi.fn();
    act(() =>
      root.render(
        <Profiler id="tray" onRender={onRender}>
          <NeedsYouTray threadId="thread-1" />
        </Profiler>,
      ),
    );
    onRender.mockClear();
    act(() =>
      useCockpitStore.setState((state) => ({
        shell: {
          ...state.shell,
          threadsById: { ...state.shell.threadsById, other: makeThreadShell("other") },
        },
        activeThread: {
          ...state.activeThread,
          projection: {
            ...state.activeThread.projection!,
            turnItems: [
              ...state.activeThread.projection!.turnItems,
              {
                ...approval("tool"),
                type: "command_execution" as const,
                input: "git status",
                status: "running" as const,
              },
            ],
          },
        },
      })),
    );
    expect(onRender).not.toHaveBeenCalled();
  });

  it("keeps Deny in the same last slot while details load and whatever options arrive", async () => {
    const details = Promise.withResolvers<{ item: WireOrchestrationV2TurnItem }>();
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({
      dispatchCommand,
      getTurnItem: vi.fn().mockReturnValue(details.promise),
      shell: {
        ...createInitialShellState(),
        threadsById: {
          "thread-1": makeThreadShell("thread-1"),
          child: makeThreadShell("child", {
            lineage: {
              parentThreadId: "thread-1",
              relationshipToParent: "subagent",
              rootThreadId: "thread-1",
            },
            pendingRuntimeRequest: { id: "req-child", kind: "command", createdAt: T0 },
            pendingOperatorActionCount: 1,
          }),
        },
      },
    });
    show([], []);
    await renderTray();
    const slot = () => actions().at(-1)!;
    expect(actions().map(({ textContent, disabled }) => [textContent, disabled])).toEqual([
      ["Approve", true],
      ["Deny", false],
    ]);
    const { flex, marginInlineStart } = slot().style;
    expect(flex).toBe("0 0 30%");

    await act(async () =>
      details.resolve({
        item: approval("req-child", {
          threadId: "child",
          options: [
            { decision: "decline", label: "Reject" },
            { decision: "accept", label: "Allow" },
            { decision: "acceptForSession", label: "Allow for session" },
          ],
        }),
      }),
    );
    expect(actions().map(({ textContent, disabled }) => [textContent, disabled])).toEqual([
      ["Allow", false],
      ["Allow for session", false],
      ["Reject", false],
    ]);
    expect([slot().style.flex, slot().style.marginInlineStart]).toEqual([flex, marginInlineStart]);
    expect(actions()[0]!.style.flex).toBe("");
    act(() =>
      useCockpitStore.setState((state) => ({ shell: { ...state.shell, synchronized: false } })),
    );
    expect(actions().every((option) => option.disabled)).toBe(true);
  });

  it("leaves the Deny slot empty when a provider offers no way to deny", async () => {
    show(["req-a"], [approval("req-a", { options: [{ decision: "accept", label: "Allow" }] })]);
    await renderTray();
    expect(actions().map(({ textContent }) => textContent)).toEqual(["Allow"]);
    const filler = container.querySelector<HTMLElement>(".hud-strike-actions > span")!;
    expect(filler.style.flex).toBe("0 0 30%");
  });

  it("steps to the neighbor of a resolved card instead of back to the first", async () => {
    const all = ["req-a", "req-b", "req-c", "req-d"];
    const pendingOf = (ids: ReadonlyArray<string>) =>
      act(() =>
        show(
          ids,
          ids.map((id) => approval(id)),
        ),
      );
    pendingOf(all);
    await renderTray();
    act(() => button("Next pending action").click());
    act(() => button("Next pending action").click());
    expect(shown()).toBe("req-c");

    // A new request arriving first, together with the resolution, does not shift the step.
    pendingOf(["req-new", "req-a", "req-b", "req-d"]);
    expect(shown()).toBe("req-d");
    pendingOf(["req-new", "req-a", "req-b"]);
    expect(shown()).toBe("req-b");
  });

  it("keeps a typed secret while stepping and forgets it once the request is gone", async () => {
    show(["req-a"], [approval("req-a"), secret("sec-1")]);
    await renderTray();
    const input = () => container.querySelector<HTMLInputElement>('[aria-label="Deploy token"]')!;
    act(() => button("Next pending action").click());
    act(() => setNativeValue(input(), "hunter2"));
    act(() => button("Previous pending action").click());
    expect(input()).toBeNull();
    act(() => button("Next pending action").click());
    expect(input().value).toBe("hunter2");
    expect(
      JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
    ).not.toContain("hunter2");

    act(() => show(["req-a"], [approval("req-a")]));
    act(() => show(["req-a"], [approval("req-a"), secret("sec-1")]));
    act(() => button("Next pending action").click());
    expect(input().value).toBe("");
  });

  it("keeps an in-flight decision locked and its failure visible after stepping away", async () => {
    const pendingReply = Promise.withResolvers<{ sequence: number }>();
    const dispatchCommand = vi.fn().mockReturnValue(pendingReply.promise);
    useCockpitStore.setState({ dispatchCommand });
    show(["req-lock", "req-b"], [approval("req-lock"), approval("req-b")]);
    await renderTray();
    act(() => button("Approve").click());
    act(() => button("Next pending action").click());
    expect(button("Approve").disabled).toBe(false);
    act(() => button("Previous pending action").click());
    expect(actions().map(({ disabled }) => disabled)).toEqual([true, true, true]);
    act(() => button("Deny").click());
    expect(dispatchCommand).toHaveBeenCalledTimes(1);

    await act(async () => pendingReply.reject(new Error("Connection lost")));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Connection lost");
    expect(actions().map(({ disabled }) => disabled)).toEqual([false, false, false]);
    dispatchCommand.mockResolvedValue({ sequence: 2 });
    await act(async () => button("Deny").click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  const alertText = () => container.querySelector('[role="alert"]')?.textContent;
  const failApprove = async () => {
    const dispatchCommand = vi.fn().mockRejectedValue(new Error("Connection lost"));
    act(() => useCockpitStore.setState({ dispatchCommand }));
    act(() => button("Approve").click());
    await flushMicrotasks();
    expect(alertText()).toBe("Connection lost");
  };

  it("forgets a failed decision once a synchronized view no longer lists its request", async () => {
    const both = [approval("req-a"), approval("req-b")];
    show(["req-a", "req-b"], both);
    await renderTray();
    await failApprove();

    // A reconnect proves nothing, so the failure stays.
    act(() => useCockpitStore.setState((s) => ({ shell: { ...s.shell, synchronized: false } })));
    act(() =>
      useCockpitStore.setState((s) => ({ activeThread: { ...s.activeThread, projection: null } })),
    );
    act(() => show(["req-a", "req-b"], both));
    act(() => button("Previous pending action")?.click());
    expect(shown()).toBe("req-a");
    expect(alertText()).toBe("Connection lost");

    act(() => show(["req-b"], [approval("req-b")]));
    act(() => show(["req-a", "req-b"], both));
    act(() => button("Previous pending action").click());
    expect(shown()).toBe("req-a");
    expect(alertText()).toBeUndefined();
  });

  it("forgets a failure that lands after its card already left", async () => {
    const reply = Promise.withResolvers<{ sequence: number }>();
    useCockpitStore.setState({ dispatchCommand: vi.fn().mockReturnValue(reply.promise) });
    show(["req-a"], [approval("req-a")]);
    await renderTray();
    act(() => button("Approve").click());
    act(() => show([], []));
    reply.reject(new Error("Connection lost"));
    await flushMicrotasks();
    act(() => show(["req-a"], [approval("req-a")]));
    expect(shown()).toBe("req-a");
    expect(alertText()).toBeUndefined();
  });

  it("keeps another root's failure while this tray shows its own cards", async () => {
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          "thread-1": makeThreadShell("thread-1"),
          "thread-2": makeThreadShell("thread-2"),
        },
      },
    }));
    show(["req-a"], [approval("req-a")]);
    await renderTray();
    await failApprove();
    const own = useCockpitStore.getState().activeThread;
    act(() =>
      useCockpitStore.setState({
        activeThreadId: "thread-2",
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId: "thread-2",
          projection: makeProjection("thread-2"),
        },
      }),
    );
    await act(async () => root.render(<NeedsYouTray key="other" threadId="thread-2" />));
    act(() => useCockpitStore.setState({ activeThreadId: "thread-1", activeThread: own }));
    await renderTray();
    expect(alertText()).toBe("Connection lost");
  });

  it("forgets failures and feedback drafts on sign-out and drops a reply that lands afterwards", async () => {
    useCockpitStore.setState({ authStatus: "authenticated" });
    show(["req-a"], [approval("req-a")]);
    useCockpitStore.setState((state) => ({
      activeThread: {
        ...state.activeThread,
        projection: {
          ...state.activeThread.projection!,
          runtimeRequests: state.activeThread.projection!.runtimeRequests.map((entry) => ({
            ...entry,
            responseCapability: {
              type: "live" as const,
              providerSessionId: "sess-1",
              supportsFeedback: true,
            },
          })),
        },
      },
    }));
    await renderTray();
    const feedback = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="Approval feedback"]')!;
    act(() => setNativeValue(feedback(), "Hold on"));
    expect(feedback().value).toBe("Hold on");
    await failApprove();
    act(() => {
      runSessionTeardown();
      useCockpitStore.setState({ authStatus: "unauthenticated" });
    });
    expect(alertText()).toBeUndefined();
    await act(async () => root.render(<NeedsYouTray key="after-teardown" threadId="thread-1" />));
    expect(feedback().value).toBe("");

    const reply = Promise.withResolvers<{ sequence: number }>();
    act(() =>
      useCockpitStore.setState({
        authStatus: "authenticated",
        dispatchCommand: vi.fn().mockReturnValue(reply.promise),
      }),
    );
    act(() => button("Approve").click());
    act(() => {
      runSessionTeardown();
      useCockpitStore.setState({ authStatus: "unknown" });
    });
    reply.reject(new Error("Socket closed"));
    await flushMicrotasks();
    expect(alertText()).toBeUndefined();
  });

  it("clears failed decisions with the other cockpit singletons between tests", async () => {
    show(["req-a"], [approval("req-a")]);
    await renderTray();
    await failApprove();
    act(() => resetCockpitSingletonStateForTest());
    act(() => show(["req-a"], [approval("req-a")]));
    expect(alertText()).toBeUndefined();
  });

  it("offers the full text of a long command and keeps short ones compact", async () => {
    const long = `pnpm exec tool ${"--flag=value ".repeat(60)}&& rm -rf build`;
    show(["req-long", "req-b"], [approval("req-long", { prompt: long }), approval("req-b")]);
    await renderTray();
    const pre = () => container.querySelector("pre")!;
    expect(pre().textContent).toBe(long);
    expect(pre().className).toContain("max-h-28");
    act(() => button("Show full request").click());
    expect(pre().className).not.toContain("max-h-28");
    expect(button("Show less").getAttribute("aria-expanded")).toBe("true");
    act(() => button("Next pending action").click());
    expect(button("Show full request")).toBeUndefined();
    expect(pre().className).toContain("max-h-28");
  });
});

describe("NeedsYouTray hazard strike deck", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));
  afterEach(() => act(() => void setLanguage("en")));

  function renderStrike(projection: WireOrchestrationV2ThreadProjection, withShell = true) {
    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection,
      },
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        projectsById: { "proj-1": makeProject({ title: "Hobotnica" }) },
        threadsById: withShell
          ? {
              "thread-1": makeThreadShell("thread-1", {
                title: "Ship Synaptic",
                worktreePath: "/repo/.worktrees/ship",
                runtimeMode: "approval-required",
              }),
            }
          : {},
      },
    });
    act(() => {
      root.render(<NeedsYouTray threadId="thread-1" />);
    });
    return container.querySelector<HTMLElement>(".hud-strike-card")!;
  }

  it.each([
    ["command", "▲ APPROVAL // COMMAND"],
    ["file-change", "▲ APPROVAL // FILE CHANGE"],
    ["file-read", "▲ APPROVAL // FILE READ"],
  ] as const)("labels a %s approval with its mono strike header", (kind, label) => {
    const card = renderStrike(makeStrikeApproval(kind));
    expect(card.getAttribute("data-strike-kind")).toBe(kind);
    expect(card.classList.contains("hud-chamfer")).toBe(true);
    expect(card.querySelector(".hud-hazard-rail")?.getAttribute("aria-hidden")).toBe("true");
    expect(card.querySelector("[data-strike-head]")?.textContent).toBe(label);
    expect(card.querySelector("[data-request-kind]")).toBeNull();
  });

  it("styles Approve, Session and Deny as strike buttons without autofocusing Approve", () => {
    const card = renderStrike(
      makeStrikeApproval("command", {
        options: [
          { decision: "accept", label: "Approve" },
          { decision: "acceptForSession", label: "Approve for session" },
          { decision: "decline", label: "Deny" },
        ],
      }),
    );
    const variants = [
      ...card.querySelectorAll<HTMLButtonElement>(".hud-strike-actions button"),
    ].map((button) => [button.textContent, button.dataset.variant, button.dataset.warned ?? null]);
    expect(variants).toEqual([
      ["Approve", "approve", null],
      ["Approve for session", "session", null],
      ["Deny", "deny", null],
    ]);
    expect(findButton(card, "Approve")?.hasAttribute("autofocus")).toBe(false);
    expect(document.activeElement?.textContent).not.toBe("Approve");
    expect(card.hasAttribute("data-critical")).toBe(false);
    expect(card.querySelector("[data-strike-critical]")).toBeNull();
  });

  it("localizes the strike provenance in Serbian while keeping project and seat names", async () => {
    renderStrike(makeStrikeApproval("command"));
    const trail = () =>
      [...(container.querySelector("[data-strike-provenance]")?.children ?? [])]
        .slice(0, 3)
        .map((part) => part.textContent);

    await act(() => setLanguage("sr-Cyrl"));
    expect(trail()).toEqual(["Hobotnica", "КОРЕН", "ИЗОЛОВАНО РАДНО СТАБЛО"]);

    await act(() => setLanguage("en"));
    expect(trail()).toEqual(["Hobotnica", "ROOT", "ISOLATED WORKTREE"]);
  });

  it("traces the strike provenance to project, seat and checkout", () => {
    const card = renderStrike(makeStrikeApproval("command"));
    const trail = card.querySelector("[data-strike-provenance]");
    expect([...(trail?.children ?? [])].slice(0, 3).map((part) => part.textContent)).toEqual([
      "Hobotnica",
      "ROOT",
      "ISOLATED WORKTREE",
    ]);
    expect(trail?.textContent).toContain("⧗");

    act(() => root.render(<></>));
    expect(
      renderStrike(makeStrikeApproval("command"), false).querySelector("[data-strike-provenance]"),
    ).toBeNull();
  });

  it.each([
    [{ fullAccessOverride: "ask_rule" }, ["▲ FULL ACCESS"]],
    [{ pushHooks: { branch: "main", files: [], commands: [] } }, ["▲ PUSH HOOK"]],
    [
      {
        fullAccessOverride: "provider_check",
        pushHooks: { branch: "main", files: [], commands: [] },
      },
      ["▲ FULL ACCESS", "▲ PUSH HOOK"],
    ],
  ] satisfies ReadonlyArray<
    readonly [Partial<WireOrchestrationV2ApprovalRequestTurnItem>, ReadonlyArray<string>]
  >)("raises the critical band for escalated requests (%o)", (overrides, stamps) => {
    const card = renderStrike(makeStrikeApproval("command", overrides));
    expect(card.getAttribute("data-critical")).toBe("true");
    const band = card.querySelector('[role="note"][aria-label="Escalated request"]');
    expect(band?.classList.contains("hud-hazard-critical")).toBe(true);
    expect([...(band?.children ?? [])].map((stamp) => stamp.textContent)).toEqual(stamps);
  });

  it("stripes a warned Session option and stamps the card with an escalation warning", () => {
    const card = renderStrike(
      makeStrikeApproval("command", {
        options: [
          { decision: "accept", label: "Approve" },
          {
            decision: "acceptForSession",
            label: "Approve for session",
            warning: "Allows every command",
          },
          { decision: "decline", label: "Deny" },
        ],
      }),
    );
    expect(card.getAttribute("data-critical")).toBe("true");
    expect(card.querySelector("[data-stamp]")?.getAttribute("data-stamp")).toBe("warning");
    const session = findButton(card, "Approve for session");
    expect(session?.dataset.variant).toBe("session");
    expect(session?.dataset.warned).toBe("true");
    expect(session?.getAttribute("aria-describedby")).toBe(
      "approval-warning-req-strike-acceptForSession",
    );
  });

  it("switches strike copy to Serbian while mounted and keeps provider options, prompts and decisions", async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ sequence: 1 });
    useCockpitStore.setState({ dispatchCommand });
    renderStrike(
      makeStrikeApproval("command", {
        pushHooks: { branch: "main", files: ["a.ts", "b.ts"], commands: [] },
      }),
    );
    const strike = () => container.querySelector<HTMLElement>(".hud-strike-card")!;
    const actions = () =>
      [...strike().querySelectorAll<HTMLButtonElement>(".hud-strike-actions button")].map(
        (button) => [button.textContent, button.dataset.variant],
      );

    await act(() => setLanguage("sr-Cyrl"));
    expect(
      container.querySelector('[aria-label="Радње које чекају на вас"]')?.textContent,
    ).toContain("Чека на вас");
    expect(strike().querySelector("[data-strike-head]")?.textContent).toBe("▲ ОДОБРЕЊЕ // КОМАНДА");
    expect(
      [...strike().querySelectorAll('[aria-label="Ескалирани захтев"] [data-stamp]')].map(
        (stamp) => [stamp.getAttribute("data-stamp"), stamp.textContent],
      ),
    ).toEqual([["push-hook", "▲ PUSH ХУК"]]);
    expect(strike().textContent).toContain("Run the gate");
    expect(strike().querySelector("pre")?.textContent).toBe("vp test run");
    expect(strike().textContent).toContain("2 фајла");
    expect(actions()).toEqual([
      ["Одобри", "approve"],
      ["Одобри за сесију", "session"],
      ["Одбиј", "deny"],
    ]);
    await act(async () => findButton(strike(), "Одбиј")!.click());
    expect(dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-strike", decision: "decline" }),
    );

    act(() => root.render(<></>));
    renderStrike(
      makeStrikeApproval("command", {
        options: [
          { decision: "accept", label: "Allow once" },
          { decision: "decline", label: "Reject" },
        ],
      }),
    );
    expect(actions()).toEqual([
      ["Allow once", "approve"],
      ["Reject", "deny"],
    ]);

    await act(() => setLanguage("en"));
    expect(strike().querySelector("[data-strike-head]")?.textContent).toBe("▲ APPROVAL // COMMAND");
  });

  it("gives questions and secrets their own strike headers", () => {
    const question = makeQuestionProjection([
      { id: "q", header: "Rollout", question: "Which ring?", options: [] },
    ]);
    renderStrike(question);
    expect(container.querySelector("[data-strike-head]")?.textContent).toContain(
      "▲ QUESTION // INPUT",
    );
    expect(container.querySelector(".hud-strike-card")?.getAttribute("data-strike-kind")).toBe(
      "question",
    );

    const original = question.turnItems[0];
    if (original?.type !== "user_input_request") throw new Error("Expected a question fixture");
    act(() => root.render(<></>));
    renderStrike({
      ...question,
      runtimeRequests: [],
      turnItems: [
        {
          ...original,
          type: "secret_request",
          label: "GitHub token",
          reason: "Push the release.",
          secretStatus: "pending",
        } satisfies WireOrchestrationV2SecretRequestTurnItem,
      ],
    });
    expect(container.querySelector("[data-strike-head]")?.textContent).toContain(
      "▲ SECRET // VAULT",
    );
  });
});

describe("paused delegated tasks", () => {
  let container: HTMLDivElement;
  let root: Root;
  useCockpitTestRoot((view) => ({ container, root } = view), {
    hidePortraits: true,
    restoreWindowWidth: true,
  });
  afterEach(() => act(() => void setLanguage("en")));
  const originalStoreState = useCockpitStore.getState();

  function seedPaused(pauses: Readonly<Record<string, WireDelegatedTaskPause>>, extra = {}) {
    const resumeDelegatedTask = vi.fn().mockResolvedValue(undefined);
    const telemetry: Record<string, WireSubagentTelemetryEntry> = {
      done: makeSeatTelemetry("done"),
    };
    for (const [key, pause] of Object.entries(pauses)) {
      telemetry[key] = makePausedTelemetry(key, pause);
    }
    useCockpitStore.setState({
      connectionState: "connected",
      activeThreadId: PARENT_THREAD_ID,
      shell: {
        ...createInitialShellState(),
        projectsById: { "proj-1": makeRepoProject() },
        threadsById: { [PARENT_THREAD_ID]: makeLaunchShell(PARENT_THREAD_ID) },
      },
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: PARENT_THREAD_ID,
        projection: makeParentProjection(extra),
      },
      subagentTelemetryByKey: telemetry,
      threadSubagentsByThreadId: {
        [PARENT_THREAD_ID]: { entries: [], nextCursor: null, loading: false, loaded: true },
      },
      resumeDelegatedTask,
    });
    return resumeDelegatedTask;
  }

  it("treats paused children as needing attention without counting them as running, done or failed", () => {
    seedPaused({ p1: makePause() });
    const state = useCockpitStore.getState();
    const paused = selectThreadFleet(state, PARENT_THREAD_ID).find((agent) => agent.key === "p1")!;
    expect(paused.isPaused).toBe(true);
    expect(paused.isActive).toBe(false);
    const status = describeAgentStatus(paused);
    expect(status.kind).toBe("paused");
    expect(status.label).toBe("Paused");
    expect(status.needsOperatorAttention).toBe(true);
    const [wave] = groupFleetAgentsByWave(selectThreadFleet(state, PARENT_THREAD_ID));
    expect(wave?.pausedCount).toBe(1);
    expect(wave?.activeCount).toBe(0);
    expect(wave?.failedCount).toBe(0);
    expect(wave?.completedCount).toBe(1);
    expect(hasPausedDelegatedTask(state, PARENT_THREAD_ID)).toBe(true);
  });

  it("resolves pause state from the most recently updated source", () => {
    const projectedTask = (
      overrides: Partial<WireOrchestrationV2Subagent>,
    ): WireOrchestrationV2Subagent => ({
      id: "sub-p1",
      threadId: PARENT_THREAD_ID,
      runId: "run-1",
      parentNodeId: "node-1",
      origin: "app_owned",
      createdBy: "user",
      driver: "codex",
      providerInstanceId: "codex",
      providerThreadId: null,
      childThreadId: "p1",
      nativeTaskRef: null,
      prompt: "Audit handlers",
      title: "Seat p1",
      model: "gpt-6.2-astra",
      waveId: PARENT_WAVE_ID,
      status: "running",
      result: null,
      startedAt: FIXTURE_T0,
      completedAt: null,
      updatedAt: new Date(T0_MS + 120_000).toISOString(),
      ...overrides,
    });
    const agentFor = () =>
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID).find(
        (agent) => agent.subagentId === "sub-p1",
      )!;

    seedPaused({ p1: makePause() }, { subagents: [projectedTask({})] });
    expect(agentFor().pause).toBeNull();
    expect(agentFor().isPaused).toBe(false);
    expect(agentFor().isActive).toBe(true);
    expect(agentFor().isStopped).toBe(false);
    expect(describeAgentStatus(agentFor()).kind).not.toBe("paused");

    const paused = makePause();
    seedPaused(
      { p1: paused },
      { subagents: [projectedTask({ status: "waiting", workState: "paused", pause: paused })] },
    );
    expect(agentFor().pause).toEqual(paused);
    expect(agentFor().isPaused).toBe(true);
    expect(agentFor().isActive).toBe(false);
    expect(agentFor().isStopped).toBe(false);
    expect(describeAgentStatus(agentFor()).kind).toBe("paused");

    seedPaused(
      { p1: paused },
      { subagents: [projectedTask({ status: "cancelled", completedAt: FIXTURE_T0 })] },
    );
    expect(agentFor().pause).toBeNull();
    expect(agentFor().isPaused).toBe(false);
    expect(agentFor().isStopped).toBe(true);
    expect(describeAgentStatus(agentFor()).kind).toBe("stopped");

    const projectedPause = makePause({ sourceRunId: "child-run-2" });
    seedPaused({}, { subagents: [projectedTask({ workState: "paused", pause: projectedPause })] });
    useCockpitStore.setState((state) => ({
      subagentTelemetryByKey: {
        ...state.subagentTelemetryByKey,
        p1: makeSeatTelemetry("p1", { phase: "thinking", completedAtMs: null }),
      },
    }));
    expect(agentFor().pause).toEqual(projectedPause);
    expect(describeAgentStatus(agentFor()).kind).toBe("paused");
    expect(
      selectPausedTaskParentThreadIds(useCockpitStore.getState().subagentTelemetryByKey).size,
    ).toBe(0);
    expect(hasPausedDelegatedTask(useCockpitStore.getState(), PARENT_THREAD_ID)).toBe(true);
  });

  it("counts a server paused_task once across the inbox, the global badge and the nav row", () => {
    seedPaused({ p1: makePause() });
    const pausedAction = {
      kind: "paused_task" as const,
      id: "p1",
      summary: "Delegated task paused",
      createdAt: FIXTURE_T0,
    };
    const shell = {
      ...createInitialShellState(),
      threadsById: {
        [PARENT_THREAD_ID]: makeLaunchShell(PARENT_THREAD_ID, {
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [pausedAction],
        }),
        other: makeLaunchShell("other"),
        child: makeLaunchShell("child", {
          lineage: {
            parentThreadId: "other",
            relationshipToParent: "subagent",
            rootThreadId: "other",
          },
          pendingOperatorActionCount: 1,
          pendingOperatorActions: [{ ...pausedAction, id: "nested" }],
        }),
      },
    };
    expect(
      selectPausedTaskParentThreadIds(useCockpitStore.getState().subagentTelemetryByKey).has(
        PARENT_THREAD_ID,
      ),
    ).toBe(true);
    expect(
      deriveAttentionInbox(shell).map(({ destination, focus }) => [
        destination,
        focus?.pausedSubagentId,
      ]),
    ).toEqual([
      ["child", "nested"],
      [PARENT_THREAD_ID, "p1"],
    ]);
    expect(selectGlobalNeedsYouCount(shell)).toBe(2);
    const rows = selectFlatNavThreads(shell).active;
    expect(rows.find((row) => row.thread.id === PARENT_THREAD_ID)?.pendingOperatorActionCount).toBe(
      1,
    );
    expect(rows.find((row) => row.thread.id === "other")?.pendingOperatorActionCount).toBe(1);
    expect(selectChildPendingOperatorActionsForRoot(shell, "other")).toEqual([]);
  });

  it("disables every visible Continue for a task while one resume is in flight", async () => {
    seedPaused({ p1: makePause() });
    let finish: () => void = () => undefined;
    const dispatchCommand = vi.fn(
      () =>
        new Promise<{ sequence: number }>((resolve) => {
          finish = () => resolve({ sequence: 1 });
        }),
    );
    useCockpitStore.setState({
      resumeDelegatedTask: originalStoreState.resumeDelegatedTask,
      dispatchCommand,
    });
    const [wave] = groupFleetAgentsByWave(
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID),
    );
    act(() => {
      root.render(
        <>
          <NeedsYouTray threadId={PARENT_THREAD_ID} />
          <DelegationWaveCard threadId={PARENT_THREAD_ID} wave={wave!} fleetVisible={false} />
        </>,
      );
    });
    const continueButtons = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-paused-continue="true"] button'),
      );
    expect(continueButtons()).toHaveLength(2);
    await act(async () => {
      continueButtons()[0]!.click();
      await Promise.resolve();
    });
    expect(continueButtons().map((button) => [button.disabled, button.textContent])).toEqual([
      [true, "Continuing..."],
      [true, "Continuing..."],
    ]);
    await act(async () => {
      continueButtons()[1]!.click();
      await Promise.resolve();
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(continueButtons().every((button) => !button.disabled)).toBe(true);
    expect(useCockpitStore.getState().resumingTaskIds).toEqual({});
  });

  it("lists paused tasks in Needs You with summary and a Continue that resumes the source run", async () => {
    const resume = seedPaused({ p1: makePause() });
    act(() => {
      root.render(<NeedsYouTray threadId={PARENT_THREAD_ID} />);
    });
    const card = container.querySelector('[data-action-kind="paused"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("Seat p1");
    expect(card.textContent).toContain("Turn limit reached");
    expect(card.textContent).toContain("Audited 4 of 6 handlers");
    expect(findButton(card, "Continue")?.disabled).toBe(false);

    await act(() => setLanguage("sr-Cyrl"));
    expect(card.querySelector("[data-strike-head]")?.textContent).toBe(
      "▲ ПАУЗИРАНО // ОГРАНИЧЕЊЕ МЕСТА",
    );
    expect(card.textContent).toContain("Audited 4 of 6 handlers");
    const continueButton = findButton(card, "Настави")!;
    expect(continueButton.title).toMatch(/^Настави у првобитној сесији \(преостало: \d+\)$/u);
    await act(async () => {
      continueButton.click();
      await Promise.resolve();
    });
    expect(resume).toHaveBeenCalledWith(PARENT_THREAD_ID, "sub-p1", "child-run-1", "");
  });

  it("disables Continue with an inline reason when the session cannot continue or no continuations remain, and allows stopping the paused task", async () => {
    seedPaused({
      p1: makePause({ canContinueInSession: false }),
      p2: makePause({ sourceRunId: "child-run-2", remainingContinuations: 0 }),
    });
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ stopSubagent });
    act(() => {
      root.render(<NeedsYouTray threadId={PARENT_THREAD_ID} />);
    });
    act(() => {
      findButton(container, "Show all")!.click();
    });
    const [first, second] = Array.from(container.querySelectorAll('[data-action-kind="paused"]'));
    expect(findButton(first!, "Continue")?.disabled).toBe(true);
    expect(first?.textContent).toContain("Its original session can no longer continue.");
    expect(findButton(second!, "Continue")?.disabled).toBe(true);
    expect(second?.textContent).toContain("No continuations left for this task.");
    await act(async () => {
      findButton(first!, "Stop")!.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith(PARENT_THREAD_ID, { subagentId: "sub-p1" });
  });

  it("locks Continue and Stop while the parent catches up, including a click before repaint", async () => {
    const resume = seedPaused({ p1: makePause() });
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ stopSubagent });
    act(() => root.render(<NeedsYouTray threadId={PARENT_THREAD_ID} />));
    const buttons = () => ["Continue", "Stop"].map((label) => findButton(container, label)!);
    const setSync = (sync: { readonly synchronized: boolean; readonly warming?: boolean }) =>
      useCockpitStore.setState((state) => ({ activeThread: { ...state.activeThread, ...sync } }));
    expect(buttons().map((button) => button.disabled)).toEqual([false, false]);

    const stale = buttons();
    await act(async () => {
      setSync({ synchronized: false, warming: true });
      for (const button of stale) button.click();
    });
    expect(buttons().map((button) => button.disabled)).toEqual([true, true]);
    act(() => setSync({ synchronized: false, warming: false }));
    expect(buttons().map((button) => button.disabled)).toEqual([true, true]);
    expect(resume).not.toHaveBeenCalled();
    expect(stopSubagent).not.toHaveBeenCalled();
  });

  it("lets the synchronized shell vouch for a paused task whose parent no pane holds", () => {
    seedPaused({ p1: makePause() });
    useCockpitStore.setState((state) => ({
      shell: { ...state.shell, synchronized: true },
      activeThread: { ...createInitialActiveThreadState(), threadId: "other" },
    }));
    const pause = makePause();
    act(() =>
      root.render(
        <PausedTaskContinue parentThreadId={PARENT_THREAD_ID} taskId="sub-p1" pause={pause} />,
      ),
    );
    expect(findButton(container, "Continue")?.disabled).toBe(false);
    act(() =>
      useCockpitStore.setState((state) => ({ shell: { ...state.shell, synchronized: false } })),
    );
    expect(findButton(container, "Continue")?.disabled).toBe(true);
  });

  it("FleetRail shows a Paused badge, N paused in the clipped wave counts, and turn progress only with an explicit limit", () => {
    seedPaused({
      p1: makePause({ turnCount: 17, turnLimit: 20 }),
      p2: makePause({ sourceRunId: "child-run-2", turnCount: 16, turnLimit: 20 }),
      p3: makePause({ sourceRunId: "child-run-3", turnCount: 5 }),
      p4: makePause({ sourceRunId: "child-run-4", turnCount: 3, turnLimit: 0 }),
    });
    act(() => {
      root.render(<FleetRail threadId={PARENT_THREAD_ID} />);
    });
    const counts = container.querySelector("[data-wave-counts]")!;
    expect(counts.querySelector("[data-wave-paused-count]")?.textContent).toBe("4 paused");
    expect(counts.className).toContain("overflow-hidden");
    expect(container.querySelectorAll("[data-fleet-paused-badge]")).toHaveLength(4);
    const attentionTab = Array.from(container.querySelectorAll('[role="tab"]')).find((tab) =>
      tab.textContent?.includes("Attention"),
    );
    expect(attentionTab?.textContent).toContain("4");
    expect(container.querySelectorAll('button[aria-label^="Stop Seat "]')).toHaveLength(4);
    const progress = Array.from(container.querySelectorAll("[data-turn-progress]"));
    expect(
      progress.map((node) => [node.textContent, node.getAttribute("data-turn-progress")]),
    ).toEqual([
      ["17/20 turns", "warn"],
      ["16/20 turns", "ok"],
    ]);
  });

  it("LiveChildInspector header shows the paused banner, turn progress and a Continue with follow-up prompt", async () => {
    const resume = seedPaused({ p1: makePause({ turnCount: 20, turnLimit: 20 }) });
    useCockpitStore.setState({
      inspectedChild: {
        target: {
          key: "p1",
          owningThreadId: PARENT_THREAD_ID,
          subagentId: "sub-p1",
          childThreadId: "p1",
          origin: "app_owned",
        },
        activeThread: { ...createInitialActiveThreadState(), threadId: "p1" },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });
    act(() => {
      root.render(<LiveChildInspector />);
    });
    const header = container.querySelector("header")!;
    expect(header.querySelector('[data-inspector-status-pill="true"]')?.textContent).toBe("Paused");
    expect(header.querySelector('[data-turn-progress="warn"]')?.textContent).toBe("20/20 turns");
    const banner = header.querySelector('[data-inspector-paused-banner="true"]')!;
    expect(banner.textContent).toContain("Audited 4 of 6 handlers");
    act(() => {
      setNativeValue(
        banner.querySelector<HTMLInputElement>('input[aria-label="Continue follow-up prompt"]')!,
        "Finish ws.ts first",
      );
    });
    await act(async () => {
      findButton(banner, "Continue")!.click();
      await Promise.resolve();
    });
    expect(resume).toHaveBeenCalledWith(
      PARENT_THREAD_ID,
      "sub-p1",
      "child-run-1",
      "Finish ws.ts first",
    );
  });

  it("DelegationWaveCard shows paused seats with Continue and the wave run ledger", async () => {
    const ledger: WireRunLedgerRollup = {
      runs: 6,
      wallMs: 134_000,
      turnCount: 40,
      inputTokens: 40_000,
      cachedInputTokens: 10_000,
      outputTokens: 1_200,
      usageStatus: "complete",
      pausedCount: 1,
      ackRuns: 0,
    };
    const resume = seedPaused(
      { p1: makePause() },
      { waveRunLedgers: { [PARENT_WAVE_ID]: ledger } },
    );
    const [wave] = groupFleetAgentsByWave(
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID),
    );
    act(() => {
      root.render(
        <DelegationWaveCard threadId={PARENT_THREAD_ID} wave={wave!} fleetVisible={false} />,
      );
    });
    expect(container.querySelector("[data-wave-run-ledger]")?.textContent).toBe(
      "6 runs · 2m 14s · 41.2k tok · 1 paused",
    );
    const row = container.querySelector('[data-wave-child-key="p1"]')!;
    expect(row.querySelector("[data-wave-paused-badge]")?.textContent).toBe("Paused");
    await act(async () => {
      findButton(row, "Continue")!.click();
      await Promise.resolve();
    });
    expect(resume).toHaveBeenCalledWith(PARENT_THREAD_ID, "sub-p1", "child-run-1", "");
  });

  it("surfaces Timed out copy for execution_timeout pauses and terminal timed-out tasks across Cockpit views", async () => {
    const timeoutPause = makePause({ reason: "execution_timeout" });
    const resume = seedPaused(
      { p1: timeoutPause },
      {
        subagents: [
          {
            id: "sub-p1",
            threadId: PARENT_THREAD_ID,
            runId: "run-1",
            parentNodeId: "node-1",
            origin: "app_owned",
            createdBy: "agent",
            driver: "codex",
            providerInstanceId: "codex",
            providerThreadId: null,
            childThreadId: "p1",
            nativeTaskRef: null,
            prompt: "Finish PR 6.1",
            title: "Seat p1",
            model: "gpt-6.2-astra",
            waveId: PARENT_WAVE_ID,
            seatIndex: 0,
            status: "waiting",
            workState: "paused",
            pause: timeoutPause,
            executionTimeoutMs: 1_200_000,
            result: null,
            startedAt: FIXTURE_T0,
            completedAt: null,
            updatedAt: new Date(T0_MS + 120_000).toISOString(),
          },
          {
            id: "sub-timed",
            threadId: PARENT_THREAD_ID,
            runId: "run-1",
            parentNodeId: "node-1",
            origin: "app_owned",
            createdBy: "agent",
            driver: "codex",
            providerInstanceId: "codex",
            providerThreadId: null,
            childThreadId: "timed-child",
            nativeTaskRef: null,
            prompt: "Delete legacy markdown",
            title: "Seat timed",
            model: "gpt-6.2-astra",
            waveId: PARENT_WAVE_ID,
            seatIndex: 1,
            status: "cancelled",
            cancellationReason: "execution_timeout",
            executionTimeoutMs: 1_200_000,
            result: "Timed out",
            startedAt: FIXTURE_T0,
            completedAt: new Date(T0_MS + 1_200_000).toISOString(),
            updatedAt: new Date(T0_MS + 1_200_000).toISOString(),
          },
        ],
      },
    );
    const stopSubagent = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({
      stopSubagent,
      inspectedChild: {
        target: {
          key: "p1",
          owningThreadId: PARENT_THREAD_ID,
          subagentId: "sub-p1",
          childThreadId: "p1",
          origin: "app_owned",
        },
        activeThread: { ...createInitialActiveThreadState(), threadId: "p1" },
        nativeWork: null,
        nativeLoading: false,
        nativeError: null,
        nativeRefreshedAtMs: null,
      },
    });
    const wave = groupFleetAgentsByWave(
      selectThreadFleet(useCockpitStore.getState(), PARENT_THREAD_ID),
    ).find((candidate) => candidate.agents.some((agent) => agent.key === "p1"))!;
    act(() => {
      root.render(
        <>
          <NeedsYouTray threadId={PARENT_THREAD_ID} />
          <FleetRail threadId={PARENT_THREAD_ID} />
          <LiveChildInspector />
          <DelegationWaveCard threadId={PARENT_THREAD_ID} wave={wave!} fleetVisible={false} />
        </>,
      );
    });

    const trayCard = container.querySelector('[data-action-kind="paused"]')!;
    expect(trayCard.textContent).toContain("Timed out (20m)");
    expect(trayCard.textContent).not.toContain("Turn limit reached");

    const inspectorBanner = container.querySelector('[data-inspector-paused-banner="true"]')!;
    expect(inspectorBanner.textContent).toContain("Paused · Timed out (20m)");
    expect(inspectorBanner.textContent).not.toContain("Turn limit reached");

    const wavePausedRow = container.querySelector('[data-wave-child-key="p1"]')!;
    expect(wavePausedRow.querySelector("[data-wave-paused-badge]")?.textContent).toBe("Paused");
    expect(wavePausedRow.textContent).toContain("Timed out (20m)");

    const waveTimedRow = container.querySelector('[data-wave-child-key="timed-child"]')!;
    expect(waveTimedRow.textContent).toContain("Timed out (20m)");
    expect(waveTimedRow.textContent).not.toContain("Stopped");

    const fleetPausedRow = container.querySelector('[data-fleet-agent-key="p1"]')!;
    expect(fleetPausedRow.querySelector("[data-fleet-paused-badge]")?.textContent).toBe("Paused");
    expect(fleetPausedRow.textContent).toContain("Timed out (20m)");
    const fleetTimedRow = container.querySelector('[data-fleet-agent-key="timed-child"]')!;
    expect(fleetTimedRow.textContent).toContain("Timed out");
    expect(fleetTimedRow.textContent).not.toContain("Stopped");

    await act(async () => {
      findButton(trayCard, "Continue")!.click();
      await Promise.resolve();
    });
    expect(resume).toHaveBeenCalledWith(PARENT_THREAD_ID, "sub-p1", "child-run-1", "");
    await act(async () => {
      findButton(trayCard, "Stop")!.click();
      await Promise.resolve();
    });
    expect(stopSubagent).toHaveBeenCalledWith(PARENT_THREAD_ID, { subagentId: "sub-p1" });
  });
});

function makeBaseProjection(threadId = "thread-1"): WireOrchestrationV2ThreadProjection {
  return makeProjection(threadId, {}, { title: "Cockpit Test", branch: "main" });
}

function makeRootProjection(threadId = "thread-1"): WireOrchestrationV2ThreadProjection {
  return makeProjection(
    threadId,
    {},
    { title: "Root Thread", projectId: "proj-a", runtimeMode: "auto", branch: "main" },
  );
}

function makeChildPendingThread(
  childThreadId: string,
  title: string,
  requestId: string,
  createdAt: string,
): WireOrchestrationV2ThreadShell {
  return makeThreadShell(childThreadId, {
    title: title,
    createdBy: "agent",
    creationSource: "provider",
    projectId: "proj-a",
    runtimeMode: "approval-required",
    branch: "main",
    latestRunId: `run-${childThreadId}`,
    activeRunId: `run-${childThreadId}`,
    status: "waiting",
    pendingRuntimeRequest: { id: requestId, kind: "command", createdAt },
    itemCount: 1,
    visibleItemCount: 1,
    createdAt,
    updatedAt: createdAt,
    lineage: {
      parentThreadId: "thread-1",
      relationshipToParent: "subagent",
      rootThreadId: "thread-1",
    },
  });
}

function makeRootShellThread(threadId: string): WireOrchestrationV2ThreadShell {
  return {
    ...makeChildPendingThread(threadId, "Root thread", "unused", T0),
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    pendingRuntimeRequest: null,
    status: "running",
  };
}

// The tray mounts only the selected card until a person opens "Show all".
function showAllNeedsYouCards(container: HTMLElement): void {
  const toggle = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Show all",
  );
  if (toggle) act(() => toggle.click());
}

describe("NeedsYouTray operator requests", () => {
  let container: HTMLDivElement;
  let root: Root;

  useCockpitTestRoot((view) => ({ container, root } = view));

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
        synchronized: true,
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
      setNativeValue(emailInput!, "ops@hobotnica.dev");
      setNativeValue(tokenInput!, "super-secret-value-999");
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
      synchronized: true,
      threadsById: { "thread-1": rootThread, "thread-child-1": childThread },
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        threadId: "thread-1",
        projection,
      },
      shell,
      dispatchCommand,
      getTurnItem,
    });

    const tray = (mode: "visible" | "hidden") => (
      <Activity mode={mode}>
        <NeedsYouTray threadId="thread-1" />
      </Activity>
    );
    await act(async () => root.render(tray("visible")));
    showAllNeedsYouCards(container);

    for (const updatedAt of ["2026-11-27T10:01:00.000Z", "2026-11-27T10:02:00.000Z"]) {
      await act(async () => {
        useCockpitStore.setState((state) => ({
          activeThread: { ...state.activeThread, projection: { ...projection, updatedAt } },
        }));
      });
    }
    await act(async () => root.render(tray("hidden")));
    await act(async () => {
      childDetails.resolve();
    });
    await act(async () => root.render(tray("visible")));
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
      setNativeValue(feedbackInput, "Too risky");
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

  it("focuses the exact targeted child request card (request 2, not request 1) and scrolls it into view", async () => {
    const getTurnItem = vi.fn().mockImplementation(async (targetThreadId: string) => ({
      item: {
        id: `turn-item:runtime-request:req-${targetThreadId}`,
        type: "approval_request" as const,
        threadId: targetThreadId,
        runId: `run-${targetThreadId}`,
        nodeId: `node-${targetThreadId}`,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: `Approve action for ${targetThreadId}`,
        startedAt: T0,
        completedAt: null,
        updatedAt: T0,
        requestId:
          targetThreadId === "child-1" ? "req-1" : targetThreadId === "child-2" ? "req-2" : "req-3",
        requestKind: "command" as const,
        prompt: `echo ${targetThreadId}`,
      },
    }));

    const shell = {
      ...createInitialShellState(),
      threadsById: {
        "thread-1": makeRootShellThread("thread-1"),
        "child-1": makeChildPendingThread("child-1", "Worker 1", "req-1", "2026-11-27T10:00:01Z"),
        "child-2": makeChildPendingThread("child-2", "Worker 2", "req-2", "2026-11-27T10:00:02Z"),
        "child-3": makeChildPendingThread("child-3", "Worker 3", "req-3", "2026-11-27T10:00:03Z"),
      },
    };

    useCockpitStore.setState({
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makeRootProjection("thread-1"),
      },
      shell,
      getTurnItem,
    });

    await act(async () => {
      root.render(<NeedsYouTray threadId="thread-1" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only the selected card mounts until a person or a focus request opens another.
    const cards = Array.from(
      container.querySelectorAll<HTMLElement>('[data-needs-you-card="true"]'),
    );
    expect(cards).toHaveLength(1);
    expect(container.querySelector('[data-request-id="req-1"]')).not.toBeNull();
    expect(container.querySelector('[data-request-id="req-2"]')).toBeNull();
    expect(container.querySelector('[data-request-id="req-3"]')).toBeNull();

    // Collapse the tray first to verify targeted focus auto-expands AND focuses request 2.
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[data-tray-collapse="true"]',
    )!;
    act(() => {
      collapseBtn.click();
    });
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-attach scrollIntoView spy via HTMLElement prototype to observe newly-mounted card 2.
    const protoScrollSpy = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = protoScrollSpy;
    try {
      await act(async () => {
        useCockpitStore.getState().requestFocusNeedsYou({
          childKey: "child-2",
          requestId: "req-2",
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
      // The focused card replaces the previous one instead of mounting beside it.
      const expandedCard2 = container.querySelector<HTMLElement>('[data-request-id="req-2"]')!;
      expect(container.querySelector('[data-request-id="req-1"]')).toBeNull();
      expect(container.querySelector('[data-request-id="req-3"]')).toBeNull();

      expect(expandedCard2.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(expandedCard2);
      expect(protoScrollSpy).toHaveBeenCalled();

      // Now target request 3 by childKey only (requestId: null) while already expanded.
      await act(async () => {
        useCockpitStore.getState().requestFocusNeedsYou({
          childKey: "child-3",
          requestId: null,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      const focusedCard3 = container.querySelector<HTMLElement>('[data-request-id="req-3"]')!;
      expect(focusedCard3.contains(document.activeElement)).toBe(true);
      expect(container.querySelector('[data-request-id="req-2"]')).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("supports ArrowRight, ArrowLeft, Home, and End keyboard navigation with roving tabIndex on NeedsYouTray stepper tablist", async () => {
    const projection: WireOrchestrationV2ThreadProjection = {
      ...makeRootProjection("thread-1"),
      runtimeRequests: [
        {
          id: "req-root-1",
          nodeId: "node-1",
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: "sess-1" },
          createdAt: T0,
          resolvedAt: null,
        },
      ],
      turnItems: [
        {
          id: "item-root-1",
          type: "approval_request",
          threadId: "thread-1",
          runId: "run-1",
          nodeId: "node-1",
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "Root build command",
          startedAt: T0,
          completedAt: null,
          updatedAt: T0,
          requestId: "req-root-1",
          requestKind: "command",
          prompt: "vp test run",
        },
      ],
    };

    const shell = {
      ...createInitialShellState(),
      threadsById: {
        "thread-1": makeRootShellThread("thread-1"),
        "child-a": makeChildPendingThread("child-a", "Worker Alpha", "req-child-a", T0),
        "child-b": makeChildPendingThread("child-b", "Worker Beta", "req-child-b", T0),
      },
    };

    useCockpitStore.setState({
      shell,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection,
      },
      getTurnItem: vi.fn().mockResolvedValue({ item: null }),
    });

    await act(async () => {
      root.render(<NeedsYouTray threadId="thread-1" />);
      await Promise.resolve();
    });

    const tablist = container.querySelector<HTMLDivElement>(
      '[role="tablist"][aria-label="Pending actions"]',
    )!;
    expect(tablist).not.toBeNull();
    expect(tablist.className).toContain("overflow-x-auto");
    expect(tablist.className).toContain("overflow-y-hidden");

    const promptPre = container.querySelector("pre")!;
    expect(promptPre.className).toContain("overflow-x-hidden");
    expect(promptPre.className).toContain("overflow-y-auto");
    expect(promptPre.className).toContain("break-words");

    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[0]!.tabIndex).toBe(0);
    expect(tabs[1]!.tabIndex).toBe(-1);
    expect(tabs[2]!.tabIndex).toBe(-1);

    tabs[0]!.focus();
    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]!.tabIndex).toBe(0);
    expect(tabs[0]!.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(tabs[1]);

    await act(async () => {
      tabs[1]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);

    await act(async () => {
      tabs[2]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[0]);

    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);
    // Stepper tabs associate aria-controls with the tabpanel container.
    const panel = container.querySelector<HTMLElement>('[role="tabpanel"][data-tray-cards]');
    expect(panel).not.toBeNull();
    expect(tabs[2]!.getAttribute("aria-controls")).toBe(panel!.id);
    expect(panel!.getAttribute("aria-labelledby")).toBe(tabs[2]!.id);
  });

  it("re-fetches omitted root items after snapshotGeneration advances and exposes host + title on SecretRequestCard Open setup", async () => {
    let resolveFirstFetch!: (res: { item: null }) => void;
    const getTurnItem = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ item: null }>((resolve) => {
            resolveFirstFetch = resolve;
          }),
      )
      .mockResolvedValueOnce({ item: null });

    const req = {
      id: "req-missing",
      threadId: "thread-1",
      runId: "run-1",
      nodeId: "node-1",
      providerThreadId: null,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input" as const,
      status: "pending" as const,
      summary: "Answer question",
      createdAt: T0,
      resolvedAt: null,
      responseCapability: { type: "live" as const, providerSessionId: "sess-1" },
    };
    const secretItem = {
      id: "sec-1",
      type: "secret_request" as const,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting" as const,
      secretStatus: "pending" as const,
      title: "Secret",
      startedAt: T0,
      completedAt: null,
      updatedAt: T0,
      label: "GitHub Token",
      reason: "Needed for API",
      url: "https://github.com/settings/tokens",
      fields: [],
    };
    const baseProj = makeProjection(
      "thread-1",
      {
        runtimeRequests: [req],
        turnItems: [secretItem],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: "thread-1",
            sourceItemId: secretItem.id,
            item: secretItem,
          },
        ],
      },
      { title: "Secret & Missing" },
    );

    useCockpitStore.setState({
      getTurnItem,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        synchronized: true,
        snapshotGeneration: 1,
        threadId: "thread-1",
        projection: baseProj,
      },
      shell: {
        ...createInitialShellState(),
        synchronized: true,
        threadsById: { "thread-1": makeThreadShell("thread-1") },
      },
    });

    await act(async () => {
      root.render(<NeedsYouTray threadId="thread-1" />);
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(1);

    // Snapshot replaces the projection mid-fetch (generation 1 -> 2), then old fetch resolves.
    await act(async () => {
      useCockpitStore.setState((state) => ({
        activeThread: {
          ...state.activeThread,
          snapshotGeneration: 2,
          projection: { ...baseProj },
        },
      }));
      resolveFirstFetch({ item: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTurnItem).toHaveBeenCalledTimes(2);

    // Switch to the SecretRequestCard tab and check inline host + title on "Open setup".
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    act(() => {
      tabs[1]!.click();
    });
    const openSetup = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Open setup"),
    );
    expect(openSetup?.getAttribute("title")).toBe("https://github.com/settings/tokens");
    expect(openSetup?.textContent).toContain("github.com");
  });
});
