import type { ModelSelection, ProjectId } from "@hobotnica/contracts";
import type * as Duration from "effect/Duration";

export interface ChangeProducer {
  readonly model: string;
  readonly harness?: string | undefined;
}

export interface ThreadTitleForkSource {
  title: string;
  history: string;
}

export interface TranscriptCleanupInput {
  cwd: string;
  transcript: string;
  draftContext?: string | undefined;
  language?: string | undefined;
  dictionaryTerms?: ReadonlyArray<string> | undefined;
  contextHints?: ReadonlyArray<string> | undefined;
  correctionCue?: string | undefined;
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}
