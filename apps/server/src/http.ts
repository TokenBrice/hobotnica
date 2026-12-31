import * as Mime from "effect/http/Mime";
import { VoiceSessionService } from "./voice/VoiceSessionService.ts";
import {
  CockpitFocusRequest,
  DictationControlInput,
  EnvironmentHttpApi,
  ThreadId,
} from "@hobotnica/contracts";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
} from "@hobotnica/shared/mcpApp";
import { FILE_PREVIEW_SCROLL_SCRIPT } from "@hobotnica/shared/htmlRender";
import { isLoopbackHostname, isLoopbackIpAddress } from "@hobotnica/shared/hostClassification";
import { deriveProjectSlug, sanitizeProjectSlug } from "@hobotnica/shared/path";
import { hostPreviewMimeTypeFromExtension } from "@hobotnica/shared/filePreview";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { pipe } from "effect/Function";
import { HttpMiddleware, HttpRouter, HttpServerResponse, HttpServerRequest } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerConfig from "./config.ts";
import { ProjectionStoreV2 } from "./orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "./orchestration-v2/ProjectStore.ts";
import * as ClaudeVilleBridge from "./bridge/ClaudeVilleBridge.ts";
import {
  isClaudeVilleMood,
  normalizeClaudeVilleChiefOfStaffScope,
  type ClaudeVillePortraitQuery,
} from "./bridge/claudeVilleProtocol.ts";
import * as CockpitUiCommandHub from "./bridge/CockpitUiCommandHub.ts";
import * as DictationDraft from "./bridge/DictationDraft.ts";
import * as GitHobotnicaDraft from "./bridge/GitHobotnicaDraft.ts";
import * as HyprlandFocus from "./bridge/HyprlandFocus.ts";
import { ASSET_ROUTE_PREFIX, readMcpAppHtml, resolveAsset } from "./assets/AssetAccess.ts";
import {
  sourceControlMediaResponse,
  SVG_CONTENT_SECURITY_POLICY,
  XML_DOCUMENT_MIME_TYPE_PATTERN,
} from "./assets/sourceControlMediaResponse.ts";
import {
  mediaFileRevision,
  statMediaFile,
  streamMediaFile,
  type OpenMediaFile,
} from "./assets/MediaFile.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import * as LocalAuth from "./security/LocalAuth.ts";
import * as LoopbackGuard from "./security/LoopbackGuard.ts";
import { parseBearerToken } from "./security/utils.ts";
import { annotateEnvironmentRequest } from "./security/localAuthHttp.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { browserApiCorsAllowedHeaders, browserApiCorsAllowedMethods } from "./httpCors.ts";
import { hasControlChars } from "./lib/text.ts";
import { requestUrl } from "./requestUrl.ts";

/** Vite's proxy and the server's dev 404 handler must share prefixes to avoid index.html responses or redirect loops. */
const DEV_PROXIED_PATH_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"] as const;

function isDevProxiedPath(pathname: string): boolean {
  return DEV_PROXIED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export const COCKPIT_FOCUS_PATH = "/api/cockpit/focus";
export const CLAUDEVILLE_STATUS_PATH = "/api/claudeville/status";
export const CLAUDEVILLE_PORTRAIT_PATH = "/api/claudeville/portrait";
// Opaque origin blocks cookies, storage and API access while allowing scripts.
// Agent HTML can open without a click, so disallow blocking modals and media loads
// (WebKitGTK aborts on HTMLMediaElement when optional GStreamer plugins are absent).
// Pages keep script-handled forms, but a native submit would post what the user typed to any host.
const HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads; media-src 'none'; form-action 'none'";

// Proxies may strip disposition; force document-capable downloads to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/^text\/html$/i.test(mimeType.trim()) &&
  !XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType.trim());

// The served type and its sandbox policy come from this one answer, so they cannot disagree.
const inlineAssetMimeType = (filePath: string, claimed: string | undefined): string => {
  const claimedType = claimed?.split(";", 1)[0]?.trim().toLowerCase();
  if (claimedType !== undefined && DOWNLOAD_MIME_TYPE_PATTERN.test(claimedType)) return claimedType;
  return (
    hostPreviewMimeTypeFromExtension(/\.[^./\\]+$/.exec(filePath)?.[0] ?? "") ??
    Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream")
  );
};

export function downloadContentDisposition(fileName?: string): string {
  if (fileName === undefined) {
    return "attachment";
  }
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]/g, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

export function assetResponseHeaders(
  filePath: string,
  options?: {
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
  },
): Record<string, string> {
  const base = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (options?.download) {
    return {
      ...base,
      "Content-Disposition": downloadContentDisposition(options.fileName),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type":
        options.mimeType !== undefined && isSafeDownloadMimeType(options.mimeType)
          ? options.mimeType
          : "application/octet-stream",
    };
  }
  const mimeType = inlineAssetMimeType(filePath, options?.mimeType);
  if (mimeType === "text/html") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CONTENT_SECURITY_POLICY,
    };
  }
  return {
    ...base,
    "Content-Type": mimeType,
    // XML types render as documents, so they get the same policy as SVG.
    ...(XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : {}),
  };
}

function assetByteRange(header: string, size: bigint) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return { _tag: "Unsatisfiable" as const };
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return { _tag: "Unsatisfiable" as const };
  }
  return {
    _tag: "Range" as const,
    offset: start,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

export const assetFileResponse = Effect.fn("assetFileResponse")(function* (
  asset: {
    readonly path: string;
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly file?: OpenMediaFile;
    readonly markdownMediaRevision?: string;
    readonly renderIntent?: "mcp-app" | "file-preview";
  },
  rangeHeader?: string,
  ifRangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
) {
  if (asset.renderIntent === "file-preview" && !asset.file) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const headers = assetResponseHeaders(asset.path, asset);
  if (
    asset.renderIntent === "mcp-app" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path, asset.file);
    if (bytes === null) {
      return HttpServerResponse.text("MCP app is too large to preview.", { status: 413 });
    }
    const body = pipe(
      new TextDecoder().decode(bytes),
      injectMcpAppThemeBootstrap,
      injectMcpAppCookieBootstrap,
      // Applied last so it is the document's first script.
      injectMcpAppDocumentBootstrap,
      (html) => new TextEncoder().encode(html),
    );
    headers["Content-Length"] = String(body.byteLength);
    return method === "HEAD"
      ? HttpServerResponse.empty({ status: 200, headers })
      : HttpServerResponse.uint8Array(body, { headers });
  }
  if (
    asset.renderIntent === "file-preview" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path, asset.file);
    // A page too large to buffer is served as is, without scroll restoration.
    if (bytes !== null) {
      const script = new TextEncoder().encode(FILE_PREVIEW_SCROLL_SCRIPT);
      const body = new Uint8Array(bytes.byteLength + script.byteLength);
      body.set(bytes);
      body.set(script, bytes.byteLength);
      headers["Content-Length"] = String(body.byteLength);
      return method === "HEAD"
        ? HttpServerResponse.empty({ status: 200, headers })
        : HttpServerResponse.uint8Array(body, { headers });
    }
  }
  const mediaFile = asset.file;
  const mediaInfo = mediaFile ? yield* statMediaFile(asset.path, mediaFile) : undefined;
  const isMedia = /^(?:audio|video)\//i.test(asset.mimeType ?? "");
  if (
    asset.markdownMediaRevision !== undefined &&
    (!mediaInfo ||
      mediaInfo.nlink !== 1n ||
      mediaFileRevision(mediaInfo) !== asset.markdownMediaRevision)
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  if (isMedia || asset.markdownMediaRevision !== undefined) {
    // Without file identity, validators cannot guarantee byte equality; attachments must also expire with their URL.
    headers["Cache-Control"] = "private, no-store";
  }
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  {
    headers["Accept-Ranges"] = "bytes";
    // If-Range requires a matching validator. A full response is safe when we cannot validate it.
    if (method === "GET" && rangeHeader && ifRangeHeader === undefined) {
      const info = mediaInfo ?? (yield* (yield* FileSystem.FileSystem).stat(asset.path));
      const range = assetByteRange(rangeHeader, info.size);
      if (range?._tag === "Unsatisfiable") {
        return HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "Content-Range": `bytes */${info.size}` },
        });
      }
      if (range?._tag === "Range") {
        status = 206;
        offset = range.offset;
        bytesToRead = range.bytesToRead;
        headers["Content-Range"] = range.contentRange;
      }
    }
  }
  if (mediaFile && mediaInfo) {
    const size = bytesToRead ?? mediaInfo.size;
    headers["Content-Length"] = String(size);
    if (!isMedia) {
      headers["Last-Modified"] = mediaInfo.mtime.toUTCString();
      headers.ETag = `W/"${mediaInfo.size.toString(16)}-${mediaInfo.mtimeMs.toString(16)}"`;
    }
    if (method === "HEAD" || size === 0n) {
      return HttpServerResponse.empty({ status, headers });
    }
    const body = streamMediaFile(mediaFile, offset, size);
    if (!body) {
      return HttpServerResponse.text("File is too large to preview.", { status: 413 });
    }
    return HttpServerResponse.stream(body, {
      status,
      headers,
    });
  }
  return yield* HttpServerResponse.file(asset.path, { status, offset, bytesToRead, headers });
});

// The default body limit for API routes. Routes that take more set their own limit.
const API_MAX_BODY_BYTES = 1024 * 1024;
export const layerApiBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
).layer;

export const layerHttpCompression = HttpRouter.middleware(HttpMiddleware.compression(), {
  global: true,
});

export const layerBrowserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* LoopbackGuard.resolveActivePolicy;
    const loopbackCors = HttpMiddleware.cors({
      allowedOrigins: (origin) => LoopbackGuard.isAllowedOrigin(origin, policy),
      credentials: true,
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      maxAge: 600,
    });
    return HttpRouter.middleware(
      (httpEffect) => {
        const withLoopbackCors = loopbackCors(httpEffect);
        return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          // MCP refuses every browser Origin with 403, so CORS must not answer for it.
          if (LoopbackGuard.isMcpRequestTarget(request.url)) return httpEffect;
          if (request.headers.origin === undefined) return httpEffect;
          return withLoopbackCors;
        });
      },
      { global: true },
    );
  }),
);

function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

export const layerServerEnvironmentHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        return yield* serverEnvironment.getDescriptor;
      }),
    );
  }),
);

// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

// Request spans otherwise parent to the server's lifetime span, so every request shares one trace id.
export const withRootRequestSpans = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      // ParentSpan is optional to every reader, so removing it leaves R satisfied.
      Effect.updateContext(
        (context: Context.Context<R>) =>
          Context.omit(Tracer.ParentSpan)(context) as Context.Context<R>,
      ),
    ),
  );

export const layerAssetRoute = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "bytes") {
      return HttpServerResponse.uint8Array(asset.bytes, {
        contentType: asset.mimeType,
        headers: { "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" },
      });
    }
    if (asset.kind === "source-control-media") {
      return yield* sourceControlMediaResponse(asset, request.headers).pipe(
        Effect.tapError((cause) =>
          // The URL can carry a token in its query string, and the error keeps the request it
          // failed on; the host and the failure kind are enough to diagnose.
          Effect.logWarning("Failed to fetch source control media.", {
            host: URL.canParse(asset.url) ? new URL(asset.url).host : undefined,
            reason: cause.reason._tag,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({
            status: 502,
            headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
          }),
        ),
      );
    }
    return yield* assetFileResponse(
      asset,
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
    ).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

export const layerAttachmentUploadRoute = HttpRouter.add(
  "POST",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    if (!token) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* validateAttachmentUploadToken(token);
    if (!claims) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const contentLengthHeader = request.headers["content-length"];
    if (
      contentLengthHeader !== undefined &&
      (!Number.isInteger(Number(contentLengthHeader)) ||
        Number(contentLengthHeader) !== claims.sizeBytes)
    ) {
      return HttpServerResponse.text("Content-Length must match the upload size.", {
        status: 400,
      });
    }

    // Keep the request stream in the route scope until the response is sent.
    const bodyPull = yield* Stream.toPull(request.stream);
    const stored = yield* storeAttachmentUpload(claims, Stream.fromPull(Effect.succeed(bodyPull)));
    return stored.ok
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const decodeBuildManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        file: Schema.String,
        css: Schema.optional(Schema.Array(Schema.String)),
        assets: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
);

const loadImmutableBuildAssets = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const staticDir =
    config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
  if (!staticDir) return new Set<string>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(staticDir, ".vite", "manifest.json")).pipe(
    Effect.flatMap(decodeBuildManifest),
    Effect.map(
      (manifest) =>
        new Set(
          Object.values(manifest).flatMap((entry) => [
            entry.file,
            ...(entry.css ?? []),
            ...(entry.assets ?? []),
          ]),
        ),
    ),
    Effect.orElseSucceed(() => new Set<string>()),
  );
});

const openStaticFile = Effect.fn("openStaticFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (pathInfo?.type !== "File") return null;
  const file = yield* fileSystem.open(filePath, { flag: "r" }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );
  if (file === null) return null;
  // Read metadata from the handle: the file may have been replaced since the first stat.
  const info = yield* file.stat;
  return info.type === "File" ? { file, info } : null;
});

const streamStaticFile = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (offset: bigint) {
      if (offset >= size) return;
      const remaining = size - offset;
      const bytes = yield* file.readAlloc(Number(remaining < 65_536n ? remaining : 65_536n));
      if (Option.isNone(bytes)) return;
      return [bytes.value, offset + BigInt(bytes.value.byteLength)] as const;
    }),
  );

// The app can approve agents and start threads in one click, so no other site may frame it,
// and defense-in-depth CSP blocks injected inline scripts, plugins, and base-URI hijacking.
const SPA_FRAME_HEADERS = {
  "Content-Security-Policy":
    "frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
};

const NON_HTML_STATIC_ASSET_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".map",
  ".wasm",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".json",
  ".webmanifest",
]);

const handleStaticAndDevRequest = Effect.fn("handleStaticAndDevRequest")(
  function* (immutableBuildAssets: ReadonlySet<string>) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl && isDevProxiedPath(url.value.pathname)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir && config.devUrl) {
      // Wait until the first cockpit build lands in apps/cockpit/dist or apps/server/dist/client.
      return HttpServerResponse.text(
        '<!doctype html><meta http-equiv="refresh" content="2"><p>Waiting for the first cockpit build. This page reloads by itself.</p>',
        { status: 503, contentType: "text/html", headers: { "Retry-After": "2" } },
      );
    }
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    let opened = yield* openStaticFile(filePath);
    if (!opened) {
      const normalizedStaticRel = staticRelativePath.replaceAll("\\", "/");
      const lowerExt = ext.toLowerCase();
      if (
        normalizedStaticRel === "assets" ||
        normalizedStaticRel.startsWith("assets/") ||
        NON_HTML_STATIC_ASSET_EXTENSIONS.has(lowerExt)
      ) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
      filePath = path.resolve(staticRoot, "index.html");
      opened = yield* openStaticFile(filePath);
      if (!opened) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const fileInfo = opened.info;
    const mimeType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
    const isHtml = mimeType === "text/html";

    // A hash-like name is not enough: custom static files can use the same naming pattern.
    const relativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const immutable =
      !isHtml &&
      /^assets\/.+-[\w-]{8}\.[^/]+$/.test(relativePath) &&
      immutableBuildAssets.has(relativePath);
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    const validators = (info: FileSystem.File.Info) => {
      // Deployments can preserve HTML size and mtime while changing its bundle URLs.
      const modifiedAt = isHtml ? undefined : Option.getOrUndefined(info.mtime);
      return modifiedAt
        ? {
            ETag: `W/"${info.size.toString(16)}-${modifiedAt.getTime().toString(16)}"`,
            "Last-Modified": modifiedAt.toUTCString(),
          }
        : {};
    };
    const headers: Record<string, string> = {
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      ...(isHtml ? SPA_FRAME_HEADERS : {}),
      ...validators(fileInfo),
    };
    const etag = headers.ETag;
    const lastModified = headers["Last-Modified"];

    // If-None-Match precedes dates and uses weak GET/HEAD comparison even across compression.
    const ifNoneMatch = request.headers["if-none-match"];
    const ifModifiedSince = request.headers["if-modified-since"];
    const unchanged =
      ifNoneMatch !== undefined
        ? matchesIfNoneMatch(ifNoneMatch, etag ?? null, { allowWildcardWithoutEtag: true })
        : ifModifiedSince !== undefined &&
          lastModified !== undefined &&
          Date.parse(lastModified) <= Date.parse(ifModifiedSince);
    if (!isHtml && unchanged) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }

    const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
    // The request scope closes the handle for GET, HEAD, 304, errors, and cancellation.
    // HEAD still passes through compression, which selects headers without reading the stream.
    return HttpServerResponse.stream(streamStaticFile(opened.file, fileInfo.size), {
      headers,
      contentType,
      contentLength: Number(fileInfo.size),
    });
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
  }),
);

const decodeCockpitFocusRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CockpitFocusRequest),
);
const COCKPIT_FOCUS_MAX_BYTES = 8 * 1024;

export const layerCockpitFocusRoute = Layer.unwrap(
  Effect.gen(function* () {
    const bridge = yield* ClaudeVilleBridge.ClaudeVilleBridge;
    const uiCommands = yield* CockpitUiCommandHub.CockpitUiCommandHub;
    const localAuth = yield* LocalAuth.LocalAuth;
    const projections = yield* ProjectionStoreV2;
    const policy = { ...(yield* LoopbackGuard.resolveActivePolicy), allowNonLoopback: false };

    const focus = Effect.fn("http.cockpitFocus")(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const json = (body: object, status: number) =>
        HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
      const guard = LoopbackGuard.checkHttpServerRequest(request, policy);
      if (!guard.ok) return LoopbackGuard.rejectionResponse(guard);
      if (request.headers.cookie !== undefined) return json({ error: "cookies_forbidden" }, 403);

      const bearer = parseBearerToken(request);
      if (bearer === undefined) return json({ error: "unauthorized" }, 401);
      const owner = yield* localAuth.verifyOwnerToken(bearer);
      if (!owner && !(yield* bridge.verifyBridgeToken(bearer))) {
        return json({ error: "unauthorized" }, 401);
      }

      const body = yield* readBoundedUtf8Body(request, COCKPIT_FOCUS_MAX_BYTES).pipe(Effect.result);
      if (body._tag === "Failure") {
        return body.failure._tag === "BoundedUtf8BodyError" && body.failure.reason === "too_large"
          ? json({ error: "body_too_large" }, 413)
          : json({ error: "invalid_request" }, 400);
      }
      const parsed = yield* decodeCockpitFocusRequest(body.success).pipe(Effect.option);
      if (Option.isNone(parsed)) return json({ error: "invalid_request" }, 400);
      if (owner) {
        for (const threadId of [parsed.value.threadId, parsed.value.childThreadId]) {
          if (threadId == null) continue;
          const target = yield* projections.findThread(threadId).pipe(Effect.result);
          if (target._tag === "Failure") return json({ error: "internal_error" }, 500);
          if (target.success?.deletedAt !== null) return json({ error: "thread_not_found" }, 404);
        }
      }

      const issuedAtMs = yield* Clock.currentTimeMillis;
      const delivered = yield* uiCommands.dispatchFocus(
        {
          type: "focus",
          ...parsed.value,
          issuedAtMs,
        },
        owner,
      );
      if (delivered && parsed.value.mode !== "follow") {
        yield* HyprlandFocus.triggerHyprlandFocus();
      }
      return json({ ok: true, delivered }, delivered ? 200 : 202);
    });
    return HttpRouter.add("POST", COCKPIT_FOCUS_PATH, focus());
  }),
);

class BoundedUtf8BodyError extends Schema.TaggedError<BoundedUtf8BodyError>()(
  "BoundedUtf8BodyError",
  { reason: Schema.Literals(["too_large", "invalid_utf8"]) },
) {}

// Shared by small loopback JSON POST routes; callers keep peer and credential checks explicit.
const readBoundedUtf8Body = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
) {
  if (Number(request.headers["content-length"]) > maxBytes) {
    return yield* new BoundedUtf8BodyError({ reason: "too_large" });
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  yield* request.stream.pipe(
    Stream.runForEach((chunk) => {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        return Effect.fail(new BoundedUtf8BodyError({ reason: "too_large" }));
      }
      return Effect.try({
        try: () => {
          body += decoder.decode(chunk, { stream: true });
        },
        catch: () => new BoundedUtf8BodyError({ reason: "invalid_utf8" }),
      });
    }),
  );
  return yield* Effect.try({
    try: () => body + decoder.decode(),
    catch: () => new BoundedUtf8BodyError({ reason: "invalid_utf8" }),
  });
});

const draftRoute = Effect.fnUntraced(function* (
  path: `/${string}`,
  maxBytes: number,
  bridge: {
    readonly verifyToken: (bearer: string) => Effect.Effect<boolean>;
    readonly isEnabled?: Effect.Effect<boolean>;
    readonly receive: (
      body: string,
    ) => Effect.Effect<{ readonly ok: true } | { readonly ok: false; readonly status: number }>;
  },
  disabledError = "bridge_disabled",
) {
  const policy = yield* LoopbackGuard.resolveActivePolicy;

  return HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const json = (body: object, status: number) =>
        HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });
      const peer = Option.getOrUndefined(
        Option.orElse(request.peerAddress, () => request.remoteAddress),
      );
      if (peer === undefined || !isLoopbackIpAddress(peer)) {
        return json({ error: "non_loopback_peer" }, 403);
      }
      const guard = LoopbackGuard.checkHttpServerRequest(request, {
        ...policy,
        allowNonLoopback: false,
      });
      if (!guard.ok) return LoopbackGuard.rejectionResponse(guard);
      if (request.headers.cookie !== undefined) return json({ error: "cookies_forbidden" }, 403);

      const bearer = parseBearerToken(request);
      if (bearer === undefined || !(yield* bridge.verifyToken(bearer))) {
        return json({ error: "unauthorized" }, 401);
      }

      if (bridge.isEnabled && !(yield* bridge.isEnabled)) {
        return json({ error: disabledError }, 403);
      }

      const body = yield* readBoundedUtf8Body(request, maxBytes).pipe(Effect.result);
      if (body._tag === "Failure") {
        return body.failure._tag === "BoundedUtf8BodyError" && body.failure.reason === "too_large"
          ? json({ error: "body_too_large" }, 413)
          : json({ error: "invalid_request" }, 400);
      }
      const result = yield* bridge.receive(body.success);
      return json(result, result.ok ? 200 : result.status);
    }),
  );
});

export const layerGitHobotnicaDraftRoute = Layer.unwrap(
  Effect.flatMap(GitHobotnicaDraft.GitHobotnicaDraft, (bridge) =>
    draftRoute(
      GitHobotnicaDraft.GITHOBOTNICA_DRAFT_PATH,
      GitHobotnicaDraft.GITHOBOTNICA_DRAFT_MAX_BYTES,
      bridge,
    ),
  ),
);

export const layerDictationDraftRoute = Layer.unwrap(
  Effect.flatMap(DictationDraft.DictationDraft, (bridge) =>
    draftRoute(
      DictationDraft.DICTATION_DRAFT_PATH,
      DictationDraft.DICTATION_DRAFT_MAX_BYTES,
      bridge,
    ),
  ),
);

export const DICTATION_CONTROL_PATH = "/api/integrations/dictation/control";
const decodeControl = Schema.decodeUnknownEffect(Schema.fromJsonString(DictationControlInput));
export const layerDictationControlRoute = Layer.unwrap(
  Effect.gen(function* () {
    const bridge = yield* DictationDraft.DictationDraft;
    const sessions = yield* VoiceSessionService;
    return yield* draftRoute(
      DICTATION_CONTROL_PATH,
      8 * 1024,
      {
        verifyToken: bridge.verifyToken,
        isEnabled: bridge.isVoiceControlEnabled,
        receive: (body) =>
          decodeControl(body).pipe(
            Effect.flatMap((input) =>
              sessions.control(input).pipe(
                Effect.tap((result) =>
                  result.ok
                    ? Effect.void
                    : Effect.logWarning("voice.control.rejected", {
                        action: input.action,
                        status: result.status,
                        error: result.error,
                      }),
                ),
              ),
            ),
            Effect.orElseSucceed(
              () => ({ ok: false, status: 400, error: "invalid_request" }) as const,
            ),
          ),
      },
      "voice_disabled",
    );
  }),
);

function matchesIfNoneMatch(
  ifNoneMatch: string | undefined,
  etag: string | null,
  options?: { readonly allowWildcardWithoutEtag?: boolean },
): boolean {
  if (ifNoneMatch === undefined) return false;
  if (etag === null && options?.allowWildcardWithoutEtag !== true) return false;
  const normalizedTarget = etag === null ? null : etag.trim().replace(/^W\//i, "");
  return ifNoneMatch.split(",").some((part) => {
    const candidate = part.trim();
    return (
      candidate === "*" ||
      (normalizedTarget !== null && candidate.replace(/^W\//i, "") === normalizedTarget)
    );
  });
}

const PORTRAIT_NO_STORE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
} as const;

export const layerClaudeVillePortraitRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const bridge = yield* ClaudeVilleBridge.ClaudeVilleBridge;
    const localAuth = yield* LocalAuth.LocalAuth;
    const maybeConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const maybeProjectionStore = yield* Effect.serviceOption(ProjectionStoreV2);
    const maybeProjectStore = yield* Effect.serviceOption(ProjectStoreV2);
    const policy = Option.isSome(maybeConfig)
      ? yield* LoopbackGuard.resolveActivePolicy.pipe(
          Effect.provideService(ServerConfig.ServerConfig, maybeConfig.value),
        )
      : undefined;

    // Enforces LoopbackGuard and LocalAuth (browser session cookie or owner bearer token only)
    // directly inside the route handlers so these routes fail closed even if mounted standalone.
    const guardAuthenticatedLoopbackRequest = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
    ): Effect.fn.Return<HttpServerResponse.HttpServerResponse | null> {
      if (policy !== undefined) {
        const check = LoopbackGuard.checkHttpServerRequest(request, policy);
        if (!check.ok) {
          return LoopbackGuard.rejectionResponse(check);
        }
      }
      const authError = yield* localAuth.authenticateHttp(request).pipe(
        Effect.as(null),
        Effect.catchTags({
          LocalAuthCredentialError: (error) => Effect.succeed(error),
        }),
      );
      if (authError !== null) {
        return HttpServerResponse.jsonUnsafe(
          { error: "unauthorized", reason: authError.reason, message: authError.message },
          { status: 401, headers: PORTRAIT_NO_STORE_HEADERS },
        );
      }
      return null;
    });

    const statusRoute = HttpRouter.add(
      "GET",
      CLAUDEVILLE_STATUS_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rejected = yield* guardAuthenticatedLoopbackRequest(request);
        if (rejected !== null) return rejected;

        const url = requestUrl(request);
        const rawForce = Option.isSome(url) ? url.value.searchParams.get("force") : null;
        const force = rawForce === "1" || rawForce === "true";
        const status = yield* bridge.getPortraitStatus(force ? { force: true } : undefined);
        return HttpServerResponse.jsonUnsafe(status, {
          status: 200,
          headers: PORTRAIT_NO_STORE_HEADERS,
        });
      }),
    );

    const portraitRoute = HttpRouter.add(
      "GET",
      CLAUDEVILLE_PORTRAIT_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rejected = yield* guardAuthenticatedLoopbackRequest(request);
        if (rejected !== null) return rejected;

        const url = requestUrl(request);
        if (Option.isNone(url)) {
          return HttpServerResponse.empty({ status: 400, headers: PORTRAIT_NO_STORE_HEADERS });
        }

        const searchParams = url.value.searchParams;
        const rawSize = searchParams.get("size");
        const rawMood = searchParams.get("mood");
        const rawChiefOfStaffScope = searchParams.get("chiefOfStaffScope");
        const rawProject = searchParams.get("project");
        if (
          (rawSize !== null && hasControlChars(rawSize)) ||
          (rawMood !== null && hasControlChars(rawMood)) ||
          (rawChiefOfStaffScope !== null && hasControlChars(rawChiefOfStaffScope)) ||
          (rawProject !== null && hasControlChars(rawProject))
        ) {
          return HttpServerResponse.empty({ status: 404, headers: PORTRAIT_NO_STORE_HEADERS });
        }
        const size: 32 | 64 = rawSize === "32" ? 32 : 64;

        const model = searchParams.get("model");
        const provider = searchParams.get("provider");
        const effort = searchParams.get("effort");
        const agentId = searchParams.get("agentId");
        const sessionId = searchParams.get("sessionId");
        const rawNativeSessionId = searchParams.get("nativeSessionId");
        const threadId = searchParams.get("threadId");
        const subagentId = searchParams.get("subagentId");

        const trimmedSubagentId = subagentId !== null ? subagentId.trim() : "";
        const hasSubagentId = trimmedSubagentId.length > 0;
        let resolvedNativeSessionId = rawNativeSessionId ?? undefined;
        // Subagents never hold a Chief of Staff role.
        let resolvedChiefOfStaffScope = hasSubagentId
          ? undefined
          : normalizeClaudeVilleChiefOfStaffScope(rawChiefOfStaffScope);
        let resolvedProject = sanitizeProjectSlug(rawProject);

        const trimmedThreadId =
          threadId !== null && !hasControlChars(threadId) ? threadId.trim() : "";
        if (trimmedThreadId.length > 0 && Option.isSome(maybeProjectionStore)) {
          const projectionStore = maybeProjectionStore.value;
          const lookupResult = Object.hasOwn(projectionStore, "findThread")
            ? yield* projectionStore.findThread(ThreadId.make(trimmedThreadId)).pipe(
                Effect.map((thread) => ({ _tag: "ok" as const, thread })),
                Effect.orElseSucceed(() => ({ _tag: "error" as const })),
              )
            : ({ _tag: "ok" as const, thread: null } as const);
          if (lookupResult._tag === "error") {
            // Fail closed on store errors instead of trusting client-supplied role/project/session hints.
            resolvedChiefOfStaffScope = undefined;
            resolvedProject = undefined;
            resolvedNativeSessionId = undefined;
          } else if (lookupResult.thread !== null) {
            const storedThread = lookupResult.thread;
            // Provider-native subagents send the owner's threadId with subagentId set. Even when
            // that owner is itself a delegated child thread, only the delegated task bound to this
            // exact child thread targets the thread itself.
            let targetsThreadItself = !hasSubagentId;
            if (
              hasSubagentId &&
              storedThread.lineage.relationshipToParent === "subagent" &&
              Object.hasOwn(projectionStore, "findDelegatedTaskByChildThread")
            ) {
              const delegatedTask = yield* projectionStore
                .findDelegatedTaskByChildThread(storedThread.id)
                .pipe(Effect.orElseSucceed(() => null));
              targetsThreadItself = delegatedTask?.subagent.id === trimmedSubagentId;
            }
            resolvedChiefOfStaffScope =
              hasSubagentId || storedThread.deletedAt !== null
                ? undefined
                : storedThread.chiefOfStaffScope;
            if (Option.isSome(maybeProjectStore)) {
              const projectStore = maybeProjectStore.value;
              const projectShell = Object.hasOwn(projectStore, "getShell")
                ? yield* projectStore
                    .getShell(storedThread.projectId)
                    .pipe(Effect.orElseSucceed(() => Option.none()))
                : Option.none();
              resolvedProject = Option.isSome(projectShell)
                ? deriveProjectSlug(projectShell.value)
                : undefined;
            }
            if (targetsThreadItself) {
              // Fail closed: never fall back to a client-supplied nativeSessionId for a known thread.
              resolvedNativeSessionId = undefined;
              if (Object.hasOwn(projectionStore, "getThreadProviderContext")) {
                const providerContext = yield* projectionStore
                  .getThreadProviderContext(storedThread.id, storedThread.providerInstanceId)
                  .pipe(Effect.orElseSucceed(() => null));
                if (providerContext !== null) {
                  const activeProviderThread =
                    storedThread.activeProviderThreadId === null
                      ? undefined
                      : providerContext.providerThreads.find(
                          (candidate) => candidate.id === storedThread.activeProviderThreadId,
                        );
                  const matchedProviderThread =
                    activeProviderThread ??
                    providerContext.providerThreads.findLast(
                      (candidate) =>
                        candidate.providerInstanceId === storedThread.providerInstanceId &&
                        (candidate.nativeThreadRef?.nativeId?.trim().length ?? 0) > 0,
                    );
                  const nativeId = matchedProviderThread?.nativeThreadRef?.nativeId?.trim();
                  resolvedNativeSessionId = nativeId && nativeId.length > 0 ? nativeId : undefined;
                }
              }
            }
          }
        }

        const query: ClaudeVillePortraitQuery = {
          ...(isClaudeVilleMood(rawMood) ? { mood: rawMood } : {}),
          ...(model === null ? {} : { model }),
          ...(provider === null ? {} : { provider }),
          ...(effort === null ? {} : { effort }),
          ...(resolvedChiefOfStaffScope === undefined
            ? {}
            : { chiefOfStaffScope: resolvedChiefOfStaffScope }),
          ...(resolvedProject === undefined ? {} : { project: resolvedProject }),
          ...(agentId === null ? {} : { agentId }),
          ...(sessionId === null ? {} : { sessionId }),
          ...(resolvedNativeSessionId === undefined
            ? {}
            : { nativeSessionId: resolvedNativeSessionId }),
          ...(threadId === null ? {} : { threadId }),
          ...(subagentId === null ? {} : { subagentId }),
          size,
        };

        const result = yield* bridge.fetchPortrait(query);
        if (result.status === "not_found") {
          return HttpServerResponse.empty({ status: 404, headers: PORTRAIT_NO_STORE_HEADERS });
        }
        if (result.status === "unreachable") {
          return HttpServerResponse.empty({ status: 503, headers: PORTRAIT_NO_STORE_HEADERS });
        }

        const headers: Record<string, string> = {
          "cache-control": "private, no-cache",
          "x-content-type-options": "nosniff",
        };
        if (result.etag !== null) {
          headers.etag = result.etag;
        }
        if (result.spriteId !== null) {
          headers["x-claudeville-sprite-id"] = result.spriteId;
        }
        if (result.assetVersion !== null) {
          headers["x-claudeville-asset-version"] = result.assetVersion;
        }

        if (matchesIfNoneMatch(request.headers["if-none-match"], result.etag)) {
          return HttpServerResponse.empty({ status: 304, headers });
        }
        return HttpServerResponse.uint8Array(result.bytes, {
          status: 200,
          contentType: "image/png",
          headers,
        });
      }),
    );

    return Layer.merge(statusRoute, portraitRoute);
  }),
);

export const layerStaticAndDevRoute = Layer.unwrap(
  loadImmutableBuildAssets.pipe(
    Effect.map((assets) => HttpRouter.add("GET", "*", handleStaticAndDevRequest(assets))),
  ),
);
