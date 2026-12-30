import type {
  WireOrchestrationV2ThreadProjection,
  WireOrchestrationV2UserInputQuestion,
} from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makeProjection, makeThreadShell, T0 } from "../testUtils/cockpitDataFixtures.ts";
import { useCockpitStore } from "./cockpitStore.ts";
import {
  buildSecretRequestAnswerPayload,
  buildUserInputAnswersPayload,
  clearQuestionDraft,
  createInitialQuestionDrafts,
  resetQuestionDraftsForTest,
  updateQuestionDraft,
  updateQuestionUploads,
  validateQuestionDrafts,
  type QuestionUpload,
} from "./questionDrafts.ts";
import { createInitialShellState } from "./shellReducer.ts";
import { createInitialActiveThreadState } from "./threadSync.ts";

function makeQuestion(
  overrides: Partial<WireOrchestrationV2UserInputQuestion> = {},
): WireOrchestrationV2UserInputQuestion {
  return {
    id: "q1",
    header: "Choice",
    question: "Pick one",
    options: [
      { label: "Alpha", value: "alpha", description: "First option" },
      { label: "Beta", value: "beta", description: "Second option" },
    ],
    multiSelect: false,
    required: true,
    ...overrides,
  };
}

function makeReadyUpload(id: string, attachmentId: string): QuestionUpload {
  return {
    id,
    questionId: "q1",
    file: new File(["data"], "notes.txt", { type: "text/plain" }),
    status: "ready",
    attachment: {
      type: "file",
      id: attachmentId,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
    },
  };
}

function makePendingProjection(
  threadId: string,
  requestId: string,
  status: "pending" | "resolved" = "pending",
): WireOrchestrationV2ThreadProjection {
  return makeProjection(threadId, {
    runtimeRequests: [
      {
        id: requestId,
        nodeId: "node-1",
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status,
        responseCapability: { type: "live", providerSessionId: "sess-1" },
        createdAt: T0,
        resolvedAt: status === "resolved" ? T0 : null,
      },
    ],
  });
}

describe("questionDrafts pure helpers", () => {
  it("initializes drafts from initialAnswer matching option value, label, or custom text", () => {
    const questions = [
      makeQuestion({ id: "by-value", initialAnswer: " beta " }),
      makeQuestion({ id: "by-label", initialAnswer: "Alpha" }),
      makeQuestion({ id: "custom", initialAnswer: "Gamma override" }),
      makeQuestion({ id: "blank", initialAnswer: "   " }),
    ];

    expect(createInitialQuestionDrafts(questions)).toEqual({
      "by-value": { selected: ["beta"], customText: "" },
      "by-label": { selected: ["alpha"], customText: "" },
      custom: { selected: [], customText: "Gamma override" },
      blank: { selected: [], customText: "" },
    });
  });

  it("validates required questions against selections, trimmed custom text, and attachments", () => {
    const questions = [
      makeQuestion({ id: "q-selected", required: true }),
      makeQuestion({ id: "q-custom", required: true }),
      makeQuestion({ id: "q-attachment", required: true }),
      makeQuestion({ id: "q-optional", required: false }),
      makeQuestion({ id: "q-missing", required: true }),
    ];
    const drafts = {
      "q-selected": { selected: ["alpha"], customText: "" },
      "q-custom": { selected: [], customText: "  hello  " },
      "q-attachment": { selected: [], customText: "   " },
      "q-optional": { selected: [], customText: "" },
      "q-missing": { selected: [], customText: "   " },
    };

    expect(validateQuestionDrafts(questions, drafts, new Set(["q-attachment"]))).toEqual([
      "q-missing",
    ]);
  });

  it("builds single-select and multi-select answer payloads for live and message modes", () => {
    const questions = [
      makeQuestion({ id: "single-selected", multiSelect: false }),
      makeQuestion({ id: "single-custom-wins", multiSelect: false }),
      makeQuestion({ id: "multi-combined", multiSelect: true }),
      makeQuestion({ id: "multi-optional-empty", multiSelect: true, required: false }),
      makeQuestion({ id: "multi-required-empty", multiSelect: true, required: true }),
    ];
    const drafts = {
      "single-selected": { selected: ["alpha"], customText: "" },
      "single-custom-wins": { selected: ["alpha"], customText: "  custom  " },
      "multi-combined": { selected: ["alpha", "beta"], customText: " extra " },
      "multi-optional-empty": { selected: [], customText: "" },
      "multi-required-empty": { selected: [], customText: "" },
    };

    expect(buildUserInputAnswersPayload(questions, drafts)).toEqual({
      "single-selected": "alpha",
      "single-custom-wins": "custom",
      "multi-combined": ["alpha", "beta", "extra"],
      "multi-optional-empty": [],
    });

    expect(buildUserInputAnswersPayload(questions, drafts, { responseMode: "message" })).toEqual({
      "single-selected": "alpha",
      "single-custom-wins": "custom",
      "multi-combined": ["alpha", "beta", "extra"],
      "multi-optional-empty": [],
      "multi-required-empty": [],
    });
  });

  it("builds single-value and multi-field secret request payloads and rejects blanks", () => {
    expect(buildSecretRequestAnswerPayload({}, "  ", {})).toBeNull();
    expect(buildSecretRequestAnswerPayload({}, "token-123", {})).toEqual({
      type: "save",
      secret: "token-123",
    });

    const multi = {
      fields: [
        { name: "user", label: "User", secret: false },
        { name: "pass", label: "Pass", secret: true },
      ],
    };
    expect(buildSecretRequestAnswerPayload(multi, "", { user: "alice", pass: "  " })).toBeNull();
    expect(buildSecretRequestAnswerPayload(multi, "", { user: "alice", pass: "s3cr3t" })).toEqual({
      type: "save",
      values: { user: "alice", pass: "s3cr3t" },
    });
  });
});

describe("questionDrafts store lifecycle and reconciliation", () => {
  const originalState = useCockpitStore.getState();

  beforeEach(() => {
    resetQuestionDraftsForTest();
    useCockpitStore.setState(originalState, true);
    useCockpitStore.getState().reset();
  });

  afterEach(() => {
    resetQuestionDraftsForTest();
    useCockpitStore.setState(originalState, true);
    useCockpitStore.getState().reset();
  });

  it("deletes ready pending attachments on clearQuestionDraft while ignoring uploading/failed ones", () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ deletePendingAttachment });
    const key = JSON.stringify(["thread-1", "req-1"]);
    const file = new File(["x"], "a.txt", { type: "text/plain" });

    updateQuestionUploads(
      key,
      () => [
        makeReadyUpload("u-ready", "att-ready-1"),
        { id: "u-uploading", questionId: "q1", file, status: "uploading" },
        { id: "u-failed", questionId: "q1", file, status: "failed", error: "too large" },
      ],
      "item-q-1",
    );

    clearQuestionDraft(key);
    expect(deletePendingAttachment).toHaveBeenCalledExactlyOnceWith("att-ready-1");

    // Second clear is a no-op.
    clearQuestionDraft(key);
    expect(deletePendingAttachment).toHaveBeenCalledTimes(1);
  });

  it("clears drafts automatically when the active projection marks the request closed", () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    const key = JSON.stringify(["thread-1", "req-1"]);
    useCockpitStore.setState({
      deletePendingAttachment,
      activeThreadId: "thread-1",
      activeThread: {
        ...createInitialActiveThreadState(),
        threadId: "thread-1",
        projection: makePendingProjection("thread-1", "req-1", "pending"),
      },
    });
    updateQuestionUploads(key, () => [makeReadyUpload("u-1", "att-1")]);

    useCockpitStore.setState((state) => ({
      activeThread: {
        ...state.activeThread,
        projection: makePendingProjection("thread-1", "req-1", "resolved"),
      },
    }));

    expect(deletePendingAttachment).toHaveBeenCalledExactlyOnceWith("att-1");
  });

  it("reconciles truncated shell summaries via getTurnItem and clears terminal items", async () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    const getTurnItem = vi.fn().mockResolvedValue({
      item: {
        id: "item-q-overflow",
        type: "user_input_request",
        threadId: "thread-bg",
        runId: "run-1",
        nodeId: "node-1",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: "Answered",
        startedAt: T0,
        completedAt: T0,
        updatedAt: T0,
        requestId: "req-overflow",
        questions: [],
      },
    });
    const key = JSON.stringify(["thread-bg", "req-overflow"]);

    useCockpitStore.setState({
      deletePendingAttachment,
      getTurnItem,
      shell: {
        ...createInitialShellState(),
        threadsById: {
          "thread-bg": makeThreadShell("thread-bg", {
            pendingOperatorActionCount: 2,
            pendingOperatorActions: [
              { id: "req-overflow", kind: "question", summary: "Overflow", createdAt: T0 },
            ],
          }),
        },
      },
    });
    updateQuestionDraft(
      key,
      (draft) => ({ ...draft, uploads: [makeReadyUpload("u-bg", "att-bg")] }),
      "item-q-overflow",
    );

    // Shell updates so req-overflow falls out of the truncated preview while count still exceeds preview length.
    useCockpitStore.setState((state) => ({
      shell: {
        ...state.shell,
        threadsById: {
          "thread-bg": makeThreadShell("thread-bg", {
            pendingOperatorActionCount: 3,
            pendingOperatorActions: [
              { id: "req-newer-1", kind: "approval", summary: "Newer", createdAt: T0 },
            ],
          }),
        },
      },
    }));

    await Promise.resolve();
    await Promise.resolve();

    expect(getTurnItem).toHaveBeenCalledWith("thread-bg", "item-q-overflow");
    expect(deletePendingAttachment).toHaveBeenCalledExactlyOnceWith("att-bg");
  });

  it("forgets drafts on reset without calling the server for the session that ended", () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ deletePendingAttachment });
    const key = JSON.stringify(["thread-1", "req-1"]);
    updateQuestionUploads(key, () => [makeReadyUpload("u-1", "att-1")]);
    useCockpitStore.getState().reset();
    clearQuestionDraft(key);
    expect(deletePendingAttachment).not.toHaveBeenCalled();
  });

  it("does not delete uploads while signed out", () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    useCockpitStore.setState({ authStatus: "unauthenticated", deletePendingAttachment });
    const key = JSON.stringify(["thread-1", "req-1"]);
    updateQuestionUploads(key, () => [makeReadyUpload("u-1", "att-1")]);
    clearQuestionDraft(key);
    expect(deletePendingAttachment).not.toHaveBeenCalled();
  });

  it("ignores a question lookup that answers after a reset", async () => {
    const deletePendingAttachment = vi.fn().mockResolvedValue(undefined);
    const lookup = Promise.withResolvers<unknown>();
    const getTurnItem = vi.fn(() => lookup.promise);
    const key = JSON.stringify(["thread-bg", "req-1"]);
    const shell = (count: number, ids: ReadonlyArray<string>) => ({
      ...createInitialShellState(),
      threadsById: {
        "thread-bg": makeThreadShell("thread-bg", {
          pendingOperatorActionCount: count,
          pendingOperatorActions: ids.map((id) => ({
            id,
            kind: "question" as const,
            summary: id,
            createdAt: T0,
          })),
        }),
      },
    });
    useCockpitStore.setState({
      deletePendingAttachment,
      getTurnItem: getTurnItem as never,
      shell: shell(2, ["req-1"]),
    });
    updateQuestionUploads(key, () => [makeReadyUpload("u-1", "att-1")], "item-1");
    useCockpitStore.setState({ shell: shell(3, ["req-2"]) });
    expect(getTurnItem).toHaveBeenCalledOnce();

    useCockpitStore.getState().reset();
    updateQuestionUploads(key, () => [makeReadyUpload("u-2", "att-2")], "item-1");
    lookup.resolve({ item: { type: "user_input_request", status: "completed" } });
    await lookup.promise;
    await Promise.resolve();
    expect(deletePendingAttachment).not.toHaveBeenCalled();
    clearQuestionDraft(key);
    expect(deletePendingAttachment).toHaveBeenCalledExactlyOnceWith("att-2");
  });
});
