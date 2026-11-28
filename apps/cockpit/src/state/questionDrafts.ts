import type {
  WireOrchestrationV2SecretRequestTurnItem,
  WireOrchestrationV2UserInputQuestion,
  WireProviderUserInputAnswers,
  WireSecretRequestAnswer,
} from "@hobotnica/contracts/cockpitWireTypes";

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
): ReadonlyArray<string> {
  const missingIds: string[] = [];
  for (const question of questions) {
    const required = question.required ?? true;
    if (!required) continue;
    const draft = drafts[question.id];
    const hasSelected = (draft?.selected.length ?? 0) > 0;
    const hasCustom = (draft?.customText.trim().length ?? 0) > 0;
    if (!hasSelected && !hasCustom) {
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
