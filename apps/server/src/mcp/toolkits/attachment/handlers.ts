import { stableStringify } from "@hobotnica/shared/relaySigning";
import * as Digest from "effect/crypto/Digest";
import type { Tool } from "effect/ai";
import * as KeyedLock from "../../../lib/KeyedLock.ts";
import { ATTACHMENT_SEND_MESSAGE_PREFIX } from "../../../orchestration-v2/Orchestrator.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { isNetworkPath } from "@hobotnica/shared/path";
import { imageMimeType } from "@hobotnica/shared/image";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Mime from "effect/http/Mime";
import * as Project from "../../../project/ProjectService.ts";
import * as ServerConfig from "../../../config.ts";
import { makeIsServerInternalPath } from "../../../security/serverInternalPaths.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import {
  isFilesystemRoot,
  makeManagedWorktreeFileExclusion,
  managedWorktreesDirectories,
} from "../../../worktreesDirectory.ts";
import { isWithinRoot } from "../../../workspace/KnownWorkspaces.ts";
import { browserArtifactThreadDirectoryName } from "../../../assets/browserArtifactPaths.ts";
import {
  mediaFileRevision,
  openMediaFile,
  readMediaFileBytes,
  statMediaFile,
} from "../../../assets/MediaFile.ts";
import { markdownMediaMimeType } from "../../../assets/MarkdownMedia.ts";
import { attachmentFileExtension, createPendingAttachmentId } from "../../../attachmentStore.ts";
import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  type ChatAttachment,
  type CommandId,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  MessageId,
  OrchestratorMcpFailure,
} from "@hobotnica/contracts";
import * as Clock from "effect/Clock";
import { TaskFolderStore } from "../../../workspace/TaskFolderStore.ts";
import * as Effect from "effect/Effect";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Upload from "../../../assets/AttachmentUpload.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  isThreadManagementError,
  stableCommandId,
  threadManagementFailure,
} from "../../orchestrator/access.ts";
import {
  assertSendableThread,
  dispatchFailure,
  newCommandId,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { AttachmentToolkit } from "./tools.ts";

const attachmentSendIds = Effect.fn("AttachmentToolkit.sendIds")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadId: string,
  input: Tool.Parameters<typeof AttachmentToolkit.tools.hobotnica_thread_send_attachments>,
) {
  if (input.clientRequestId === undefined) {
    const commandId = yield* newCommandId();
    return { commandId, messageId: MessageId.make(commandId) };
  }
  const requestKey = input.clientRequestId;
  const commandId = stableCommandId({ scope, requestKey, operation: "thread-send-attachments" });
  // Fingerprint before staging and claiming replace the caller's paths and upload IDs.
  const bytes = new TextEncoder().encode(
    stableStringify([
      commandId,
      threadId,
      input.message ?? "",
      input.attachments ?? [],
      input.localPaths ?? [],
    ]),
  );
  const digest = yield* Digest.Digest.use((crypto) => crypto.digestHex(Digest.sha256, bytes)).pipe(
    Effect.provide(Digest.layerWebCrypto),
  );
  return { commandId, messageId: MessageId.make(`${ATTACHMENT_SEND_MESSAGE_PREFIX}${digest}`) };
});

export function resolveAttachmentReferences(
  requested: ReadonlyArray<ChatAttachment>,
  stored: ReadonlyArray<ChatAttachment>,
) {
  const owned = new Map(stored.map((attachment) => [attachment.id, attachment]));
  return Effect.forEach(requested, (attachment) => {
    const canonical = Claims.attachmentIsPendingUpload(attachment)
      ? attachment
      : owned.get(attachment.id);
    return canonical === undefined
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Attachments must be pending uploads or already belong to the target thread.",
          }),
        )
      : Effect.succeed(canonical);
  });
}

/** The 24-hour sweep starts at upload completion, possibly one upload-URL lifetime after issue. */
const UPLOAD_OWNER_TTL_MS = 24 * 60 * 60 * 1000 + ATTACHMENT_UPLOAD_URL_TTL_MS;

const uploadOwner = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope) => scope.thread?.threadId ?? scope.requestNamespace),
);

export const stageLocalAttachment = Effect.fn("AttachmentToolkit.stageLocal")(function* (
  requested: string,
  workspaceRoot: string | null,
  artifactRoot: string,
  artifactParent: string,
  pendingIds: string[],
  additionalRoots: ReadonlyArray<{ readonly named: string; readonly canonical: string }> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const internal = yield* makeIsServerInternalPath;
  const denied = new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Local attachments must be regular, single-link files in the caller's workspace or preview artifact folder.",
  });
  if (!path.isAbsolute(requested) || isNetworkPath(requested) || requested.includes("\0"))
    return yield* denied;
  const named = path.resolve(requested);
  const realPath = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => null));
  const real = yield* realPath(named);
  if (real === null || (yield* internal(real))) return yield* denied;
  const realArtifactParent = yield* realPath(artifactParent);
  if (
    isWithinRoot(path, named, artifactParent) ||
    (realArtifactParent !== null && isWithinRoot(path, real, realArtifactParent))
  ) {
    const parent = yield* realPath(path.dirname(artifactParent));
    const expectedParent =
      parent === null ? null : path.join(parent, path.basename(artifactParent));
    const expectedRoot =
      expectedParent === null ? null : path.join(expectedParent, path.basename(artifactRoot));
    if (
      realArtifactParent === null ||
      realArtifactParent !== expectedParent ||
      expectedRoot === null ||
      !isWithinRoot(path, named, artifactRoot) ||
      !isWithinRoot(path, real, expectedRoot)
    )
      return yield* denied;
  } else {
    const excludesWorktree = yield* Effect.flatten(makeManagedWorktreeFileExclusion);
    const matching = yield* Effect.filter(
      [
        ...(workspaceRoot === null ? [] : [{ named: workspaceRoot, canonical: null }]),
        ...additionalRoots,
      ],
      ({ named: lexical, canonical }) =>
        Effect.gen(function* () {
          const root = yield* realPath(lexical);
          return (
            root !== null &&
            (canonical === null || root === canonical) &&
            (isWithinRoot(path, named, lexical) || isWithinRoot(path, named, root)) &&
            isWithinRoot(path, real, root) &&
            !excludesWorktree(real, root)
          );
        }),
    );
    if (matching.length === 0) return yield* denied;
  }
  const file = yield* openMediaFile(real, undefined, true).pipe(Effect.mapError(() => denied));
  if (file === null) return yield* denied;
  const name = path.basename(named);
  const mime = Option.getOrElse(Mime.getType(name), () => "application/octet-stream");
  const expectedImage = imageMimeType({ name, mimeType: mime });
  const image =
    expectedImage === null
      ? null
      : yield* markdownMediaMimeType(file, path.extname(name).toLowerCase()).pipe(
          Effect.mapError(() => denied),
        );
  const type = image === null ? "file" : "image";
  const mimeType = image ?? (expectedImage === null ? mime : "application/octet-stream");
  const sizeBytes = Number(file.info.size);
  const max =
    type === "image" ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  if (name.length > 255 || name.trim() !== name || sizeBytes < 1 || sizeBytes > max)
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Local attachment name or size exceeds the attachment limits.",
    });
  const id = createPendingAttachmentId(type === "file" ? attachmentFileExtension(name) : undefined);
  const body = yield* readMediaFileBytes(real, file, sizeBytes).pipe(Effect.mapError(() => denied));
  const after = yield* statMediaFile(real, file).pipe(Effect.mapError(() => denied));
  if (after.nlink !== 1n || mediaFileRevision(after) !== mediaFileRevision(file.info))
    return yield* denied;
  pendingIds.push(id);
  const staged = yield* Upload.storeAttachmentUpload(
    {
      version: 1,
      kind: "attachment-upload",
      attachmentId: id,
      expiresAt: 0,
      type,
      name,
      mimeType,
      sizeBytes,
    },
    body,
  );
  if (!staged.ok)
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: staged.detail,
      retryable: staged.status >= 500,
    });
  return {
    type,
    id: ChatAttachmentId.make(id),
    name,
    mimeType,
    sizeBytes,
  } satisfies ChatAttachment;
}, Effect.scoped);

export const layer = McpToolAccess.toLayer(
  AttachmentToolkit,
  Effect.gen(function* () {
    const assetSigner = yield* AssetSigner.AssetSigner;
    const sends = yield* KeyedLock.make<CommandId>();
    const uploadOwners = new Map<string, { readonly owner: string; readonly issuedAt: number }>();
    return {
      // A pending upload belongs to its caller until a send claims it, so
      // linked callers may stage the uploads their own sends need.
      hobotnica_attachment_prepare_upload: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const result = yield* Upload.issueAttachmentUploadUrl(input.upload).pipe(
              Effect.provideService(AssetSigner.AssetSigner, assetSigner),
              Effect.mapError(unavailable),
            );
            const now = yield* Clock.currentTimeMillis;
            for (const [id, entry] of uploadOwners) {
              if (now - entry.issuedAt > UPLOAD_OWNER_TTL_MS) uploadOwners.delete(id);
            }
            uploadOwners.set(result.attachmentId, { owner: yield* uploadOwner, issuedAt: now });
            const { origin } = yield* McpInvocationContext.McpInvocationContext;
            return origin === undefined
              ? result
              : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
          }),
        { linkedCallers: "allowed" },
      ),
      hobotnica_attachment_discard: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            if (uploadOwners.get(input.attachmentId)?.owner !== (yield* uploadOwner)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Only the caller that prepared a pending upload can discard it.",
              });
            }
            yield* Upload.deletePendingAttachment(input.attachmentId);
            uploadOwners.delete(input.attachmentId);
            return {};
          }),
        { linkedCallers: "allowed" },
      ),
      hobotnica_thread_send_attachments: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const { caller, projection, scope, threads } = yield* readThread(input.threadId);
            yield* assertSendableThread(projection.thread, caller?.id);
            if (projection.thread.archivedAt !== null)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Unarchive the target thread before sending attachments.",
              });
            const { commandId, messageId } = yield* attachmentSendIds(
              scope,
              projection.thread.id,
              input,
            );
            const send = {
              projectId: projection.thread.projectId,
              threadId: projection.thread.id,
              commandId,
              messageId,
              ...(caller === undefined ? {} : { senderThreadId: caller.id }),
              text: input.message ?? "",
              mode: "auto",
              createdBy: "agent",
              creationSource: "mcp",
            } as const;
            const pendingIds: string[] = [];
            const attempt = Effect.gen(function* () {
              if (input.clientRequestId !== undefined) {
                if (yield* threads.hasReceipt(commandId))
                  return yield* threads.sendToThread({ ...send, attachments: [] });
                // Replaying a pre-upgrade key must not send its message a second time.
                const legacy = stableCommandId({
                  scope,
                  requestKey: input.clientRequestId,
                  operation: `thread-send-attachments:${projection.thread.id}`,
                });
                if (yield* threads.hasReceipt(legacy))
                  return yield* threads.sendToThread({
                    ...send,
                    commandId: legacy,
                    messageId: MessageId.make(legacy),
                    attachments: [],
                  });
              }
              const requested = input.attachments ?? [];
              const uploaded = requested.every(Claims.attachmentIsPendingUpload)
                ? requested
                : yield* threads.getProjectThreadRecords(send, ["messages"]).pipe(
                    Effect.flatMap(({ messages }) =>
                      resolveAttachmentReferences(
                        requested,
                        messages.flatMap((message) => message.attachments),
                      ),
                    ),
                  );
              const localPaths = input.localPaths ?? [];
              if (localPaths.length === 0)
                return yield* ThreadMessageIntake.sendToThread({ ...send, attachments: uploaded });
              if (caller === undefined)
                return yield* new OrchestratorMcpFailure({
                  code: "thread_credential_required",
                  message: "Local attachments require a calling thread workspace.",
                });
              const config = yield* ServerConfig.ServerConfig;
              const projects = yield* Project.ProjectService;
              const path = yield* Path.Path;
              const workspace =
                caller.worktreePath ??
                (yield* projects.getById(caller.projectId).pipe(
                  Effect.map((project) =>
                    Option.getOrNull(Option.map(project, (value) => value.workspaceRoot)),
                  ),
                  Effect.mapError(unavailable),
                ));
              const artifactParent = path.resolve(config.browserArtifactsDir);
              const artifactRoot = path.join(
                artifactParent,
                browserArtifactThreadDirectoryName(caller.id),
              );
              const folders = Option.getOrUndefined(yield* Effect.serviceOption(TaskFolderStore));
              const folder =
                folders === undefined || caller.worktreePath === null
                  ? null
                  : yield* folders
                      .findContaining(caller.worktreePath)
                      .pipe(Effect.mapError(unavailable));
              const additionalRoots = yield* Effect.gen(function* () {
                if (
                  folder === null ||
                  folder.projectId !== caller.projectId ||
                  folder.projectPath !== caller.worktreePath
                )
                  return [];
                const fs = yield* FileSystem.FileSystem;
                const isRecordedDirectory = Effect.fnUntraced(
                  function* (named: string, canonical: string) {
                    const stat = yield* fs.lstat(named);
                    return stat.type === "Directory" && (yield* fs.realPath(named)) === canonical;
                  },
                  Effect.orElseSucceed(() => false),
                );
                if (!(yield* isRecordedDirectory(folder.root, folder.realRoot))) return [];
                const settings = yield* ServerSettings.ServerSettingsService;
                const saved = yield* settings.getSettings.pipe(Effect.option);
                if (Option.isNone(saved)) return [];
                const managedRoots = yield* Effect.forEach(
                  managedWorktreesDirectories(
                    saved.value,
                    config.worktreesDir,
                    path,
                    yield* HostProcess.HomeDirectory,
                  ),
                  (directory) => fs.realPath(directory).pipe(Effect.option),
                );
                if (
                  !managedRoots.some(
                    (managed) =>
                      Option.isSome(managed) &&
                      !isFilesystemRoot(managed.value, path) &&
                      folder.realRoot !== managed.value &&
                      isWithinRoot(path, folder.realRoot, managed.value),
                  )
                )
                  return [];
                const checkouts = [
                  folder.projectPath,
                  ...folder.repositories.map(({ worktreePath }) => worktreePath),
                ];
                return yield* Effect.filter(
                  checkouts
                    .filter((named) => isWithinRoot(path, named, folder.root))
                    .map((named) => ({
                      named,
                      canonical: path.resolve(folder.realRoot, path.relative(folder.root, named)),
                    })),
                  ({ named, canonical }) => isRecordedDirectory(named, canonical),
                );
              });
              const local = yield* Effect.forEach(localPaths, (file) =>
                stageLocalAttachment(
                  file,
                  folder === null ? workspace : null,
                  artifactRoot,
                  artifactParent,
                  pendingIds,
                  additionalRoots,
                ),
              );
              return yield* ThreadMessageIntake.sendToThread({
                ...send,
                attachments: [...uploaded, ...local],
              });
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  Effect.forEach(pendingIds, Upload.deletePendingAttachment, { discard: true }),
                ),
              ),
              Effect.mapError((error) =>
                error._tag === "OrchestratorCommandIdConflictError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message:
                        "This clientRequestId already identifies another send. Use a new key for a new message.",
                    })
                  : error._tag === "OrchestratorMcpFailure"
                    ? error
                    : error._tag === "AttachmentClaimError"
                      ? new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: error.message,
                        })
                      : isThreadManagementError(error)
                        ? threadManagementFailure(error)
                        : dispatchFailure(error, { supportsClientRequestId: true }),
              ),
            );
            // Claims precede the thread dispatch lock. Only one attempt needs to read or stage the files.
            const result = yield* input.clientRequestId === undefined
              ? attempt
              : sends.withLock(commandId, attempt);
            for (const attachment of input.attachments ?? []) {
              if (Claims.attachmentIsPendingUpload(attachment)) {
                uploadOwners.delete(attachment.id);
              }
            }
            return {
              threadId: projection.thread.id,
              messageId: result.message.id,
              runId: result.run.id,
              status: result.run.status,
            };
          }),
      ),
    };
  }),
);
