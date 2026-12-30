import type {
  WireCockpitUiCommandEvent,
  WireModelFavorite,
  WireOrchestrationV2SubagentSummary,
  WireProviderAuthState,
  WireServerDrainState,
  WireSupportedImageMimeType,
  WireWorktreeSetupSnapshot,
} from "@hobotnica/contracts/cockpitWireTypes";
import { compareDelegatedTaskObservations } from "@hobotnica/shared/delegatedTaskLifecycle";
import { SUPPORTED_IMAGE_MIME_TYPES } from "@hobotnica/shared/wireConstants";

import type { CockpitRpcClient, CockpitRpcError } from "../../wire/rpcClient.ts";
import { readSessionStorage, recordChunkReloadAttempt } from "../chunkReloadGuard.ts";
import {
  preBoundRawInput,
  sanitizeDraftText,
  validateGitHobotnicaInsertDraftCommand,
} from "../gitHobotnicaDraft.ts";
import type { ComposerDraft } from "../localPersistence.ts";
import type { ServerConfigState } from "../serverConfigReducer.ts";
import { createInitialActiveThreadState } from "../threadSync.ts";
import type { FocusNeedsYouTarget, InspectedChildState } from "./types.ts";

export const INITIAL_ATTENTION_STATE = {
  attentionReturnPoint: null,
  attentionReturnSerial: 0,
  compareOrigin: null,
  attentionScrollRestores: {},
  inspectorTab: "all",
} as const;

export function isSupportedImageMimeType(mimeType: string): mimeType is WireSupportedImageMimeType {
  return (SUPPORTED_IMAGE_MIME_TYPES as ReadonlyArray<string>).includes(mimeType);
}

export function defaultSetDocumentTitle(title: string): void {
  if (globalThis.document && globalThis.document.title !== title) {
    globalThis.document.title = title;
  }
}

export function defaultReloadPage(): void {
  recordChunkReloadAttempt(readSessionStorage(), Date.now);
  globalThis.window?.location.reload();
}

export function withDrainState(
  serverConfig: ServerConfigState,
  drainState: WireServerDrainState,
): ServerConfigState {
  if (serverConfig.config === null) return serverConfig;
  return { ...serverConfig, config: { ...serverConfig.config, drainState } };
}

export function defaultGetViewportWidth(): number {
  return typeof globalThis.window?.innerWidth === "number" ? globalThis.window.innerWidth : 1920;
}

export function createInitialInspectedChildState(): InspectedChildState {
  return {
    target: null,
    activeThread: createInitialActiveThreadState(),
    nativeWork: null,
    nativeLoading: false,
    nativeError: null,
    nativeRefreshedAtMs: null,
  };
}

export function applyAutoOpenFleet(
  fleetOpenByThreadId: Readonly<Record<string, boolean>>,
  threadIds: ReadonlyArray<string>,
): Readonly<Record<string, boolean>> {
  let next: Record<string, boolean> | null = null;
  for (const threadId of threadIds) {
    if (threadId.length === 0) continue;
    if (fleetOpenByThreadId[threadId] === undefined) {
      if (next === null) next = { ...fleetOpenByThreadId };
      next[threadId] = true;
    }
  }
  return next ?? fleetOpenByThreadId;
}

const MAX_EXTERNAL_DICTATION_BYTES = 32 * 1024;
const MAX_VOICE_DICTATION_BYTES = 64 * 1024;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeOptionalFocusId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || FORBIDDEN_RECORD_KEYS.has(trimmed)) return null;
  return trimmed;
}

function isCaptureId(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && value !== "" && value.length <= 256 && value.trim() === value)
  );
}

function isUnitLevel(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function sanitizeDictation(value: string, limit: number) {
  return sanitizeDraftText(preBoundRawInput(value, limit * 2), limit);
}

export function validateCockpitUiCommand(raw: unknown): WireCockpitUiCommandEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Readonly<Record<string, unknown>>;
  if (record.type === "insertDraft") {
    return validateGitHobotnicaInsertDraftCommand(record);
  }
  if (record.type === "voiceLevel") {
    const { source, captureId, rms, peak } = record;
    if (
      source !== "voice_control" ||
      captureId === null ||
      !isCaptureId(captureId) ||
      !isUnitLevel(rms) ||
      !isUnitLevel(peak)
    )
      return null;
    return { type: record.type, source, captureId, rms, peak };
  }
  if (record.type === "insertDictation" || record.type === "voiceStateChanged") {
    const { source, targetThreadId } = record;
    if (
      targetThreadId !== null &&
      (typeof targetThreadId !== "string" ||
        targetThreadId.length > 256 ||
        sanitizeOptionalFocusId(targetThreadId) !== targetThreadId ||
        /[\p{Cc}\p{Cf}]/u.test(targetThreadId))
    )
      return null;
    if (record.type === "voiceStateChanged") {
      const { phase, captureId, startedAtMs, truncatedByCap, partialText, errorMessage } = record;
      const { transport } = record;
      if (
        source !== "voice_control" ||
        (phase !== "idle" &&
          phase !== "recording" &&
          phase !== "transcribing" &&
          phase !== "cleaning" &&
          phase !== "error") ||
        !isCaptureId(captureId) ||
        (startedAtMs !== undefined &&
          (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs) || startedAtMs < 0)) ||
        (transport !== undefined && transport !== "live" && transport !== "batch") ||
        (truncatedByCap !== undefined && typeof truncatedByCap !== "boolean") ||
        (partialText !== undefined && typeof partialText !== "string") ||
        (errorMessage !== undefined && typeof errorMessage !== "string")
      )
        return null;
      return {
        type: record.type,
        source,
        phase,
        captureId,
        targetThreadId,
        ...(startedAtMs !== undefined && { startedAtMs }),
        ...(transport !== undefined && { transport }),
        ...(truncatedByCap !== undefined && { truncatedByCap }),
        ...(partialText !== undefined && {
          partialText: sanitizeDictation(partialText, MAX_VOICE_DICTATION_BYTES),
        }),
        ...(errorMessage !== undefined && { errorMessage: sanitizeDictation(errorMessage, 1024) }),
      };
    }
    const { mode, receivedAt, rawText, cleaned, cleanupPending, cleanupReplacement, captureId } =
      record;
    if (
      (source !== "external_dictation" && source !== "voice_control") ||
      (mode !== "append" && mode !== "replace") ||
      typeof record.text !== "string" ||
      (rawText !== undefined && typeof rawText !== "string") ||
      (cleaned !== undefined && typeof cleaned !== "boolean") ||
      (cleanupPending !== undefined && typeof cleanupPending !== "boolean") ||
      (cleanupReplacement !== undefined && typeof cleanupReplacement !== "boolean") ||
      (captureId !== undefined && !isCaptureId(captureId))
    )
      return null;
    const limit =
      source === "voice_control" ? MAX_VOICE_DICTATION_BYTES : MAX_EXTERNAL_DICTATION_BYTES;
    const text = sanitizeDictation(record.text, limit);
    if (!text.trim()) return null;
    return {
      type: "insertDictation",
      source,
      mode,
      text,
      ...(rawText !== undefined && { rawText: sanitizeDictation(rawText, limit) }),
      ...(cleaned !== undefined && { cleaned }),
      ...(cleanupPending !== undefined && { cleanupPending }),
      ...(cleanupReplacement !== undefined && { cleanupReplacement }),
      ...(captureId !== undefined && { captureId }),
      targetThreadId,
      receivedAt:
        typeof receivedAt === "string" && Number.isFinite(Date.parse(receivedAt))
          ? receivedAt
          : new Date().toISOString(),
    };
  }
  if (record.type !== "focus") return null;
  if (typeof record.threadId !== "string") return null;
  const threadId = record.threadId.trim();
  if (threadId.length === 0 || FORBIDDEN_RECORD_KEYS.has(threadId)) return null;
  const subagentId = sanitizeOptionalFocusId(record.subagentId);
  const childThreadId = sanitizeOptionalFocusId(record.childThreadId);
  const issuedAtMs =
    typeof record.issuedAtMs === "number" && Number.isFinite(record.issuedAtMs)
      ? record.issuedAtMs
      : Date.now();
  return {
    type: "focus",
    ...(record.mode === "follow" ? { mode: "follow" as const } : {}),
    threadId,
    subagentId,
    childThreadId,
    issuedAtMs,
  };
}

export function extractRunIdFromWaveId(waveId: string | null | undefined): string | null {
  if (!waveId) return null;
  const marker = waveId.indexOf(":wave-");
  if (marker <= 0) return null;
  return waveId.slice(0, marker);
}

export const MAX_THREAD_SUBAGENT_CACHES = 64;
// Matches the server's page ceiling so one 100-seat wave arrives in a single page.
export const THREAD_SUBAGENTS_PAGE_LIMIT = 100;
export const EMPTY_SUBAGENT_SUMMARIES: ReadonlyArray<WireOrchestrationV2SubagentSummary> = [];

export function mergeSubagentSummaryPages(
  existing: ReadonlyArray<WireOrchestrationV2SubagentSummary>,
  incoming: ReadonlyArray<WireOrchestrationV2SubagentSummary>,
): ReadonlyArray<WireOrchestrationV2SubagentSummary> {
  const byKey = new Map<string, WireOrchestrationV2SubagentSummary>();
  for (const entry of existing) {
    byKey.set(entry.subagentId, entry);
  }
  for (const entry of incoming) {
    const previous = byKey.get(entry.subagentId);
    if (
      previous === undefined ||
      compareDelegatedTaskObservations(entry.lifecycle, previous.lifecycle) >= 0
    ) {
      byKey.set(entry.subagentId, entry);
    }
  }
  return [...byKey.values()];
}

export const DRAFT_PERSIST_DEBOUNCE_MS = 250;
export const LIVE_DICTATION_PERSIST_MAX_WAIT_MS = 2_000;
export const HIGHLIGHT_WAVE_AUTO_CLEAR_MS = 2_200;
export const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  attachments: [],
};
export const INITIAL_FOCUS_NEEDS_YOU_TARGET: FocusNeedsYouTarget = {
  nonce: 0,
  childKey: null,
  requestId: null,
};

export function isActiveProviderAuthPhase(phase: WireProviderAuthState["phase"]): boolean {
  return phase === "starting" || phase === "waiting" || phase === "verifying";
}

export function applyOptimisticModelFavorite(
  currentFavorites: ReadonlyArray<WireModelFavorite> | null,
  provider: string,
  model: string,
  favorite: boolean,
): ReadonlyArray<WireModelFavorite> {
  const list = currentFavorites ?? [];
  const exists = list.some((entry) => entry.provider === provider && entry.model === model);
  if (favorite) {
    return exists ? list : [...list, { provider, model }];
  }
  return exists
    ? list.filter((entry) => !(entry.provider === provider && entry.model === model))
    : list;
}

export function isTerminalWorktreePhase(phase: WireWorktreeSetupSnapshot["phase"]): boolean {
  return phase === "done" || phase === "failed" || phase === "cancelled";
}

export function isThreadNotFoundRpcError(error: CockpitRpcError): boolean {
  return (
    error.kind === "fail" &&
    error.tag === "OrchestrationV2GetThreadProjectionError" &&
    typeof error.rawError === "object" &&
    error.rawError !== null &&
    (error.rawError as { reason?: unknown }).reason === "not_found"
  );
}

/** A stream error worth surfacing: not a plain disconnect, and the socket is still up. */
export function isReportableStreamError(
  error: CockpitRpcError,
  client: CockpitRpcClient | null,
): boolean {
  return error.kind !== "disconnected" && client?.connectionState === "connected";
}

export function omitKey<V>(
  record: Readonly<Record<string, V>>,
  key: string,
): Readonly<Record<string, V>> {
  if (!Object.hasOwn(record, key)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}
