import type {
  WireChatFileAttachment,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2TurnItem,
  WireServerConfig,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { CockpitRpcError } from "../wire/rpcClient.ts";
import { CommandRow } from "./CommandRow.tsx";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { Timeline } from "./Timeline.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

function setNativeInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeQuestionProjection(
  questions: Extract<WireOrchestrationV2TurnItem, { type: "user_input_request" }>["questions"],
): WireOrchestrationV2ThreadProjection {
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: "thread-1",
      projectId: "proj-1",
      title: "Needs You Test",
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
      forkedFrom: null,
      createdAt: T0,
      updatedAt: T0,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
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
    messages: [],
    plans: [],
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
    checkpointScopes: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: T0,
  };
}

describe("NeedsYouTray question box", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useCockpitStore.getState().reset();
    localStorage.clear();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useCockpitStore.getState().reset();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])(
    "gates secret card references and keeps settings refreshes from changing the answer (%s)",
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
      const { serverConfig } = useCockpitStore.getState();
      const settings = {
        secretProviders: {
          vault: { kind: "onePassword", label: "Work vault" },
          other: { kind: "onePassword", label: "Personal vault" },
          unsupported: { kind: "unknown", label: "Unknown vault" },
        },
      } as unknown as WireServerSettings;
      const enableReferences = (secretProviders: WireServerSettings["secretProviders"]) =>
        act(() =>
          useCockpitStore.setState({
            serverConfig: {
              ...serverConfig,
              settings: { ...settings, secretProviders },
              config: {
                ...(multiple
                  ? { secretRequestFieldReferences: true }
                  : { secretRequestReferences: true }),
                secretProviderKinds: ["onePassword"],
              } as unknown as WireServerConfig,
            },
          }),
        );
      useCockpitStore.setState({
        activeThreadId: threadId,
        activeThread: {
          ...createInitialActiveThreadState(),
          threadId,
          projection: { ...question, runtimeRequests: [], turnItems: [item] },
        },
        serverConfig: {
          ...serverConfig,
          settings,
          config: {
            ...(multiple
              ? { secretRequestReferences: true }
              : { secretRequestFieldReferences: true }),
            secretProviderKinds: ["onePassword"],
          } as unknown as WireServerConfig,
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
      const literalInputs = [
        ...container.querySelectorAll<HTMLInputElement>('input[type="password"]'),
      ];
      expect(literalInputs).toHaveLength(multiple ? 2 : 1);
      literalInputs.forEach((input, index) => fill(input, `literal-${index}`));
      expect(button("Use secret provider")).toBeUndefined();
      const { vault, unsupported } = settings.secretProviders;
      enableReferences({ unsupported: unsupported! });
      expect(button("Use secret provider")).toBeUndefined();
      enableReferences(settings.secretProviders);
      act(() => button("Use secret provider")!.click());
      expect(container.querySelectorAll("select")).toHaveLength(multiple ? 2 : 1);
      expect([...container.querySelector("select")!.options].map((option) => option.value)).toEqual(
        ["vault", "other"],
      );
      act(() => button("Enter value manually")!.click());
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(
        "literal-0",
      );
      await act(async () => button("Submit")!.click());
      expect(answerSecretRequest).toHaveBeenLastCalledWith({
        threadId,
        turnItemId: item.id,
        answer: multiple
          ? { type: "save", values: { login: "literal-0", token: "literal-1" } }
          : { type: "save", secret: "literal-0" },
      });
      act(() => button("Use secret provider")!.click());
      await act(async () => button("Submit")!.click());
      expect(answerSecretRequest).toHaveBeenCalledTimes(1);
      const provider = container.querySelector("select")!;
      act(() => {
        provider.value = "other";
        provider.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const referenceInputs = [
        ...container.querySelectorAll<HTMLInputElement>('input[placeholder="Provider reference"]'),
      ];
      referenceInputs.forEach((input, index) => fill(input, ` vault://item/${index} `));
      enableReferences({ vault: vault! });
      expect(provider.selectedOptions[0]?.textContent).toBe("Provider unavailable");
      expect(button("Submit")?.disabled).toBe(true);
      await act(async () => button("Submit")!.click());
      expect(answerSecretRequest).toHaveBeenCalledTimes(1);
      act(() => {
        provider.value = "vault";
        provider.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => button("Submit")!.click());
      const first = { provider: "vault", reference: "vault://item/0" };
      expect(answerSecretRequest).toHaveBeenLastCalledWith({
        threadId,
        turnItemId: item.id,
        answer: multiple
          ? {
              type: "reference",
              references: {
                login: first,
                token: { provider: "vault", reference: "vault://item/1" },
              },
            }
          : { type: "reference", reference: first },
      });
      act(() => button("Enter value manually")!.click());
      [...container.querySelectorAll<HTMLInputElement>('input[type="password"]')].forEach((input) =>
        fill(input, "earlier draft"),
      );
      act(() => button("Use secret provider")!.click());
      enableReferences({ unsupported: unsupported! });
      expect(container.querySelector("select")).toBeNull();
      expect(container.querySelector('input[type="password"]')).toBeNull();
      expect(button("Submit")?.disabled).toBe(true);
      await act(async () => button("Submit")!.click());
      expect(answerSecretRequest).toHaveBeenCalledTimes(2);
      act(() => button("Enter value manually")!.click());
      expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
      expect(button("Submit")?.disabled).toBe(true);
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
      setNativeInputValue(feedback(), "Too broad");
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
    act(() => image?.closest("button")?.click());
    expect(onOpenImage).toHaveBeenCalledWith([{ src: firstUrl, name: attachment.name }], 0);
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
