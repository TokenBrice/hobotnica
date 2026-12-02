import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  HOBOTNICA_PROJECT_FILE_NAME,
  PersistedProjectFile,
  PROJECT_FILE_NAMES,
  type ProjectFile,
} from "@hobotnica/contracts";
import { fromLenientJson } from "@hobotnica/shared/schemaJson";

const decodeProjectFileJson = Schema.decodeEffect(fromLenientJson(PersistedProjectFile));
const decodeLegacyProjectFileJson = Schema.decodeEffect(
  fromLenientJson(
    PersistedProjectFile.mapFields(({ verifyGates: _proposalOnly, ...legacy }) => legacy),
  ),
);

export class ProjectFileLoadError extends Schema.TaggedError<ProjectFileLoadError>()(
  "ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const fileName = this.filePath.split(/[\\/]/u).at(-1) || HOBOTNICA_PROJECT_FILE_NAME;
    return `Failed to ${this.operation} ${fileName} at ${this.filePath}.`;
  }
}

export class ProjectFileLoader extends Context.Service<
  ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<ProjectFile>>;
  }
>()("hobotnica/project/ProjectFileLoader") {}

const logProjectFileLoadError = (error: ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: ProjectFileLoader["Service"]["load"] = Effect.fn("ProjectFileLoader.load")(
    function* (workspaceRoot) {
      for (const fileName of PROJECT_FILE_NAMES) {
        const filePath = path.join(workspaceRoot, fileName);
        const raw = yield* fileSystem.readFileString(filePath).pipe(
          Effect.asSome,
          Effect.catchTags({
            PlatformError: (error) =>
              error.reason._tag === "NotFound"
                ? Effect.succeed(Option.none<string>())
                : logProjectFileLoadError(
                    new ProjectFileLoadError({
                      operation: "read",
                      workspaceRoot,
                      filePath,
                      cause: error,
                    }),
                  ).pipe(Effect.as(Option.none<string>())),
          }),
        );
        if (Option.isNone(raw)) continue;
        const decode =
          fileName === HOBOTNICA_PROJECT_FILE_NAME
            ? decodeProjectFileJson
            : decodeLegacyProjectFileJson;
        return yield* decode(raw.value).pipe(
          Effect.asSome,
          Effect.catchTags({
            SchemaError: (error) =>
              logProjectFileLoadError(
                new ProjectFileLoadError({
                  operation: "decode",
                  workspaceRoot,
                  filePath,
                  cause: error,
                }),
              ).pipe(Effect.as(Option.none<ProjectFile>())),
          }),
        );
      }
      return Option.none<ProjectFile>();
    },
  );

  return ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(ProjectFileLoader, make);
