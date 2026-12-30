import type {
  WireEnvironmentOrchestrationShellQuery,
  WireEnvironmentOrchestrationThreadHistoryQuery,
  WireLocalAuthCreateSessionResult,
  WireLocalAuthSessionState,
  WireOrchestrationV2CompactedThreadHistoryPage,
  WireOrchestrationV2ShellHttpResponse,
  WireOrchestrationV2ThreadBoundedSnapshot,
  WireOrchestrationV2ThreadHistoryPage,
} from "@hobotnica/contracts/cockpitWireTypes";

import {
  CLIENT_BOUNDED_OPT_INS,
  CLIENT_HISTORY_OPT_INS,
  CLIENT_WORK_OPT_INS,
} from "@hobotnica/shared/orchestrationV2Transfer";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@hobotnica/shared/wireConstants";
import { expandThreadIds, type CompactBoundedSnapshot } from "./threadIds.ts";

export const ORCHESTRATION_PROTOCOL_VERSION = ORCHESTRATION_PROTOCOL_VERSION_TEXT;

export interface CockpitHttpClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface BootstrapLocalAuthOptions extends CockpitHttpClientOptions {
  readonly locationObj?: Pick<Location, "hash" | "pathname" | "search">;
  readonly historyObj?: Pick<History, "replaceState">;
}

export interface UploadAttachmentFileOptions extends CockpitHttpClientOptions {
  readonly contentType?: string;
}

export class CockpitHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly reason?: string;
  readonly traceId?: string;
  readonly body?: unknown;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly reason?: string;
    readonly traceId?: string;
    readonly body?: unknown;
  }) {
    super(options.message);
    this.name = "CockpitHttpError";
    this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.traceId !== undefined) this.traceId = options.traceId;
    if (options.body !== undefined) this.body = options.body;
  }
}

function getFetch(fetchImpl?: typeof fetch): typeof fetch {
  const resolved = fetchImpl ?? globalThis.fetch;
  if (typeof resolved !== "function") {
    throw new CockpitHttpError({
      status: 0,
      message: "Global fetch is unavailable.",
    });
  }
  return resolved;
}

async function parseErrorResponse(response: Response): Promise<CockpitHttpError> {
  const status = response.status;
  let body: unknown = undefined;
  let message = `HTTP ${status}${response.statusText ? ` ${response.statusText}` : ""}`;
  let code: string | undefined;
  let reason: string | undefined;
  let traceId: string | undefined;

  const text = await response.text().catch(() => "");
  if (text.length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      body = parsed;
      if (typeof parsed === "object" && parsed !== null) {
        const err = parsed as Readonly<Record<string, unknown>>;
        if (typeof err.code === "string") code = err.code;
        if (typeof err.reason === "string") reason = err.reason;
        if (typeof err.traceId === "string") traceId = err.traceId;
        if (typeof err.detail === "string" && err.detail.length > 0) {
          message = err.detail;
        } else if (typeof err.message === "string" && err.message.length > 0) {
          message = err.message;
        } else if (reason !== undefined) {
          message = `Request failed (${reason}).`;
        }
      }
    } catch {
      body = text;
      message = text;
    }
  }

  return new CockpitHttpError({
    status,
    message,
    ...(code === undefined ? {} : { code }),
    ...(reason === undefined ? {} : { reason }),
    ...(traceId === undefined ? {} : { traceId }),
    ...(body === undefined ? {} : { body }),
  });
}

async function fetchJson<T>(
  path: string,
  init: RequestInit,
  options?: CockpitHttpClientOptions,
): Promise<T> {
  const fetchFn = getFetch(options?.fetchImpl);
  const response = await fetchFn(path, {
    ...init,
    credentials: "same-origin",
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as T;
}

export function consumeLaunchFragment(options?: BootstrapLocalAuthOptions) {
  const loc = options?.locationObj ?? globalThis.window?.location;
  const hist = options?.historyObj ?? globalThis.window?.history;
  const parts = (loc?.hash ?? "").slice(1).split("&");
  const params = new URLSearchParams(loc?.hash.slice(1));
  const attention = params.get("attention") === "oldest";
  if (loc && (params.has("nonce") || params.has("thread") || attention)) {
    const remaining = parts
      .filter((part) => {
        const entry = new URLSearchParams(part);
        return !entry.has("nonce") && !entry.has("thread") && entry.get("attention") !== "oldest";
      })
      .join("&");
    hist?.replaceState(null, "", `${loc.pathname}${loc.search}${remaining ? `#${remaining}` : ""}`);
  }
  return {
    nonce: params.get("nonce")?.trim() || null,
    threadId: params.get("thread")?.trim() || null,
    ...(attention && !params.has("thread") && { pendingAttention: true }),
  };
}

export async function fetchAuthSession(
  options?: CockpitHttpClientOptions,
): Promise<WireLocalAuthSessionState> {
  return await fetchJson<WireLocalAuthSessionState>(
    "/api/auth/session",
    { method: "GET" },
    options,
  );
}

export async function bootstrapLocalAuth(options?: BootstrapLocalAuthOptions): Promise<
  WireLocalAuthSessionState & {
    readonly pendingThreadId?: string;
    readonly pendingAttention?: boolean;
  }
> {
  const { nonce, threadId, pendingAttention } = consumeLaunchFragment(options);

  if (nonce !== null) {
    try {
      await fetchJson<WireLocalAuthCreateSessionResult>(
        "/api/auth/session",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ nonce }),
        },
        options,
      );
    } catch (error) {
      if (!(error instanceof CockpitHttpError && error.status === 401)) {
        throw error;
      }
    }
  }

  const session = await fetchAuthSession(options);
  if (pendingAttention) return { ...session, pendingAttention };
  return threadId === null ? session : { ...session, pendingThreadId: threadId };
}

export async function signInWithToken(
  token: string,
  options?: CockpitHttpClientOptions,
): Promise<WireLocalAuthCreateSessionResult> {
  return await fetchJson<WireLocalAuthCreateSessionResult>(
    "/api/auth/session",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    },
    options,
  );
}

export async function fetchShellSnapshot(
  params?: WireEnvironmentOrchestrationShellQuery,
  options?: CockpitHttpClientOptions,
): Promise<WireOrchestrationV2ShellHttpResponse> {
  const search = new URLSearchParams();
  if (params?.omitIdleSubagents !== undefined) {
    search.set("omitIdleSubagents", params.omitIdleSubagents);
  }
  if (params?.omitOlderSettled !== undefined) {
    search.set("omitOlderSettled", params.omitOlderSettled);
  }
  if (params?.resumeFrom !== undefined) {
    search.set("resumeFrom", params.resumeFrom);
  }
  const query = search.toString();
  const path = query.length > 0 ? `/api/orchestration/shell?${query}` : "/api/orchestration/shell";
  return await fetchJson<WireOrchestrationV2ShellHttpResponse>(
    path,
    {
      method: "GET",
      headers: {
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      },
    },
    options,
  );
}

export async function fetchBoundedThreadSnapshot(
  threadId: string,
  options?: CockpitHttpClientOptions,
) {
  const snapshot = await fetchJson<
    WireOrchestrationV2ThreadBoundedSnapshot | CompactBoundedSnapshot
  >(
    `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded?${new URLSearchParams(CLIENT_BOUNDED_OPT_INS)}`,
    { method: "GET", headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION } },
    options,
  );
  return "ids" in snapshot ? expandThreadIds(snapshot) : snapshot;
}

export async function fetchThreadHistory(
  threadId: string,
  params: Omit<WireEnvironmentOrchestrationThreadHistoryQuery, "compactIds" | "deferWork">,
  options?: CockpitHttpClientOptions,
): Promise<WireOrchestrationV2ThreadHistoryPage> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries({
    ...params,
    ...(params.view === "work" ? CLIENT_WORK_OPT_INS : CLIENT_HISTORY_OPT_INS),
  })) {
    if (value !== undefined) search.set(key, String(value));
  }
  const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}/history?${search.toString()}`;
  const page = await fetchJson<
    WireOrchestrationV2ThreadHistoryPage | WireOrchestrationV2CompactedThreadHistoryPage
  >(
    path,
    {
      method: "GET",
      headers: {
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      },
    },
    options,
  );
  return "ids" in page ? expandThreadIds(page) : page;
}

function isAllowedUploadUrl(raw: string): boolean {
  if (/^\/(?![/\\])/.test(raw)) {
    return true;
  }
  const currentOrigin = globalThis.window?.location?.origin;
  if (!currentOrigin || currentOrigin === "null") {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return (
      parsed.origin === currentOrigin &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
    );
  } catch {
    return false;
  }
}

export async function uploadAttachmentFile(
  uploadUrl: string,
  file: Blob | ArrayBuffer | Uint8Array,
  options?: UploadAttachmentFileOptions,
): Promise<void> {
  if (!isAllowedUploadUrl(uploadUrl)) {
    throw new CockpitHttpError({
      status: 400,
      message: "Attachment upload URL must be a same-origin relative path.",
    });
  }
  const fetchFn = getFetch(options?.fetchImpl);
  const contentType =
    options?.contentType ??
    (typeof Blob !== "undefined" && file instanceof Blob && file.type.length > 0
      ? file.type
      : "application/octet-stream");
  const body =
    file instanceof Uint8Array ? new Blob([file as BlobPart], { type: contentType }) : file;

  const response = await fetchFn(uploadUrl, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": contentType,
    },
    body,
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });

  if (response.status === 204) {
    return;
  }
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
}
