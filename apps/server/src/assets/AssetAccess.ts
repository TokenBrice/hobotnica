// @effect-diagnostics nodeBuiltinImport:off -- Effect Digest only hashes whole buffers.
import * as NodeCrypto from "node:crypto";
import type { AssetCreateMarkdownMediaUrlsInput, AssetResource } from "@hobotnica/contracts";
import {
  AssetAttachmentNotFoundError,
  AssetSourceControlMediaUrlValidationError,
  AssetPreviewTypeValidationError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetSigningKeyLoadError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  AssetWorkspacePathValidationError,
  AssetWorkspaceResolutionError,
  AssetWorkspaceRootNormalizationError,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
  NativeAppIconReference,
  TurnItemId,
  EnvironmentThemeId,
} from "@hobotnica/contracts";
import {
  hostPreviewMimeTypeFromExtension,
  isWorkspaceAudioPreviewPath,
  isWorkspacePreviewEntryPath,
  isWorkspaceVideoPreviewPath,
  WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
} from "@hobotnica/shared/filePreview";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
  type ImageDimensions,
} from "@hobotnica/shared/imageDimensions";
import { MCP_APP_MAX_HTML_BYTES } from "@hobotnica/shared/mcpApp";
import { isNetworkPath } from "@hobotnica/shared/path";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  toolOutputImages,
} from "@hobotnica/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { base64UrlDecodeUtf8, base64UrlEncode } from "../security/utils.ts";
import * as AssetSigner from "./AssetSigner.ts";
import { makeIsServerInternalPath } from "../security/serverInternalPaths.ts";
import { parseAttachmentFileExtension, resolveAttachmentFileById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import { chatMarkdownImageSources } from "@hobotnica/shared/markdownText";
import { expandHomePath } from "@hobotnica/provider-core/server/pathExpansion";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import * as NativeAppIconResolver from "./NativeAppIconResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { extractIcnsPng } from "./icns.ts";
import {
  mediaFileRevision,
  openMediaFile,
  readMediaFileBytes,
  realPathWithoutNativeResolver,
  statMediaFile,
  streamMediaFile,
  type OpenMediaFile,
} from "./MediaFile.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../provider/acp/AntigravityProfilePaths.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { browserArtifactThreadDirectoryName } from "./browserArtifactPaths.ts";
import { markdownMediaMimeType } from "./MarkdownMedia.ts";
import * as WorkspacePreviewRevisions from "./WorkspacePreviewRevisions.ts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { WORKSPACE_IMAGE_PREVIEW_EXTENSIONS } from "@hobotnica/shared/mediaPreview";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@hobotnica/shared/wireConstants";

export { PROJECT_FAVICON_FALLBACK_MARKER };

const PROJECT_FAVICON_EXTENSIONS = [...WORKSPACE_IMAGE_PREVIEW_EXTENSIONS, ".icns"] as const;

function isProjectFaviconPath(path: string): boolean {
  const literalPath = path.toLowerCase();
  return PROJECT_FAVICON_EXTENSIONS.some((extension) => literalPath.endsWith(extension));
}

export const ASSET_ROUTE_PREFIX = "/api/assets";

const ASSET_TOKEN_TTL_MS = 60 * 60 * 1000;
const MARKDOWN_MEDIA_TTL_MS = 45 * 60 * 1000;
const ANTIGRAVITY_NATIVE_SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_ANTIGRAVITY_SUBAGENT_BRAIN_ROOTS = 64;
const ANTIGRAVITY_LOOKUP_CONCURRENCY = 4;
const PROJECT_FAVICON_TOKEN_BUCKET_MS = 30 * 60 * 1000;
const HTML_ATTACHMENT_TOKEN_BUCKET_MS = 30 * 60 * 1000;
const PROJECT_FAVICON_VERSION_PREFIX = "v";
const PROJECT_FAVICON_ICNS_MIN_SIZE = 96;
const INLINE_VIDEO_MIME_TYPE_PATTERN = /^video\/[\w!#$&^.+-]+$/i;
// Use server-assigned attachment extensions, never client MIME types.
const INLINE_PREVIEW_MIME_TYPES: Record<string, string> = {
  svg: "image/svg+xml",
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
};
const inlinePreviewMimeTypeForExtension = (extension: string) =>
  INLINE_PREVIEW_MIME_TYPES[extension] ??
  hostPreviewMimeTypeFromExtension(`.${extension}`) ??
  undefined;
const PREVIEW_ASSET_EXTENSIONS = new Set([
  ...WORKSPACE_BROWSER_PREVIEW_EXTENSIONS,
  // Keep HTML dependency grants independent of newly supported file viewers.
  ".avif",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp",
  ".m4v",
  ".mp4",
  ".ogv",
  ".webm",
  ".aac",
  ".flac",
  ".m4a",
  ".mp3",
  ".oga",
  ".ogg",
  ".opus",
  ".wav",
  ".css",
  ".js",
  ".mjs",
  ".otf",
  ".ttf",
  ".woff",
  ".woff2",
]);

const isPreviewDependencyPath = (filePath: string, path: Path.Path) =>
  filePath.length > 0 &&
  !filePath.includes("\0") &&
  !filePath.split(/[\\/]/).some((segment) => segment.startsWith(".")) &&
  PREVIEW_ASSET_EXTENSIONS.has(path.extname(filePath).toLowerCase());

const AssetClaimsSchema = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file"),
    workspaceRoot: Schema.String,
    baseRelativePath: Schema.String,
    /** The opened page, which the files it requests are tracked under; absent on older URLs. */
    entryFileName: Schema.optionalKey(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("workspace-file-exact"),
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    device: Schema.String,
    inode: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("media-file-exact"),
    filePath: Schema.String,
    download: Schema.optionalKey(Schema.Boolean),
    device: Schema.String,
    inode: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("markdown-media"),
    filePath: Schema.String,
    device: Schema.String,
    inode: Schema.String,
    mimeType: Schema.String,
    fileRevision: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("attachment"),
    attachmentId: Schema.String,
    download: Schema.optionalKey(Schema.Boolean),
    fileName: Schema.optionalKey(Schema.String),
    mimeType: Schema.optionalKey(Schema.String),
    renderIntent: Schema.optionalKey(Schema.Literal("mcp-app")),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("project-favicon"),
    workspaceRoot: Schema.String,
    relativePath: Schema.NullOr(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("project-favicon-external"),
    filePath: Schema.String,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("native-app-icon"),
    app: NativeAppIconReference,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("environment-theme-background"),
    themeId: EnvironmentThemeId,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal("tool-output-image"),
    threadId: ThreadId,
    itemId: TurnItemId,
    index: Schema.Number,
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    kind: Schema.Literal(SOURCE_CONTROL_MEDIA_ASSET),
    /** A host's `fetchUrl`, narrowed at mint time; the signature is what keeps it there. */
    url: Schema.String,
    cwd: Schema.String,
    repository: Schema.optionalKey(Schema.String),
    expiresAt: Schema.Number,
  }),
]);
type AssetClaims = typeof AssetClaimsSchema.Type;

const AssetClaimsJson = Schema.fromJsonString(AssetClaimsSchema);
const decodeAssetClaims = Schema.decodeUnknownOption(AssetClaimsJson);
const encodeAssetClaims = Schema.encodeSync(AssetClaimsJson);

export type ResolvedAsset =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly download?: boolean;
      readonly fileName?: string;
      readonly mimeType?: string;
      readonly file?: OpenMediaFile;
      readonly markdownMediaRevision?: string;
      readonly renderIntent?: "mcp-app" | "file-preview";
    }
  | {
      readonly kind: "bytes";
      readonly bytes: Uint8Array;
      readonly mimeType: string;
    }
  | {
      readonly kind: "source-control-media";
      readonly url: string;
      readonly cwd: string;
      readonly repository?: string;
      readonly expiresAt: number;
    };

function decodeClaims(encodedPayload: string): AssetClaims | null {
  try {
    return Option.getOrNull(decodeAssetClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

function decodeRelativePath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export const readMcpAppHtml = Effect.fn("AssetAccess.readMcpAppHtml")(function* (
  filePath: string,
  file?: OpenMediaFile,
) {
  // Allow space for stored CSP tags, but bound reads if the attachment grows after minting.
  const limit = MCP_APP_MAX_HTML_BYTES + 128 * 1024;
  if (file) {
    const bytes = yield* readMediaFileBytes(filePath, file, limit + 1);
    return bytes.byteLength > limit ? null : bytes;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const chunks = yield* Stream.runCollect(fileSystem.stream(filePath, { bytesToRead: limit + 1 }));
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (size > limit) return null;
  const bytes = new Uint8Array(size);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  return bytes;
});

function isCanonicalImageBase64(value: string): boolean {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const length = value.length - padding;
  if (length === 0 || (padding > 0 && value.length % 4 !== 0)) return false;
  if (/[^A-Za-z0-9+/_-]/.test(value.slice(0, length))) return false;

  // Buffer accepts both alphabets but ignores nonzero unused bits in the last sextet.
  switch (length % 4) {
    case 0:
      return true;
    case 2:
      return "AQgw".includes(value[length - 1]!);
    case 3:
      return "AEIMQUYcgkosw048".includes(value[length - 1]!);
    default:
      return false;
  }
}

const readToolOutputImage = Effect.fn("AssetAccess.readToolOutputImage")(function* (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly index: number;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const item = yield* orchestrator.getTurnItem(input);
  const image =
    item?.type === "dynamic_tool" ? toolOutputImages(item.output)[input.index] : undefined;
  if (
    image?.data === undefined ||
    image.data.length === 0 ||
    image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
  )
    return null;
  const base64 = image.data.replace(/[\t\n\r ]/g, "");
  // Older storage caps could leave a truncation marker inside the image's base64 field.
  return isCanonicalImageBase64(base64) ? { mimeType: image.mimeType, base64 } : null;
});

function toolImageDimensions(base64: string) {
  const headerLength = Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3) * 4;
  const header = Buffer.from(base64.slice(0, headerLength), "base64");
  const dimensions = readImageDimensions(header);
  // JPEG frame headers can follow arbitrarily many metadata segments.
  return dimensions === null &&
    base64.length > headerLength &&
    header[0] === 0xff &&
    header[1] === 0xd8
    ? readImageDimensions(Buffer.from(base64, "base64"))
    : dimensions;
}

const projectFaviconRevision = Effect.fn("AssetAccess.projectFaviconRevision")(function* (
  filePath: string,
) {
  const file = yield* openMediaFile(filePath);
  if (!file) return null;
  const hash = NodeCrypto.createHash("sha256");
  const size = file.info.size;
  if (size > 0n) {
    const stream = streamMediaFile(file, 0n, size);
    if (!stream) return null;
    const bytesRead = yield* Stream.runFold(
      stream,
      () => 0n,
      (total, chunk) => {
        hash.update(chunk);
        return total + BigInt(chunk.byteLength);
      },
    );
    if (bytesRead !== size) return null;
  }
  const after = yield* statMediaFile(filePath, file);
  return mediaFileRevision(after) === mediaFileRevision(file.info) ? hash.digest("hex") : null;
}, Effect.scoped);

// Browsers cannot draw .icns; serve its embedded PNG.
const projectFaviconAsset = Effect.fn("AssetAccess.projectFaviconAsset")(function* (
  filePath: string,
) {
  // Checked again here: a link can be repointed after its URL was issued.
  if (!isProjectFaviconPath(filePath)) return null;
  if (!filePath.toLowerCase().endsWith(".icns")) {
    return { kind: "file", path: filePath } satisfies ResolvedAsset;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const bytes = yield* fileSystem.readFile(filePath).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to read project icon image.", { filePath, cause }),
    ),
    Effect.orElseSucceed(() => null),
  );
  const png = bytes ? extractIcnsPng(bytes, PROJECT_FAVICON_ICNS_MIN_SIZE) : null;
  return png
    ? ({ kind: "bytes", bytes: png, mimeType: "image/png" } satisfies ResolvedAsset)
    : null;
});

const resolveCanonicalFile = Effect.fn("AssetAccess.resolveCanonicalFile")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const nativeCanonicalFile = yield* ProjectFaviconResolver.optionOnNotFound(
    fileSystem.realPath(filePath),
  );
  // Windows' native realpath returns ENOENT on drives without a mount-manager name
  // (some USB and RAM-disk drivers) although the file is readable.
  const canonicalFile = Option.isSome(nativeCanonicalFile)
    ? nativeCanonicalFile.value
    : yield* realPathWithoutNativeResolver(filePath);
  if (canonicalFile === null) return null;

  const info = yield* ProjectFaviconResolver.optionOnNotFound(fileSystem.stat(canonicalFile));
  if (Option.isNone(info) || info.value.type !== "File") return null;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  return (yield* isServerInternalPath(canonicalFile)) ? null : canonicalFile;
});

const resolveCanonicalWorkspaceFile = Effect.fn("AssetAccess.resolveCanonicalWorkspaceFile")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    /** The HTML entry's folder, relative to the root, when serving one of its dependencies. */
    readonly previewBaseRelativePath?: string;
    /** The request is for the opened page itself, which may be a link to elsewhere in the root. */
    readonly previewEntry?: boolean;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const resolved = yield* workspacePaths.resolveRelativePathWithinRoot(input).pipe(
      Effect.asSome,
      Effect.catchTags({
        WorkspacePathOutsideRootError: () => Effect.succeedNone,
      }),
    );
    if (Option.isNone(resolved)) return null;

    const [canonicalRoot, canonicalFile] = yield* Effect.all([
      ProjectFaviconResolver.optionOnNotFound(fileSystem.realPath(input.workspaceRoot)),
      ProjectFaviconResolver.optionOnNotFound(fileSystem.realPath(resolved.value.absolutePath)),
    ]);
    if (Option.isNone(canonicalRoot) || Option.isNone(canonicalFile)) return null;

    const path = yield* Path.Path;
    const relative = path.relative(canonicalRoot.value, canonicalFile.value);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;

    if (input.previewBaseRelativePath !== undefined) {
      // The opened entry's own folder may be hidden; nothing below it may.
      const canonicalBase = yield* ProjectFaviconResolver.optionOnNotFound(
        fileSystem.realPath(path.join(canonicalRoot.value, input.previewBaseRelativePath)),
      );
      const belowBase = Option.isSome(canonicalBase)
        ? path.relative(canonicalBase.value, canonicalFile.value)
        : "..";
      const outsideBase = belowBase.startsWith("..") || path.isAbsolute(belowBase);
      // Only the opened page may resolve outside its folder; the files it loads may not.
      if (outsideBase && input.previewEntry !== true) return null;
      if (!isPreviewDependencyPath(outsideBase ? relative : belowBase, path)) return null;
    }

    const info = yield* ProjectFaviconResolver.optionOnNotFound(
      fileSystem.stat(canonicalFile.value),
    );
    if (Option.isNone(info) || info.value.type !== "File") return null;
    const isServerInternalPath = yield* makeIsServerInternalPath;
    return (yield* isServerInternalPath(canonicalFile.value)) ? null : canonicalFile.value;
  },
);

const resolveCanonicalWorkspaceFileForRequest = (input: {
  readonly workspaceRoot: string;
  readonly relativePath: string;
  readonly previewBaseRelativePath?: string;
  readonly previewEntry?: boolean;
}) =>
  resolveCanonicalWorkspaceFile(input).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to resolve canonical asset path.", {
        workspaceRoot: input.workspaceRoot,
        relativePath: input.relativePath,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

const HEADER_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const readImageDimensionsFromOpenFile = (filePath: string, file: OpenMediaFile) =>
  readMediaFileBytes(filePath, file, IMAGE_DIMENSIONS_HEADER_BYTES).pipe(
    Effect.map(readImageDimensions),
    Effect.orElseSucceed((): ImageDimensions | null => null),
  );

// Non-blocking open prevents swapped-in FIFOs from hanging the request.
const readImageDimensionsFromHeader = (filePath: string) =>
  openMediaFile(filePath).pipe(
    Effect.flatMap((file) =>
      file === null ? Effect.succeed(null) : readImageDimensionsFromOpenFile(filePath, file),
    ),
    Effect.scoped,
    Effect.orElseSucceed((): ImageDimensions | null => null),
  );

const finalizeAbsoluteMediaFileAsset = Effect.fn("AssetAccess.finalizeAbsoluteMediaFileAsset")(
  function* (input: {
    readonly requestedPath: string;
    readonly expectedCanonicalPath?: string;
    readonly workspaceRoot: string | undefined;
    readonly resource: AssetResource;
    readonly expiresAt: number;
  }) {
    const path = yield* Path.Path;
    // Resolving a network path makes Windows sign in to its host with the
    // user's NTLM credentials, so only the thread's own project may be on a share.
    // Windows reads a `\\?\` path as written, `..` included, so the lookup gets
    // the resolved path this check approved.
    const requestedPath = path.resolve(input.requestedPath);
    if (
      isNetworkPath(input.requestedPath) &&
      (input.workspaceRoot === undefined ||
        !isWithinRoot(path, requestedPath, path.resolve(input.workspaceRoot)))
    ) {
      return yield* new AssetWorkspaceAssetNotFoundError({
        resource: input.resource,
        checkedPath: input.requestedPath,
      });
    }
    const canonicalFile = yield* resolveCanonicalFile(requestedPath).pipe(
      Effect.mapError(
        (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
      ),
    );
    // The workspace caller pins its containment-checked path; never follow a
    // replacement symlink to a different file during this second resolution.
    if (
      !canonicalFile ||
      (input.expectedCanonicalPath !== undefined && canonicalFile !== input.expectedCanonicalPath)
    ) {
      return yield* new AssetWorkspaceAssetNotFoundError({
        resource: input.resource,
        checkedPath: input.requestedPath,
      });
    }
    const download =
      (input.resource._tag === "media-file" || input.resource._tag === "draft-workspace-file") &&
      input.resource.disposition === "attachment";
    if (!download && hostPreviewMimeTypeFromExtension(path.extname(canonicalFile)) === null) {
      return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
    }
    const wantsDimensions = HEADER_IMAGE_EXTENSIONS.has(path.extname(canonicalFile).toLowerCase());
    const opened = yield* openMediaFile(canonicalFile).pipe(
      Effect.flatMap((file) =>
        file === null
          ? Effect.succeed(null)
          : Effect.map(
              wantsDimensions
                ? readImageDimensionsFromOpenFile(canonicalFile, file)
                : Effect.succeed(null),
              (dimensions) => ({
                identity: { device: file.info.dev.toString(), inode: file.info.ino.toString() },
                fileRevision: mediaFileRevision(file.info),
                dimensions,
              }),
            ),
      ),
      Effect.scoped,
      Effect.mapError(
        (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
      ),
    );
    if (!opened) {
      return yield* new AssetWorkspaceAssetNotFoundError({
        resource: input.resource,
        checkedPath: input.requestedPath,
      });
    }
    return {
      claims: {
        version: 1 as const,
        kind: "media-file-exact" as const,
        filePath: canonicalFile,
        ...(download ? { download: true } : {}),
        ...opened.identity,
        expiresAt: input.expiresAt,
      },
      fileName: path.basename(canonicalFile),
      fileRevision: opened.fileRevision,
      imageDimensions: opened.dimensions,
    };
  },
);

const finalizeWorkspaceFileAsset = Effect.fn("AssetAccess.finalizeWorkspaceFileAsset")(
  function* (input: {
    readonly workspaceRoot: string;
    readonly requestedPath: string;
    readonly resource: AssetResource;
    readonly expiresAt: number;
  }) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const relativePath = path.isAbsolute(input.requestedPath)
      ? path.relative(input.workspaceRoot, input.requestedPath)
      : input.requestedPath;
    const resolved = yield* workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot: input.workspaceRoot, relativePath })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspacePathValidationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
    const isDraftMedia =
      input.resource._tag === "draft-workspace-file" &&
      (input.resource.disposition === "attachment" ||
        isWorkspaceAudioPreviewPath(resolved.relativePath) ||
        isWorkspaceVideoPreviewPath(resolved.relativePath));
    if (!isDraftMedia && !isWorkspacePreviewEntryPath(resolved.relativePath)) {
      return yield* new AssetPreviewTypeValidationError({
        resource: input.resource,
      });
    }
    const canonicalFile = yield* resolveCanonicalWorkspaceFile({
      workspaceRoot: input.workspaceRoot,
      relativePath: resolved.relativePath,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceAssetInspectionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    if (!canonicalFile) {
      return yield* new AssetWorkspaceAssetNotFoundError({
        resource: input.resource,
      });
    }
    if (isDraftMedia) {
      return yield* finalizeAbsoluteMediaFileAsset({
        ...input,
        requestedPath: canonicalFile,
        expectedCanonicalPath: canonicalFile,
      });
    }
    // The response type follows the file a link points at, so that file must be previewable too.
    if (!isWorkspacePreviewEntryPath(canonicalFile)) {
      return yield* new AssetPreviewTypeValidationError({
        resource: input.resource,
      });
    }
    const canonicalWorkspaceRoot = yield* fileSystem.realPath(input.workspaceRoot).pipe(
      Effect.mapError(
        (cause) =>
          new AssetWorkspaceResolutionError({
            resource: input.resource,
            cause,
          }),
      ),
    );
    const wantsDimensions = HEADER_IMAGE_EXTENSIONS.has(
      path.extname(resolved.relativePath).toLowerCase(),
    );
    if (!/\.html?$/i.test(resolved.relativePath)) {
      const opened = yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* openMediaFile(canonicalFile).pipe(
            Effect.mapError(
              (cause) =>
                new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
            ),
          );
          if (file === null) {
            return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
          }
          return {
            device: file.info.dev.toString(),
            inode: file.info.ino.toString(),
            dimensions: wantsDimensions
              ? yield* readImageDimensionsFromOpenFile(canonicalFile, file)
              : null,
          };
        }),
      );
      return {
        claims: {
          version: 1 as const,
          kind: "workspace-file-exact" as const,
          workspaceRoot: canonicalWorkspaceRoot,
          relativePath: resolved.relativePath,
          device: opened.device,
          inode: opened.inode,
          expiresAt: input.expiresAt,
        },
        fileName: path.basename(resolved.relativePath),
        imageDimensions: opened.dimensions,
        fileRevision: undefined,
      };
    }
    const revisions = yield* WorkspacePreviewRevisions.WorkspacePreviewRevisions;
    return {
      claims: {
        version: 1 as const,
        kind: "workspace-file" as const,
        workspaceRoot: canonicalWorkspaceRoot,
        baseRelativePath: path.dirname(resolved.relativePath),
        entryFileName: path.basename(resolved.relativePath),
        expiresAt: input.expiresAt,
      },
      fileName: path.basename(resolved.relativePath),
      imageDimensions: null,
      fileRevision: yield* revisions.revision({
        workspaceRoot: canonicalWorkspaceRoot,
        entryRelativePath: resolved.relativePath,
      }),
    };
  },
);

export const issueAssetUrl = Effect.fn("AssetAccess.issueAssetUrl")(function* (input: {
  readonly resource: AssetResource;
  readonly workspaceRoot?: string;
  readonly projectFaviconPath?: string;
  /** Where a cloned project's checkout stands, while the clone tracker still knows it. */
  readonly projectCheckout?: "pending" | "cloned";
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  let expiresAt = (yield* Clock.currentTimeMillis) + ASSET_TOKEN_TTL_MS;
  let claims: AssetClaims;
  let fileName: string;
  let sourcePath: string | undefined;
  let imageDimensions: ImageDimensions | null = null;
  let fileRevision: string | undefined;

  switch (input.resource._tag) {
    case "markdown-media":
      return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
    case "media-file": {
      let requestedPath = expandHomePath(
        yield* toHostDrivePath(input.resource.path),
        yield* HostProcess.HomeDirectory,
      );
      if (!path.isAbsolute(requestedPath)) {
        if (!input.workspaceRoot) {
          return yield* new AssetWorkspaceContextNotFoundError({ resource: input.resource });
        }
        const workspaceRoot = yield* workspacePaths
          .normalizeWorkspaceRoot(input.workspaceRoot)
          .pipe(
            Effect.mapError(
              (cause) =>
                new AssetWorkspaceRootNormalizationError({ resource: input.resource, cause }),
            ),
          );
        requestedPath = path.resolve(workspaceRoot, requestedPath);
      }
      const finalized = yield* finalizeAbsoluteMediaFileAsset({
        requestedPath,
        workspaceRoot: input.workspaceRoot,
        resource: input.resource,
        expiresAt,
      });
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "workspace-file": {
      if (!input.workspaceRoot) {
        return yield* new AssetWorkspaceContextNotFoundError({
          resource: input.resource,
        });
      }
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const finalized = yield* finalizeWorkspaceFileAsset({
        workspaceRoot,
        requestedPath: input.resource.path,
        resource: input.resource,
        expiresAt,
      });
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "draft-workspace-file": {
      const draftWorkspaceRoot = input.workspaceRoot ?? input.resource.cwd;
      const hostPath =
        input.resource.path.startsWith("~/") || input.resource.path.startsWith("~\\")
          ? expandHomePath(input.resource.path, yield* HostProcess.HomeDirectory)
          : yield* toHostDrivePath(input.resource.path);
      if (path.isAbsolute(hostPath)) {
        const finalized = yield* finalizeAbsoluteMediaFileAsset({
          requestedPath: hostPath,
          workspaceRoot: draftWorkspaceRoot,
          resource: input.resource,
          expiresAt,
        });
        claims = finalized.claims;
        fileName = finalized.fileName;
        imageDimensions = finalized.imageDimensions;
        fileRevision = finalized.fileRevision;
        break;
      }
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(draftWorkspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const finalized = yield* finalizeWorkspaceFileAsset({
        workspaceRoot,
        requestedPath: input.resource.path,
        resource: input.resource,
        expiresAt,
      });
      claims = finalized.claims;
      fileName = finalized.fileName;
      imageDimensions = finalized.imageDimensions;
      fileRevision = finalized.fileRevision;
      break;
    }
    case "attachment": {
      const config = yield* ServerConfig.ServerConfig;
      const attachmentPath = yield* resolveAttachmentFileById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: input.resource.attachmentId,
      });
      if (!attachmentPath) {
        return yield* new AssetAttachmentNotFoundError({
          resource: input.resource,
        });
      }
      const extension = parseAttachmentFileExtension(input.resource.attachmentId);
      const isGenericFile = extension !== null;
      const videoMimeType = input.resource.mimeType?.split(";", 1)[0]?.trim() ?? "";
      const isVideo = INLINE_VIDEO_MIME_TYPE_PATTERN.test(videoMimeType);
      const inlinePreviewMimeType =
        input.resource.disposition === "inline" && extension !== null
          ? inlinePreviewMimeTypeForExtension(extension)
          : undefined;
      if (!isGenericFile) {
        imageDimensions = yield* fileSystem.realPath(attachmentPath).pipe(
          Effect.flatMap(readImageDimensionsFromHeader),
          Effect.orElseSucceed(() => null),
        );
      }
      const download = isGenericFile && !isVideo && inlinePreviewMimeType === undefined;
      // A client-named type is kept only where it cannot make the bytes render as a document.
      const mimeType =
        inlinePreviewMimeType ??
        (isVideo ? videoMimeType : download ? input.resource.mimeType : undefined);
      claims = {
        version: 1,
        kind: "attachment",
        attachmentId: input.resource.attachmentId,
        ...(download ? { download: true } : {}),
        ...(input.resource.fileName !== undefined ? { fileName: input.resource.fileName } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(input.resource.renderIntent === "mcp-app" && inlinePreviewMimeType === "text/html"
          ? { renderIntent: "mcp-app" as const }
          : {}),
        expiresAt,
      };
      fileName = input.resource.fileName ?? path.basename(attachmentPath);
      break;
    }
    case "project-favicon": {
      const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(input.resource.cwd).pipe(
        Effect.mapError(
          (cause) =>
            new AssetWorkspaceRootNormalizationError({
              resource: input.resource,
              cause,
            }),
        ),
      );
      const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      // A lookup in a half-cloned checkout would cache a miss that outlives the clone.
      // Once it lands, a miss cached before (by enrichment) is stale too.
      if (input.projectCheckout === "cloned") yield* faviconResolver.invalidate(workspaceRoot);
      const faviconPath =
        input.projectCheckout === "pending"
          ? null
          : yield* faviconResolver
              .resolvePath(workspaceRoot, input.projectFaviconPath ?? undefined)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetProjectFaviconResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              );
      const isExternalOverride =
        faviconPath !== null &&
        input.projectFaviconPath !== undefined &&
        path.isAbsolute(input.projectFaviconPath) &&
        path.normalize(faviconPath) === path.normalize(input.projectFaviconPath);
      const relativePath =
        faviconPath && !isExternalOverride ? path.relative(workspaceRoot, faviconPath) : null;
      const sourceFaviconPath = isExternalOverride ? faviconPath : relativePath;
      if (sourceFaviconPath && !isProjectFaviconPath(sourceFaviconPath)) {
        return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
      }
      sourcePath = sourceFaviconPath ?? undefined;
      const canonicalFaviconPath = sourceFaviconPath
        ? yield* (
            isExternalOverride
              ? resolveCanonicalFile(sourceFaviconPath)
              : resolveCanonicalWorkspaceFile({ workspaceRoot, relativePath: sourceFaviconPath })
          ).pipe(
            Effect.mapError(
              (cause) =>
                new AssetProjectFaviconInspectionError({
                  resource: input.resource,
                  cause,
                }),
            ),
          )
        : null;
      if (sourceFaviconPath && !canonicalFaviconPath) {
        return yield* new AssetProjectFaviconNotFoundError({
          resource: input.resource,
        });
      }
      // A favicon link must resolve to an image file.
      if (canonicalFaviconPath && !isProjectFaviconPath(canonicalFaviconPath)) {
        return yield* new AssetPreviewTypeValidationError({ resource: input.resource });
      }
      claims =
        isExternalOverride && canonicalFaviconPath
          ? {
              version: 1,
              kind: "project-favicon-external",
              filePath: canonicalFaviconPath,
              expiresAt,
            }
          : {
              version: 1,
              kind: "project-favicon",
              workspaceRoot: yield* fileSystem.realPath(workspaceRoot).pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              ),
              relativePath,
              expiresAt,
            };
      if (sourceFaviconPath && canonicalFaviconPath) {
        const revision = yield* projectFaviconRevision(canonicalFaviconPath).pipe(
          Effect.mapError(
            (cause) => new AssetProjectFaviconInspectionError({ resource: input.resource, cause }),
          ),
        );
        if (revision === null) {
          return yield* new AssetProjectFaviconNotFoundError({ resource: input.resource });
        }
        fileName = `${PROJECT_FAVICON_VERSION_PREFIX}${revision}-${path.basename(sourceFaviconPath)}`;
      } else {
        fileName = PROJECT_FAVICON_FALLBACK_MARKER;
      }
      break;
    }
    case "tool-output-image": {
      const image = yield* readToolOutputImage(input.resource).pipe(
        Effect.mapError(
          (cause) => new AssetWorkspaceAssetInspectionError({ resource: input.resource, cause }),
        ),
      );
      if (image === null) {
        return yield* new AssetWorkspaceAssetNotFoundError({ resource: input.resource });
      }
      claims = {
        version: 1,
        kind: "tool-output-image",
        threadId: input.resource.threadId,
        itemId: input.resource.itemId,
        index: input.resource.index,
        expiresAt,
      };
      fileName = `image-${input.resource.index + 1}.${image.mimeType.slice("image/".length)}`;
      imageDimensions = toolImageDimensions(image.base64);
      break;
    }
    case "environment-theme-background": {
      // Published themes go to every client, so any client may read their backgrounds.
      claims = {
        version: 1,
        kind: "environment-theme-background",
        themeId: input.resource.themeId,
        expiresAt,
      };
      fileName = `${input.resource.themeId}-background`;
      break;
    }
    case "native-app-icon": {
      claims = {
        version: 1,
        kind: "native-app-icon",
        app: input.resource.app,
        expiresAt,
      };
      fileName = "native-app-icon.png";
      break;
    }
    case SOURCE_CONTROL_MEDIA_ASSET: {
      const media = sourceControlDefinitions.mediaUrl(input.resource.url);
      if (media === null) {
        return yield* new AssetSourceControlMediaUrlValidationError({});
      }
      const { _tag, ...resource } = input.resource;
      claims = {
        version: 1,
        kind: SOURCE_CONTROL_MEDIA_ASSET,
        ...resource,
        url: media.fetchUrl,
        expiresAt,
      };
      fileName = media.fileName;
      break;
    }
  }

  if (claims.kind === "project-favicon" || claims.kind === "project-favicon-external") {
    const issuedAt = yield* Clock.currentTimeMillis;
    expiresAt =
      (Math.floor(issuedAt / PROJECT_FAVICON_TOKEN_BUCKET_MS) + 2) *
      PROJECT_FAVICON_TOKEN_BUCKET_MS;
    claims = { ...claims, expiresAt };
  }
  if (claims.kind === "attachment" && claims.mimeType === "text/html") {
    // Stable URLs let immutable HTML reloads hit the cache; image retries need fresh URLs.
    expiresAt =
      Math.ceil(expiresAt / HTML_ATTACHMENT_TOKEN_BUCKET_MS) * HTML_ATTACHMENT_TOKEN_BUCKET_MS;
    claims = { ...claims, expiresAt };
  }
  return {
    ...(yield* signAssetUrl(claims, fileName, input.resource)),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    ...(imageDimensions !== null ? { imageDimensions } : {}),
    ...(fileRevision !== undefined ? { fileRevision } : {}),
  };
});

const signAssetUrl = Effect.fn("AssetAccess.signAssetUrl")(function* (
  claims: AssetClaims,
  fileName: string,
  resource: AssetResource,
) {
  const encodedPayload = base64UrlEncode(encodeAssetClaims(claims));
  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new AssetSigningKeyLoadError({ resource, cause })));
  return {
    relativeUrl: `${ASSET_ROUTE_PREFIX}/${encodedPayload}.${signature}/${encodeURIComponent(fileName)}`,
    expiresAt: claims.expiresAt,
  };
});

const resolveAntigravityBrainRoots = Effect.fn("AssetAccess.resolveAntigravityBrainRoots")(
  function* (ownerRecords: ProjectionRecords<"providerThreads" | "attempts">) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const antigravityProviderThreadIds = new Set<string>();
    const antigravitySessions = new Map<
      string,
      {
        readonly providerInstanceId: (typeof ownerRecords.providerThreads)[number]["providerInstanceId"];
        readonly sessionId: string;
      }
    >();
    for (const providerThread of ownerRecords.providerThreads) {
      if (providerThread.driver !== "antigravity") continue;
      antigravityProviderThreadIds.add(providerThread.id);
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      if (nativeId != null && ANTIGRAVITY_NATIVE_SESSION_ID.test(nativeId)) {
        antigravitySessions.set(`${providerThread.providerInstanceId}\0${nativeId}`, {
          providerInstanceId: providerThread.providerInstanceId,
          sessionId: nativeId,
        });
      }
    }
    for (const attempt of ownerRecords.attempts) {
      if (!antigravityProviderThreadIds.has(attempt.providerThreadId)) continue;
      const nativeId = attempt.nativeThreadId;
      if (nativeId !== undefined && ANTIGRAVITY_NATIVE_SESSION_ID.test(nativeId)) {
        antigravitySessions.set(`${attempt.providerInstanceId}\0${nativeId}`, {
          providerInstanceId: attempt.providerInstanceId,
          sessionId: nativeId,
        });
      }
    }
    const sessions = Array.from(antigravitySessions.values());
    const profiles = new Map(
      yield* Effect.forEach(
        new Set(sessions.map((session) => session.providerInstanceId)),
        Effect.fnUntraced(function* (instanceId) {
          const directories = yield* resolveAntigravityInstanceDirectories(
            config.stateDir,
            instanceId,
          );
          const canonical = yield* Effect.promise(() =>
            antigravityProfileRoot(directories.profile),
          );
          return [
            instanceId,
            canonical === undefined
              ? null
              : { named: path.resolve(directories.profile), canonical },
          ] as const;
        }),
        { concurrency: ANTIGRAVITY_LOOKUP_CONCURRENCY },
      ),
    );
    type Root = { readonly named: string; readonly canonical: string };
    const managedRoot = Effect.fnUntraced(function* (profile: Root, sessionId: string) {
      const segments = ["antigravity-acp", "brain", sessionId];
      const managed = yield* Effect.promise(() =>
        antigravityManagedPath(profile.canonical, segments, "directory"),
      );
      return managed && { named: path.join(profile.named, ...segments), canonical: managed.path };
    });
    const inventories = yield* Effect.forEach(
      sessions,
      Effect.fnUntraced(function* ({ providerInstanceId, sessionId }) {
        const profile = profiles.get(providerInstanceId);
        if (!profile) return null;
        const root = yield* managedRoot(profile, sessionId);
        if (!root) return null;
        const subagentsDir = yield* Effect.promise(() =>
          antigravityManagedPath(
            profile.canonical,
            ["antigravity-acp", "brain", sessionId, ".system_generated", "subagents"],
            "directory",
          ),
        );
        const children: string[] = [];
        if (subagentsDir) {
          const entries = yield* fs
            .readDirectory(subagentsDir.path)
            .pipe(Effect.orElseSucceed(() => []));
          for (const name of entries) {
            if (children.length >= MAX_ANTIGRAVITY_SUBAGENT_BRAIN_ROOTS) break;
            if (!name.endsWith(".json")) continue;
            const childId = name.slice(0, -5);
            if (ANTIGRAVITY_NATIVE_SESSION_ID.test(childId)) children.push(childId);
          }
        }
        return { profile, root, children };
      }),
      { concurrency: ANTIGRAVITY_LOOKUP_CONCURRENCY },
    );
    // Preserve session order: a root already admitted as a child does not grant its children.
    const roots = new Map<string, Root>();
    for (const entry of inventories) {
      if (!entry || roots.has(entry.root.canonical)) continue;
      roots.set(entry.root.canonical, entry.root);
      const children = yield* Effect.forEach(
        entry.children,
        (id) => managedRoot(entry.profile, id),
        { concurrency: ANTIGRAVITY_LOOKUP_CONCURRENCY },
      );
      for (const child of children) {
        if (child && !roots.has(child.canonical)) roots.set(child.canonical, child);
      }
    }
    return Array.from(roots.values());
  },
);

export const issueMarkdownMediaUrls = Effect.fn("AssetAccess.issueMarkdownMediaUrls")(function* ({
  threadId,
  messageId,
  paths,
}: AssetCreateMarkdownMediaUrlsInput) {
  const firstPath = paths[0];
  if (firstPath === undefined) return [];
  const resource = { _tag: "markdown-media" as const, threadId, messageId, path: firstPath };
  const resolutionError = (cause: unknown) =>
    new AssetWorkspaceContextResolutionError({ resource, cause });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const item = yield* orchestrator
    .getAssistantMessageItem(threadId, messageId)
    .pipe(Effect.mapError(resolutionError));
  if (item?.type !== "assistant_message" || item.messageId !== messageId || item.streaming)
    return [];
  const inheritedPaths =
    item.delegatedHistory === true
      ? new Set(
          chatMarkdownImageSources(item.text).flatMap((source) => {
            try {
              const decoded = decodeURIComponent(source.replace(/^file:\/\/(?=\/)/iu, ""));
              return redactProviderFailureText(decoded) === decoded ? [decoded] : [];
            } catch {
              return [];
            }
          }),
        )
      : undefined;
  const path = yield* Path.Path;
  const candidates = paths.flatMap((requested) => {
    if (
      (inheritedPaths !== undefined && !inheritedPaths.has(requested)) ||
      requested.includes("\0") ||
      isNetworkPath(requested) ||
      !path.isAbsolute(requested)
    )
      return [];
    const named = path.resolve(requested);
    const extension = path.extname(named).toLowerCase();
    if (!/^\.(?:png|jpe?g|webp|gif)$/.test(extension)) return [];
    return [{ requested, named, extension }];
  });
  if (candidates.length === 0) return [];
  const needsBrainRoots = candidates.some(({ named }) =>
    /[\\/]antigravity-acp[\\/]brain[\\/]/i.test(named),
  );
  const ownerRecords = yield* orchestrator
    .getThreadRecords(item.threadId, needsBrainRoots ? ["providerThreads", "attempts"] : [])
    .pipe(Effect.mapError(resolutionError));
  const owner = ownerRecords.thread;
  const projects = yield* ProjectService.ProjectService;
  const workspaceRoot =
    owner.worktreePath ??
    Option.getOrUndefined(
      yield* projects.getById(owner.projectId).pipe(Effect.mapError(resolutionError)),
    )?.workspaceRoot;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const taskFolder = owner.worktreePath
    ? yield* taskFolders.find(owner.worktreePath).pipe(Effect.mapError(resolutionError))
    : null;
  const workingRoots = [
    ...(workspaceRoot ? [workspaceRoot] : []),
    ...(taskFolder?.projectId === owner.projectId && taskFolder.projectPath === owner.worktreePath
      ? taskFolder.repositories.map((repo) => repo.worktreePath)
      : []),
  ];

  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const antigravityBrainRoots = needsBrainRoots
    ? yield* resolveAntigravityBrainRoots(ownerRecords)
    : [];
  const isSystemGeneratedPath = (target: string, root: string) =>
    isWithinRoot(path, target, path.join(root, ".system_generated"));
  const artifactParent = path.resolve(config.browserArtifactsDir);
  const directoryName = browserArtifactThreadDirectoryName(owner.id);
  const ownedDirectory = path.join(artifactParent, directoryName);
  const realPath = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => null));
  const canonicalParent = yield* realPath(artifactParent);
  const expectedParent = yield* realPath(path.dirname(artifactParent));
  const canonicalOwned =
    canonicalParent !== null &&
    expectedParent !== null &&
    canonicalParent === path.join(expectedParent, path.basename(artifactParent))
      ? path.join(canonicalParent, directoryName)
      : null;
  const roots = yield* Effect.forEach(workingRoots, (root) =>
    Effect.map(realPath(root), (canonical) => ({ named: path.resolve(root), canonical })),
  );
  const expiresAt = (yield* Clock.currentTimeMillis) + MARKDOWN_MEDIA_TTL_MS;

  return yield* Effect.forEach(candidates, ({ requested, named, extension }) =>
    Effect.gen(function* () {
      const owned = isWithinRoot(path, named, ownedDirectory);
      if (isWithinRoot(path, named, artifactParent) && (!owned || canonicalOwned === null))
        return null;
      const namedBrainRoot = antigravityBrainRoots.find(
        (root) =>
          (isWithinRoot(path, named, root.named) && !isSystemGeneratedPath(named, root.named)) ||
          (isWithinRoot(path, named, root.canonical) &&
            !isSystemGeneratedPath(named, root.canonical)),
      );
      if (
        !owned &&
        namedBrainRoot === undefined &&
        !roots.some(
          (root) =>
            root.canonical !== null &&
            (isWithinRoot(path, named, root.named) || isWithinRoot(path, named, root.canonical)),
        )
      )
        return null;
      const canonical = yield* resolveCanonicalFile(named);
      if (canonical === null || path.extname(canonical).toLowerCase() !== extension) return null;
      if (owned || (canonicalParent !== null && isWithinRoot(path, canonical, canonicalParent))) {
        if (canonicalOwned === null || !isWithinRoot(path, canonical, canonicalOwned)) return null;
      } else if (namedBrainRoot !== undefined) {
        if (
          !isWithinRoot(path, canonical, namedBrainRoot.canonical) ||
          isSystemGeneratedPath(canonical, namedBrainRoot.canonical)
        ) {
          return null;
        }
      } else if (
        !roots.some(
          (root) => root.canonical !== null && isWithinRoot(path, canonical, root.canonical),
        )
      ) {
        return null;
      }

      const file = yield* openMediaFile(canonical);
      if (file === null) return null;
      const mimeType = yield* markdownMediaMimeType(file, extension);
      if (mimeType === null) return null;
      return {
        filePath: canonical,
        device: file.info.dev.toString(),
        inode: file.info.ino.toString(),
        mimeType,
        fileRevision: mediaFileRevision(file.info),
      };
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => null),
      Effect.flatMap((file) =>
        file === null
          ? Effect.succeed(null)
          : signAssetUrl(
              { version: 1, kind: "markdown-media", ...file, expiresAt },
              path.basename(file.filePath),
              { ...resource, path: requested },
            ).pipe(Effect.map((signed) => ({ path: requested, ...signed }))),
      ),
    ),
  ).pipe(Effect.map((results) => results.filter((result) => result !== null)));
});

export const resolveAsset = Effect.fn("AssetAccess.resolveAsset")(function* (
  token: string,
  relativePath: string,
) {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) return null;

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) => Effect.logError("Failed to load the asset signing key.", { cause })),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) return null;

  const claims = decodeClaims(encodedPayload);
  if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) return null;

  if (claims.kind === "attachment") {
    const config = yield* ServerConfig.ServerConfig;
    const attachmentPath = yield* resolveAttachmentFileById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: claims.attachmentId,
    });
    if (!attachmentPath) return null;
    return {
      kind: "file",
      path: attachmentPath,
      ...(claims.download ? { download: true } : {}),
      ...(claims.fileName !== undefined ? { fileName: claims.fileName } : {}),
      ...(claims.mimeType !== undefined ? { mimeType: claims.mimeType } : {}),
      ...(claims.renderIntent === "mcp-app" ? { renderIntent: "mcp-app" as const } : {}),
    } satisfies ResolvedAsset;
  }

  if (claims.kind === "project-favicon") {
    if (claims.relativePath === null) return null;
    const faviconPath = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    return faviconPath ? yield* projectFaviconAsset(faviconPath) : null;
  }

  if (claims.kind === "project-favicon-external") {
    const faviconPath = yield* resolveCanonicalFile(claims.filePath).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to resolve canonical asset path.", {
          filePath: claims.filePath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return faviconPath === claims.filePath ? yield* projectFaviconAsset(faviconPath) : null;
  }

  if (claims.kind === SOURCE_CONTROL_MEDIA_ASSET) {
    const { version: _version, ...media } = claims;
    return { ...media, kind: "source-control-media" } satisfies ResolvedAsset;
  }

  if (claims.kind === "tool-output-image") {
    const image = yield* readToolOutputImage(claims).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to read tool output image.", {
          threadId: claims.threadId,
          itemId: claims.itemId,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return image
      ? ({
          kind: "bytes",
          mimeType: image.mimeType,
          bytes: Buffer.from(image.base64, "base64"),
        } satisfies ResolvedAsset)
      : null;
  }

  if (claims.kind === "environment-theme-background") {
    return null;
  }

  if (claims.kind === "native-app-icon") {
    const nativeAppIconResolver = yield* NativeAppIconResolver.NativeAppIconResolver;
    const iconPath = yield* nativeAppIconResolver.resolve(claims.app);
    return iconPath ? ({ kind: "file", path: iconPath } satisfies ResolvedAsset) : null;
  }

  const decodedPath = decodeRelativePath(relativePath);
  if (decodedPath === null) return null;
  const path = yield* Path.Path;
  if (claims.kind === "markdown-media") {
    if (decodedPath !== path.basename(claims.filePath)) return null;
    const file = yield* openMediaFile(claims.filePath, claims).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (
      file === null ||
      file.info.nlink !== 1n ||
      mediaFileRevision(file.info) !== claims.fileRevision
    ) {
      return null;
    }
    return {
      kind: "file",
      path: claims.filePath,
      mimeType: claims.mimeType,
      file,
      markdownMediaRevision: claims.fileRevision,
    } satisfies ResolvedAsset;
  }
  if (claims.kind === "media-file-exact") {
    if (decodedPath !== path.basename(claims.filePath)) return null;
    const canonicalFile = yield* resolveCanonicalFile(claims.filePath).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to resolve canonical media path.", {
          filePath: claims.filePath,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    if (canonicalFile !== claims.filePath) return null;
    const mimeType = claims.download
      ? "application/octet-stream"
      : hostPreviewMimeTypeFromExtension(path.extname(canonicalFile));
    if (!mimeType) return null;
    const file = yield* openMediaFile(canonicalFile, claims).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to open canonical media file.", { filePath: canonicalFile, cause }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return file
      ? ({
          kind: "file",
          path: canonicalFile,
          mimeType,
          file,
          ...(claims.download ? { download: true, fileName: path.basename(canonicalFile) } : {}),
        } satisfies ResolvedAsset)
      : null;
  }
  if (claims.kind === "workspace-file-exact") {
    if (decodedPath !== path.basename(claims.relativePath)) return null;
    const exactWorkspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
      workspaceRoot: claims.workspaceRoot,
      relativePath: claims.relativePath,
    });
    if (!exactWorkspaceFile || !isWorkspacePreviewEntryPath(exactWorkspaceFile)) return null;
    const file = yield* openMediaFile(exactWorkspaceFile, claims).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to open canonical workspace file.", {
          filePath: exactWorkspaceFile,
          cause,
        }),
      ),
      Effect.orElseSucceed(() => null),
    );
    return file ? ({ kind: "file", path: exactWorkspaceFile, file } satisfies ResolvedAsset) : null;
  }
  if (!isPreviewDependencyPath(decodedPath, path)) return null;
  const joinedRelativePath =
    claims.baseRelativePath === "." ? decodedPath : path.join(claims.baseRelativePath, decodedPath);
  if (claims.entryFileName !== undefined) {
    // Before the file is resolved and read, so the recorded state is never newer than the response.
    const revisions = yield* WorkspacePreviewRevisions.WorkspacePreviewRevisions;
    yield* revisions.observe(
      {
        workspaceRoot: claims.workspaceRoot,
        entryRelativePath: path.join(claims.baseRelativePath, claims.entryFileName),
      },
      joinedRelativePath,
    );
  }
  const workspaceFile = yield* resolveCanonicalWorkspaceFileForRequest({
    workspaceRoot: claims.workspaceRoot,
    relativePath: joinedRelativePath,
    previewBaseRelativePath: claims.baseRelativePath,
    previewEntry: decodedPath === claims.entryFileName,
  });
  if (!workspaceFile) return null;
  const file = yield* openMediaFile(workspaceFile).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to open canonical workspace preview.", {
        filePath: workspaceFile,
        cause,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
  return file
    ? ({
        kind: "file",
        path: workspaceFile,
        file,
        renderIntent: "file-preview",
      } satisfies ResolvedAsset)
    : null;
});
