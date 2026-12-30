// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the native session database read-only.
import type * as NodeSqlite from "node:sqlite";

import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  NATIVE_ID,
  describeAntigravitySubagentLaunches,
  type AntigravityChildLaunch,
  type BatchLaunch,
} from "./AntigravityChildIdentity.ts";
import { boundAntigravityToolText, isCutAntigravityToolText } from "./AntigravityProtocol.ts";

// Field numbers from the runtime's trajectory protos (exa.cortex_pb).
const STEP_METADATA = 5;
const METADATA_TOOL_CALL = 4;
const STEP_PLANNER_RESPONSE = 20;
const PLANNER_REPLY_TEXT = 1;
const PLANNER_TOOL_CALLS = 7;
const STEP_INVOKE_SUBAGENT = 143;
const INVOKE_SPECS = 9;
const INVOKE_RESULTS = 10;
const INVOKE_SUBAGENT_STEP_TYPE = 127;

// One open reads at most this much; past any bound the batch view stays as it was.
export const MAX_STEP_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
export const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_CHILDREN = 16;

export interface InvokeRecord {
  readonly toolCallId: string | undefined;
  readonly launches: ReadonlyArray<AntigravityChildLaunch>;
  readonly children: ReadonlyArray<{
    readonly conversationId: string;
    readonly logUri?: string | undefined;
  }>;
  /** How many children the call launched, when more may not have appeared yet. */
  readonly expectedChildren?: number | undefined;
  readonly awaitsSiblingsUntil?: number | undefined;
}

/** Length-delimited fields only; varints and fixed values are skipped. */
export function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// Keep a leading byte order mark: T3 stores launch text with it.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const messages = (bytes: Uint8Array, field: number) =>
  protoFields(bytes).flatMap(([number, value]) => (number === field ? [value] : []));
const message = (bytes: Uint8Array | undefined, field: number) =>
  bytes === undefined ? undefined : messages(bytes, field)[0];
const text = (bytes: Uint8Array | undefined, field: number) => {
  const value = message(bytes, field);
  return value === undefined ? undefined : textDecoder.decode(value);
};

/** Undefined for steps this reader cannot decode, so they never count as proof. */
const safely =
  <A>(decode: (payload: Uint8Array) => A) =>
  (payload: Uint8Array): A | undefined => {
    try {
      return decode(payload);
    } catch {
      return undefined;
    }
  };

const decodeInvokeRecord = safely((payload): InvokeRecord | undefined => {
  const invoke = message(payload, STEP_INVOKE_SUBAGENT);
  if (invoke === undefined) return undefined;
  const children = messages(invoke, INVOKE_RESULTS).map((result) => ({
    conversationId: text(result, 1) ?? "",
    logUri: text(result, 2) ?? "",
  }));
  if (!children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
  return {
    toolCallId: text(message(message(payload, STEP_METADATA), METADATA_TOOL_CALL), 1),
    launches: messages(invoke, INVOKE_SPECS).map((spec) => ({
      role: text(spec, 2) ?? "",
      prompt: text(spec, 3) ?? "",
    })),
    children,
  };
});

// A DONE response may still be asking the harness to execute tools.
export const antigravityFinalPlannerReply = safely((payload) => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined || message(planner, PLANNER_TOOL_CALLS) !== undefined) return undefined;
  return text(planner, PLANNER_REPLY_TEXT)?.trim() || undefined;
});

const plannerInvokeCallIds = safely((payload): ReadonlyArray<string> => {
  const planner = message(payload, STEP_PLANNER_RESPONSE);
  if (planner === undefined) return [];
  return messages(planner, PLANNER_TOOL_CALLS).flatMap((call) => {
    const id = text(call, 1);
    return text(call, 2) === "invoke_subagent" && id !== undefined ? [id] : [];
  });
});

const payloadOf = (row: unknown) =>
  row !== null &&
  typeof row === "object" &&
  "step_payload" in row &&
  row.step_payload instanceof Uint8Array
    ? row.step_payload
    : undefined;

const plannerCallIdsAt = (database: NodeSqlite.DatabaseSync, plannerIdx: number) => {
  const planner = payloadOf(
    database
      .prepare(
        "SELECT step_payload FROM steps WHERE idx = ? AND step_format = 0 AND length(step_payload) <= ?",
      )
      .get(plannerIdx, MAX_STEP_BYTES),
  );
  return planner === undefined ? undefined : plannerInvokeCallIds(planner);
};

const complete = (record: InvokeRecord) =>
  record.launches.length === record.children.length && record.children.length <= MAX_CHILDREN
    ? record
    : undefined;

/**
 * Auto-approved calls carry `<sessionId>:<plannerStep>`; the record with that planner call's id
 * is the proof. Permission prompts carry a random id, so the launch text must match one record
 * no auto-approved sibling claims, and no sibling may share the text.
 */
export function findInvokeRecord(
  database: NodeSqlite.DatabaseSync,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
): InvokeRecord | undefined {
  const plannerIdxOf = (nativeTaskId: string) => {
    const stepId = /^(.+):(\d+)$/.exec(nativeTaskId);
    return stepId === null ? undefined : stepId[1] === input.rootSessionId ? Number(stepId[2]) : -1;
  };
  const plannerIdx = plannerIdxOf(input.nativeTaskId);
  if (plannerIdx !== undefined) {
    if (plannerIdx < 0) return undefined;
    const callIds = plannerCallIdsAt(database, plannerIdx) ?? [];
    const [callId] = callIds;
    if (callIds.length !== 1) return undefined;
    // The record follows the planner step that issued the call.
    let rows = 0;
    let bytes = 0;
    for (const row of database
      .prepare(
        // SQLite returns only in-bound payloads, so an oversized row never reaches this process.
        "SELECT length(step_payload) AS size, CASE WHEN length(step_payload) <= ? THEN step_payload END AS step_payload FROM steps WHERE step_type = ? AND step_format = 0 AND idx > ? ORDER BY idx",
      )
      .iterate(MAX_STEP_BYTES, INVOKE_SUBAGENT_STEP_TYPE, plannerIdx)) {
      const size = row !== null && typeof row === "object" && "size" in row ? Number(row.size) : 0;
      rows += 1;
      bytes += size;
      if (rows > MAX_INVOKE_ROWS || size > MAX_STEP_BYTES || bytes > MAX_SCAN_BYTES)
        return undefined;
      const payload = payloadOf(row);
      const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
      if (record !== undefined && record.toolCallId === callId) return complete(record);
    }
    return undefined;
  }
  const totals = database
    .prepare(
      "SELECT count(*) AS rows, coalesce(sum(length(step_payload)), 0) AS bytes, coalesce(max(length(step_payload)), 0) AS largest, sum(step_format != 0) AS other FROM steps WHERE step_type = ?",
    )
    .get(INVOKE_SUBAGENT_STEP_TYPE);
  const total = (key: string) =>
    totals !== undefined && key in totals ? Number(totals[key as keyof typeof totals] ?? 0) : 0;
  const sameText = (launch: BatchLaunch) =>
    launch.title === input.launch.title && launch.prompt === input.launch.prompt;
  if (
    input.siblings.some(sameText) ||
    total("rows") > MAX_INVOKE_ROWS ||
    total("bytes") > MAX_SCAN_BYTES ||
    total("largest") > MAX_STEP_BYTES ||
    total("other") > 0
  ) {
    return undefined;
  }
  const claimed = new Set<string>();
  for (const sibling of input.siblings) {
    const idx = plannerIdxOf(sibling.nativeTaskId);
    // A sibling whose launch text is missing, or cut under the same roles, or whose planner step
    // is unreadable, cannot be ruled out.
    if (idx === undefined) {
      if (
        sibling.title === ANTIGRAVITY_SUBAGENT_BATCH_TITLE ||
        (sibling.title !== null && isCutAntigravityToolText(sibling.title)) ||
        (isCutAntigravityToolText(sibling.prompt) &&
          (sibling.title === null || sibling.title === input.launch.title))
      )
        return undefined;
      continue;
    }
    if (idx < 0) continue;
    const callIds = plannerCallIdsAt(database, idx);
    if (callIds === undefined || callIds.length === 0) return undefined;
    for (const callId of callIds) claimed.add(callId);
  }
  const matches: Array<InvokeRecord> = [];
  for (const row of database
    .prepare("SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx")
    .iterate(INVOKE_SUBAGENT_STEP_TYPE)) {
    const payload = payloadOf(row);
    const record = payload === undefined ? undefined : decodeInvokeRecord(payload);
    // An unreadable record could be an identical launch, so uniqueness is unproven.
    if (record === undefined) return undefined;
    if (record.toolCallId !== undefined && claimed.has(record.toolCallId)) continue;
    // T3 stored the launch from the bounded tool payload, so bound the record the same way.
    const described = describeAntigravitySubagentLaunches(
      record.launches.map((launch) => ({
        role: boundAntigravityToolText(launch.role),
        prompt: boundAntigravityToolText(launch.prompt),
      })),
    );
    if (sameText(described)) {
      matches.push(record);
    }
  }
  const [match] = matches;
  return matches.length === 1 && match !== undefined ? complete(match) : undefined;
}
