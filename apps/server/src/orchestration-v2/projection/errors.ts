import { ThreadId } from "@hobotnica/contracts";
import * as Schema from "effect/Schema";

export class ProjectionStoreApplyEventError extends Schema.TaggedError<ProjectionStoreApplyEventError>()(
  "ProjectionStoreApplyEventError",
  {
    eventType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to apply orchestration projection event ${this.eventType}.`;
  }
}

export class ProjectionStoreSetupError extends Schema.TaggedError<ProjectionStoreSetupError>()(
  "ProjectionStoreSetupError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "Failed to initialize orchestration projection store.";
  }
}

export class ProjectionStoreThreadNotFoundError extends Schema.TaggedError<ProjectionStoreThreadNotFoundError>()(
  "ProjectionStoreThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `No orchestration projection exists for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreReadError extends Schema.TaggedError<ProjectionStoreReadError>()(
  "ProjectionStoreReadError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read orchestration projection for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreInvalidCursorError extends Schema.TaggedError<ProjectionStoreInvalidCursorError>()(
  "ProjectionStoreInvalidCursorError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `The page cursor for thread ${this.threadId} is not valid.`;
  }
}

export const ProjectionStoreV2Error = Schema.Union([
  ProjectionStoreSetupError,
  ProjectionStoreApplyEventError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
  ProjectionStoreInvalidCursorError,
]);
export type ProjectionStoreV2Error = typeof ProjectionStoreV2Error.Type;

export const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
export const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);
export const isProjectionStoreInvalidCursorError = Schema.is(ProjectionStoreInvalidCursorError);
