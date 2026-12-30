import type { ModelSelection, ProjectId } from "@hobotnica/contracts";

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
  correctionCue?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}
