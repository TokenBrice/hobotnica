import { rootSession } from "./chatWorkspace.ts";
import { create } from "zustand";
import { useCockpitStore } from "./cockpitStore.ts";
import type {
  WireSendableChatAttachment,
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2UserInputQuestion,
  WireProviderUserInputAnswers,
  WireSecretRequestAnswer,
} from "@hobotnica/contracts/cockpitWireTypes";

export type QuestionUpload = {
  readonly id: string;
  readonly questionId: string;
  readonly file: File;
} & (
  | { readonly status: "uploading" }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "ready"; readonly attachment: WireSendableChatAttachment }
);

interface QuestionDraft {
  readonly uploads: readonly QuestionUpload[];
  readonly itemId?: string | undefined;
  readonly answers?: Readonly<Record<string, QuestionDraftAnswer>>;
  readonly attempt?: { readonly payload: string; readonly commandId: string } | undefined;
}

const emptyDraft: QuestionDraft = { uploads: [] };
const questionDrafts = create<Readonly<Record<string, QuestionDraft>>>(() => ({}));
const reconcilingDrafts = new Map<string, boolean>();
let sessionEpoch = useCockpitStore.getState().getVoiceRuntime().epoch;

export function useQuestionDraft(key: string) {
  return questionDrafts((state) => state[key] ?? emptyDraft);
}

export function resetQuestionDraftsForTest(): void {
  questionDrafts.setState({}, true);
  reconcilingDrafts.clear();
}

export function updateQuestionDraft(
  key: string,
  update: (draft: QuestionDraft) => QuestionDraft,
  itemId?: string,
) {
  questionDrafts.setState((state) => {
    const current = state[key] ?? emptyDraft;
    const updated = update(current);
    if (updated === current) return state;
    const next =
      itemId !== undefined && updated.itemId !== itemId ? { ...updated, itemId } : updated;
    return { ...state, [key]: next };
  });
}

export function updateQuestionUploads(
  key: string,
  update: (uploads: readonly QuestionUpload[]) => readonly QuestionUpload[],
  itemId?: string,
) {
  updateQuestionDraft(
    key,
    (draft) => {
      const uploads = update(draft.uploads);
      return uploads === draft.uploads ? draft : { ...draft, uploads };
    },
    itemId,
  );
}

export function deleteQuestionUpload(attachmentId: string) {
  const { authStatus, deletePendingAttachment } = useCockpitStore.getState();
  if (authStatus === "unauthenticated") return;
  void deletePendingAttachment(attachmentId).catch(() => undefined);
}

export function clearQuestionDraft(key: string) {
  const state = questionDrafts.getState();
  const draft = state[key];
  if (draft === undefined) return;
  const { [key]: _removed, ...rest } = state;
  questionDrafts.setState(rest, true);
  for (const upload of draft.uploads) {
    if (upload.status === "ready") deleteQuestionUpload(upload.attachment.id);
  }
}

function isTerminalTurnItem(item: WireOrchestrationV2TurnItem | null): boolean {
  return (
    item === null ||
    item.completedAt !== null ||
    item.status === "completed" ||
    item.status === "failed" ||
    item.status === "cancelled" ||
    item.status === "interrupted" ||
    (item.type === "user_input_request" && item.questionAnswer !== undefined)
  );
}

function projectionRequestStatus(
  state: ReturnType<typeof useCockpitStore.getState>,
  threadId: string,
  requestId: string,
): "pending" | "closed" | "unloaded" {
  const projections = [
    rootSession(state, threadId).projection,
    state.inspectedChild.activeThread.projection,
  ];
  let matched = false;
  for (const projection of projections) {
    if (projection === null || projection.thread.id !== threadId) continue;
    matched = true;
    if (
      projection.thread.deletedAt !== null ||
      !projection.runtimeRequests.some(
        (request) => request.id === requestId && request.status === "pending",
      )
    ) {
      return "closed";
    }
  }
  return matched ? "pending" : "unloaded";
}

function reconcileDraftFromServer(key: string, threadId: string, requestId: string) {
  if (reconcilingDrafts.has(key)) {
    reconcilingDrafts.set(key, true);
    return;
  }
  reconcilingDrafts.set(key, false);
  const epoch = sessionEpoch;
  const draft = questionDrafts.getState()[key];
  const itemId = draft?.itemId ?? `turn-item:runtime-request:${encodeURIComponent(requestId)}`;
  void useCockpitStore
    .getState()
    .getTurnItem(threadId, itemId)
    .then(
      (result) => {
        if (epoch !== sessionEpoch || questionDrafts.getState()[key] === undefined) return;
        if (isTerminalTurnItem(result.item)) {
          clearQuestionDraft(key);
        }
      },
      () => undefined,
    )
    .finally(() => {
      if (epoch !== sessionEpoch) return;
      const rerun = reconcilingDrafts.get(key) === true;
      reconcilingDrafts.delete(key);
      if (!rerun || questionDrafts.getState()[key] === undefined) return;
      const latest = useCockpitStore.getState();
      const status = projectionRequestStatus(latest, threadId, requestId);
      if (status === "closed") {
        clearQuestionDraft(key);
        return;
      }
      if (status === "pending") return;
      const thread = latest.shell.threadsById[threadId];
      if (thread === undefined || thread.deletedAt !== null) {
        clearQuestionDraft(key);
        return;
      }
      const actions = thread.pendingOperatorActions ?? [];
      const listed =
        thread.pendingRuntimeRequest?.id === requestId ||
        actions.some((action) => action.id === requestId);
      if (listed) return;
      if ((thread.pendingOperatorActionCount ?? actions.length) <= actions.length) {
        clearQuestionDraft(key);
        return;
      }
      reconcileDraftFromServer(key, threadId, requestId);
    });
}

useCockpitStore.subscribe((state, previous) => {
  // Drafts and their files belong to the session that ended. Deleting uploads through the store
  // here would open a new connection for the session that just closed.
  const { epoch } = state.getVoiceRuntime();
  if (epoch !== sessionEpoch) {
    sessionEpoch = epoch;
    reconcilingDrafts.clear();
    questionDrafts.setState({}, true);
    return;
  }
  const shellChanged = state.shell !== previous.shell;
  const projections = [
    [state.activeThread.projection, previous.activeThread.projection],
    [state.inspectedChild.activeThread.projection, previous.inspectedChild.activeThread.projection],
  ] as const;
  if (
    !shellChanged &&
    state.rootThreadsById === previous.rootThreadsById &&
    projections.every(([next, prior]) => next === prior)
  )
    return;

  for (const key of Object.keys(questionDrafts.getState())) {
    const [threadId, requestId]: [string, string] = JSON.parse(key);
    const projectionStatus = projectionRequestStatus(state, threadId, requestId);
    if (projectionStatus === "closed") {
      clearQuestionDraft(key);
      continue;
    }
    if (projectionStatus === "pending") continue;
    const thread = state.shell.threadsById[threadId];
    const previousThread = previous.shell.threadsById[threadId];
    if (thread === previousThread) continue;
    if (thread === undefined || thread.deletedAt !== null) {
      clearQuestionDraft(key);
      continue;
    }
    const actions = thread.pendingOperatorActions ?? [];
    const listed =
      thread.pendingRuntimeRequest?.id === requestId ||
      actions.some((action) => action.id === requestId);
    if (listed) continue;
    if ((thread.pendingOperatorActionCount ?? actions.length) <= actions.length) {
      clearQuestionDraft(key);
    } else {
      reconcileDraftFromServer(key, threadId, requestId);
    }
  }
});

export interface QuestionDraftAnswer {
  readonly selected: ReadonlyArray<string>;
  readonly customText: string;
}

export function createInitialQuestionDrafts(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
): Readonly<Record<string, QuestionDraftAnswer>> {
  const drafts: Record<string, QuestionDraftAnswer> = {};
  for (const question of questions) {
    const initial = question.initialAnswer?.trim() ?? "";
    if (initial.length === 0) {
      drafts[question.id] = { selected: [], customText: "" };
      continue;
    }
    const matchingOption = question.options.find(
      (opt) => opt.value === initial || opt.label === initial,
    );
    if (matchingOption !== undefined) {
      drafts[question.id] = {
        selected: [matchingOption.value ?? matchingOption.label],
        customText: "",
      };
    } else {
      drafts[question.id] = { selected: [], customText: initial };
    }
  }
  return drafts;
}

export function validateQuestionDrafts(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
  drafts: Readonly<Record<string, QuestionDraftAnswer>>,
  attachmentAnswerIds?: ReadonlySet<string>,
): ReadonlyArray<string> {
  const missingIds: string[] = [];
  for (const question of questions) {
    const required = question.required ?? true;
    if (!required) continue;
    const draft = drafts[question.id];
    const hasSelected = (draft?.selected.length ?? 0) > 0;
    const hasCustom = (draft?.customText.trim().length ?? 0) > 0;
    if (!hasSelected && !hasCustom && !attachmentAnswerIds?.has(question.id)) {
      missingIds.push(question.id);
    }
  }
  return missingIds;
}

export interface BuildUserInputAnswersOptions {
  readonly responseMode?: "live" | "message";
}

export function buildUserInputAnswersPayload(
  questions: ReadonlyArray<WireOrchestrationV2UserInputQuestion>,
  drafts: Readonly<Record<string, QuestionDraftAnswer>>,
  options?: BuildUserInputAnswersOptions,
): WireProviderUserInputAnswers {
  const answers: Record<string, string | ReadonlyArray<string>> = {};
  for (const question of questions) {
    const draft = drafts[question.id] ?? { selected: [], customText: "" };
    const custom = draft.customText.trim();
    if (question.multiSelect) {
      const combined = custom.length > 0 ? [...draft.selected, custom] : [...draft.selected];
      if (combined.length > 0) {
        answers[question.id] = combined;
      } else if (options?.responseMode === "message" || question.required === false) {
        answers[question.id] = [];
      }
    } else if (custom.length > 0) {
      answers[question.id] = custom;
    } else if (draft.selected[0] !== undefined) {
      answers[question.id] = draft.selected[0];
    }
  }
  return answers;
}

export function buildSecretRequestAnswerPayload(
  item: Pick<WireOrchestrationV2SecretRequestTurnItem, "fields">,
  singleValue: string,
  fieldValues: Readonly<Record<string, string>>,
): WireSecretRequestAnswer | null {
  if (item.fields && item.fields.length > 0) {
    const values: Record<string, string> = {};
    for (const field of item.fields) {
      const raw = fieldValues[field.name] ?? "";
      if (raw.trim().length === 0) return null;
      values[field.name] = raw;
    }
    return { type: "save", values };
  }
  if (singleValue.trim().length === 0) return null;
  return { type: "save", secret: singleValue };
}
