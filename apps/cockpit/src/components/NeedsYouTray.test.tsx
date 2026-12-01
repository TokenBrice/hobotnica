import type {
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2TurnItem,
  WireServerConfig,
  WireServerSettings,
} from "@hobotnica/contracts/cockpitWireTypes";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useCockpitStore } from "../state/cockpitStore.ts";
import { createInitialActiveThreadState } from "../state/threadSync.ts";
import { NeedsYouTray } from "./NeedsYouTray.tsx";
import { Timeline } from "./Timeline.tsx";

const T0 = "2026-11-27T10:00:00.000Z";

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
