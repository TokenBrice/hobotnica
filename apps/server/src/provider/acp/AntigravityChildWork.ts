// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite reads the native session database read-only.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type { OrchestrationV2NativeChildWork } from "@hobotnica/contracts";
import type {
  AcpSubagentExecutedModel,
  AcpSubagentTranscript,
} from "@hobotnica/provider-acp/server/adapter";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  NATIVE_ID,
  antigravitySubagentLaunches,
  decodeArgument,
  sameExecutedModel,
  type AntigravityModelCatalog,
  type BatchLaunch,
} from "./AntigravityChildIdentity.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import {
  MAX_SCAN_BYTES,
  MAX_STEP_BYTES,
  findInvokeRecord,
  type InvokeRecord,
} from "./AntigravityProtobuf.ts";
import {
  NON_TOOL_RESULT_STEP_TYPES,
  decodeTranscriptLine,
  decodeTranscriptSteps,
  parseTranscriptTimestamp,
  stepsExecutedModel,
  stepsToSubagentEntries,
  transcriptSteps,
  type TranscriptStep,
} from "./AntigravityTranscriptProjection.ts";

export * from "./AntigravityChildIdentity.ts";
export { antigravityFinalPlannerReply, protoFields } from "./AntigravityProtobuf.ts";
export { decodeTranscriptSteps, stepsExecutedModel, stepsToSubagentEntries };

// Final drains and explicit transcript reads can inspect more history than a repeated live poll.
const MAX_LAUNCH_SCAN_BYTES = 16 * 1024 * 1024;
const TRANSCRIPT_BYTE_CAP = 256 * 1024;
const BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_MESSAGE_FILES = 8_192;
const MAX_INBOX_DIRECTORY_FILES = 16_384;
const INBOX_READ_CONCURRENCY = 4;
const POLL_LOOKUP_TTL_MS = 750;
const MAX_POLLED_SESSIONS = 8;
const MISSING_SIBLING_GRACE_MS = 30_000;
const MAX_DETACHED_CHILDREN = 1_024;

/** Reads the tail of the transcript at the named child's own unlinked profile path. */
async function readChildTranscriptRaw(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  byteCap: number,
) {
  const expected = (
    await antigravityManagedPath(
      profileRoot,
      [
        "antigravity-acp",
        "brain",
        child.conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ],
      "file",
    )
  )?.path;
  if (expected === undefined) return undefined;
  if (child.logUri !== undefined) {
    let named: string;
    try {
      named = NodeURL.fileURLToPath(child.logUri);
    } catch {
      return undefined;
    }
    if ((await NodeFSP.realpath(named).catch(() => undefined)) !== expected) return undefined;
  }
  const handle = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return undefined;
    const tailStart = Math.max(0, stat.size - byteCap);
    // One extra byte tells whether the retained tail starts on a line boundary.
    const readStart = Math.max(0, tailStart - 1);
    const buffer = Buffer.alloc(stat.size - readStart);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart);
    const bytes = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    if (tailStart > 0) {
      const newline = bytes.indexOf(0x0a);
      if (newline === -1) return { contents: "", truncated: true };
      lineStart = newline + 1;
    }
    const contents = bytes.toString("utf8", lineStart);
    return { contents, truncated: tailStart > 0 };
  } finally {
    await handle.close();
  }
}

async function readChildTranscript(
  profileRoot: string,
  child: InvokeRecord["children"][number],
  prompt: string,
  byteCap: number,
) {
  const raw = await readChildTranscriptRaw(profileRoot, child, byteCap);
  if (raw === undefined) return undefined;
  return {
    steps: raw.contents.length === 0 ? [] : transcriptSteps(raw.contents, prompt),
    truncated: raw.truncated,
  };
}

class AntigravityChildWorkReadError extends Schema.TaggedError<AntigravityChildWorkReadError>()(
  "AntigravityChildWorkReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity subagent records.";
  }
}

async function resolveAntigravityInvokeRecord(
  profileRoot: string,
  input: {
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
  },
  clock?: Clock.Clock,
): Promise<{ readonly record: InvokeRecord; readonly detached: boolean } | undefined> {
  const detached = await findDetachedInvokeRecord(
    profileRoot,
    input.rootSessionId,
    input.nativeTaskId,
    clock,
  );
  if (detached !== undefined) return { record: detached, detached: true };
  if (input.childSessionId != null && NATIVE_ID.test(input.childSessionId)) {
    return {
      detached: true,
      record: {
        toolCallId: input.nativeTaskId,
        launches: [{ role: input.launch.title ?? "", prompt: input.launch.prompt }],
        children: [{ conversationId: input.childSessionId }],
      },
    };
  }
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${input.rootSessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return undefined;
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const record = findInvokeRecord(database, input);
    return record === undefined ? undefined : { record, detached: false };
  } finally {
    database.close();
  }
}

/**
 * Reads standard timeline entries (thinking, typed tool calls, messages, errors) and what each
 * child ran on from the native Antigravity child transcript(s) launched by a subagent call.
 * Fails closed to no entries.
 */
export const readAntigravitySubagentTranscript = Effect.fn("readAntigravitySubagentTranscript")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId?: string | null | undefined;
    readonly launch: BatchLaunch;
    readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
    readonly finalize?: boolean | undefined;
    readonly catalog?: AntigravityModelCatalog | undefined;
    readonly executedModels?: ReadonlyMap<string, AcpSubagentExecutedModel> | undefined;
  }): Effect.fn.Return<AcpSubagentTranscript> {
    const none: AcpSubagentTranscript = { entries: [] };
    if (!NATIVE_ID.test(input.rootSessionId)) return none;
    const clock = input.finalize === true ? undefined : yield* Clock.Clock;
    const read = async (): Promise<AcpSubagentTranscript> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return none;
      const resolved = await resolveAntigravityInvokeRecord(profileRoot, input, clock);
      if (resolved === undefined) return none;
      const { record, detached } = resolved;
      const { launches, children } = record;
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      const multiChild = children.length > 1;
      const perChild = await Promise.all(
        children.map(async (child, index) => {
          const raw = await readChildTranscriptRaw(profileRoot, child, byteCap).catch(
            () => undefined,
          );
          const prior = input.executedModels?.get(child.conversationId);
          if (raw === undefined || raw.contents.length === 0) {
            return { entries: [], executed: prior };
          }
          const steps = decodeTranscriptSteps(raw.contents);
          const launch = launches[index];
          // Prefix even a lone child, so its item ids hold when a sibling appears later.
          const entries = stepsToSubagentEntries(steps, {
            prompt: launch?.prompt ?? input.launch.prompt,
            childPrefix: `${child.conversationId}:`,
            childLabel: multiChild ? launch?.role || child.conversationId : undefined,
            finalize: input.finalize,
          }).map((entry) => ({ ...entry, childKey: child.conversationId }));
          return { entries, executed: stepsExecutedModel(steps, input.catalog, prior) };
        }),
      );
      const executedModels = new Map(
        children.flatMap((child, index) => {
          const executed = perChild[index]?.executed;
          return executed === undefined ? [] : [[child.conversationId, executed] as const];
        }),
      );
      // A batch is labeled only once every launched child reported, all on one model.
      const [first, ...rest] = executedModels.values();
      const expected = Math.max(children.length, record.expectedChildren ?? 0);
      const executedModel =
        first === undefined
          ? undefined
          : !rest.every((other) => sameExecutedModel(first, other))
            ? null
            : executedModels.size === expected
              ? first
              : undefined;
      const attribution = { executedModels, executedModel };
      const settled =
        clock !== undefined && detached
          ? await areDetachedChildrenSettled(
              profileRoot,
              input.rootSessionId,
              children,
              record.awaitsSiblingsUntil,
              clock,
            )
          : false;
      const settlement = settled ? { settled: true } : {};
      if (!multiChild)
        return {
          entries: perChild.flatMap((child) => child.entries),
          ...attribution,
          ...settlement,
        };
      // Undated entries inherit their child's previous timestamp so the comparator stays total.
      const entries = perChild
        .map((child) => child.entries)
        .flatMap((entries) => {
          let lastMs = 0;
          return entries.map((entry) => {
            lastMs =
              entry.createdAt === undefined ? lastMs : DateTime.toEpochMillis(entry.createdAt);
            return { entry, ms: lastMs };
          });
        })
        .map((keyed, position) => ({ ...keyed, position }))
        .sort((left, right) => left.ms - right.ms || left.position - right.position)
        .map(({ entry }) => entry);
      return { entries, ...attribution, ...settlement };
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => none));
  },
);

/** Children a subagent tool call launched, proven by the parent's own session record. */
export const readAntigravityChildWork = Effect.fn("readAntigravityChildWork")(function* (input: {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly nativeTaskId: string;
  readonly launch: BatchLaunch;
  /** The thread's other Antigravity batches from this instance. */
  readonly siblings: ReadonlyArray<BatchLaunch & { readonly nativeTaskId: string }>;
}) {
  if (!NATIVE_ID.test(input.rootSessionId)) return [];
  return yield* Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<OrchestrationV2NativeChildWork>> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return [];
      const resolved = await resolveAntigravityInvokeRecord(profileRoot, input);
      if (resolved === undefined) return [];
      const { launches, children } = resolved.record;
      // One budget for the whole batch, so the response stays small however many children ran.
      const byteCap = Math.min(
        TRANSCRIPT_BYTE_CAP,
        Math.floor(BATCH_TRANSCRIPT_BYTES / Math.max(1, children.length)),
      );
      return Promise.all(
        children.map(async (child, index) => {
          const transcript = await readChildTranscript(
            profileRoot,
            child,
            launches[index]?.prompt ?? "",
            byteCap,
          ).catch(() => undefined);
          return {
            conversationId: child.conversationId,
            role: launches[index]?.role ?? "",
            prompt: launches[index]?.prompt ?? "",
            steps: transcript?.steps ?? null,
            truncated: transcript?.truncated ?? false,
          };
        }),
      );
    },
    catch: (cause) => new AntigravityChildWorkReadError({ cause }),
  });
});

const decodeChildMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      sender: Schema.String,
      timestamp: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
      sourceMetadata: Schema.optional(
        Schema.Struct({
          conversationId: Schema.optional(Schema.String),
          tool: Schema.optional(
            Schema.Struct({
              conversationId: Schema.optional(Schema.String),
              toolCall: Schema.optional(
                Schema.Struct({
                  id: Schema.String,
                  name: Schema.String,
                  argumentsJson: Schema.optional(Schema.String),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

const decodeDetachedSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      subagentDescriptor: Schema.optional(
        Schema.Struct({
          role: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
);

class InboxBudgetExceeded extends Schema.TaggedError<InboxBudgetExceeded>()(
  "InboxBudgetExceeded",
  {},
) {}

const isInboxBudgetExceeded = Schema.is(InboxBudgetExceeded);

interface InboxBudget {
  remaining: number;
}

async function readInboxFile(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  budget: InboxBudget,
) {
  const file = await antigravityManagedPath(profileRoot, segments, "file");
  if (file === undefined || file.info.size > MAX_STEP_BYTES) {
    throw new Error("Unreadable or oversized inbox");
  }
  if (file.info.size > budget.remaining) throw new InboxBudgetExceeded();
  budget.remaining -= file.info.size;
  // A message can grow after lstat. Never read beyond the size charged to this scan.
  const handle = await NodeFSP.open(
    file.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const buffer = Buffer.alloc(file.info.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length || (await handle.stat()).size !== bytesRead) {
      throw new Error("Inbox changed during scan");
    }
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

type ChildMessage = Option.Option.Value<ReturnType<typeof decodeChildMessage>>;

// Launch matching requires every file. In the parent's inbox an incomplete report cannot
// invalidate other children's reports, but the scan as a whole must still respect its limits.
async function forEachInboxMessage(
  profileRoot: string,
  conversationId: string,
  budget: InboxBudget,
  mode: "launches" | "reports",
  onMessage: (message: ChildMessage) => void,
) {
  const directory = ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return;
  // `read.json` is the runtime's read receipts, not a message.
  const names = (await NodeFSP.readdir(inbox.path)).filter(
    (name) => name.endsWith(".json") && name !== "read.json",
  );
  if (names.length > MAX_MESSAGE_FILES) throw new Error("Too many messages");
  for (let i = 0; i < names.length; i += INBOX_READ_CONCURRENCY) {
    const batch = names.slice(i, i + INBOX_READ_CONCURRENCY);
    const messages = await Promise.all(
      batch.map(async (name) => {
        try {
          const raw = await readInboxFile(profileRoot, [...directory, name], budget);
          return Option.getOrThrow(decodeChildMessage(raw));
        } catch (error) {
          if (mode === "launches" || isInboxBudgetExceeded(error)) throw error;
          return undefined;
        }
      }),
    );
    for (const message of messages) if (message !== undefined) onMessage(message);
  }
}

async function readInbox(profileRoot: string, conversationId: string, budget: InboxBudget) {
  const messages: ChildMessage[] = [];
  await forEachInboxMessage(profileRoot, conversationId, budget, "launches", (message) =>
    messages.push(message),
  );
  return messages;
}

async function listDetachedChildIds(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const directory = ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"];
  const children = await antigravityManagedPath(profileRoot, directory, "directory");
  if (children === undefined) {
    // Replayed calls can have no detached records. Only ENOENT proves absence, and
    // probing the full path at once would follow links in intermediate directories.
    let current = profileRoot;
    for (const segment of directory) {
      current = NodePath.join(current, segment);
      const entry = await NodeFSP.lstat(current).catch((cause: unknown) =>
        Predicate.hasProperty(cause, "code") && cause.code === "ENOENT" ? null : undefined,
      );
      if (entry === null) return [];
      if (!entry?.isDirectory()) return undefined;
    }
    return undefined;
  }
  const entries = await NodeFSP.readdir(children.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const childIds = entries.flatMap((name) =>
    name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
  );
  return childIds.length > MAX_DETACHED_CHILDREN ? undefined : childIds;
}

function detachedLaunchCall(message: ChildMessage, rootSessionId: string) {
  const tool = message.sourceMetadata?.tool;
  const call = tool?.toolCall;
  return message.sender === rootSessionId &&
    (tool?.conversationId === undefined || tool.conversationId === rootSessionId) &&
    (call?.name === "invoke_subagent" || call?.name === "swarm")
    ? call
    : undefined;
}

function swarmRoleLabel(descriptorRole: string | undefined): string | undefined {
  const trimmed = descriptorRole?.trim() ?? "";
  const match = /^Swarm Worker \((.+)\)$/.exec(trimmed);
  return match?.[1] !== undefined ? `@${match[1].trim()}` : undefined;
}

const decodeSwarmRoster = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      members: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            conversation_id: Schema.optional(Schema.String),
            role: Schema.optional(Schema.String),
            killed: Schema.optional(Schema.Boolean),
            desired_state: Schema.optional(Schema.String),
            phase: Schema.optional(Schema.String),
            wake_mode: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);

interface DiskSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly killed: boolean;
  readonly parked: boolean;
}

async function readDiskSwarmMembersByConversationId(
  profileRoot: string,
  rootSessionId: string,
): Promise<ReadonlyMap<string, DiskSwarmMember>> {
  const file = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return new Map();
  const raw = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (raw === undefined) return new Map();
  const decoded = Option.getOrUndefined(decodeSwarmRoster(raw));
  const members = decoded?.members;
  if (members === undefined) return new Map();
  const byConversation = new Map<string, DiskSwarmMember>();
  for (const [name, member] of Object.entries(members)) {
    const convId = member.conversation_id;
    if (convId === undefined || !NATIVE_ID.test(convId)) continue;
    const role = member.role ?? "worker";
    if (role === "coordinator") continue;
    const killed =
      member.killed === true ||
      member.desired_state === "KILLED" ||
      member.phase === "KILLED" ||
      member.desired_state === "STOPPED" ||
      member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    byConversation.set(convId, { name, role, killed, parked });
  }
  return byConversation;
}

async function readDetachedSubagent(profileRoot: string, rootSessionId: string, childId: string) {
  const file = await antigravityManagedPath(
    profileRoot,
    [
      "antigravity-acp",
      "brain",
      rootSessionId,
      ".system_generated",
      "subagents",
      `${childId}.json`,
    ],
    "file",
  );
  if (file === undefined || file.info.size > MAX_STEP_BYTES) return undefined;
  const contents = await NodeFSP.readFile(file.path, "utf8").catch(() => undefined);
  if (contents === undefined) return undefined;
  const record = Option.getOrUndefined(decodeDetachedSubagent(contents));
  return record !== undefined &&
    (record.conversationId === undefined || record.conversationId === childId)
    ? record
    : undefined;
}

type PollLookup<A> = (clock: Clock.Clock, key: string, read: () => Promise<A>) => Promise<A>;

/** Shares one read between concurrent followers, and briefly afterwards when `isComplete`. */
function makePollLookup<A>(isComplete: (result: A) => boolean): PollLookup<A> {
  const cache = new Map<string, { expires: number; result: Promise<A> }>();
  return (clock, key, read) => {
    const now = clock.currentTimeMillisUnsafe();
    for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id);
    const cached = cache.get(key);
    if (cached !== undefined) return cached.result;
    const oldest = cache.keys().next().value;
    if (cache.size >= MAX_POLLED_SESSIONS && oldest !== undefined) cache.delete(oldest);
    const entry = { expires: Infinity, result: read() };
    cache.set(key, entry);
    const forget = () => {
      if (cache.get(key) === entry) cache.delete(key);
    };
    return entry.result.then(
      (result) => {
        if (isComplete(result))
          entry.expires = clock.currentTimeMillisUnsafe() + POLL_LOOKUP_TTL_MS;
        else forget();
        return result;
      },
      (error: unknown) => {
        forget();
        throw error;
      },
    );
  };
}

interface ResolvedLaunch {
  readonly message: ChildMessage;
  readonly launchedAt: number;
}

type LaunchesByCall = ReadonlyMap<string, ReadonlyMap<string, ResolvedLaunch>>;

interface LaunchScan {
  readonly launches: LaunchesByCall;
  readonly complete: boolean;
}

/** agy writes a child's launching message once, so a resolved child's inbox is never reread for it. */
interface LaunchIndex {
  readonly byChild: Map<string, ReadonlyMap<string, ResolvedLaunch>>;
  /** Calls answered by a complete scan. A later unreadable sibling does not withdraw them. */
  readonly provenCalls: Set<string>;
}

interface PollState {
  readonly launchIndexes: Map<string, LaunchIndex>;
  readonly launches: PollLookup<LaunchScan>;
  readonly senders: PollLookup<ParentInbox | undefined>;
}

// Live polls share state within one runtime, identified by its clock. Explicit reads and final
// drains pass no clock and always see fresh records.
const pollStates = new WeakMap<Clock.Clock, PollState>();

function pollStateFor(clock: Clock.Clock): PollState {
  const existing = pollStates.get(clock);
  if (existing !== undefined) return existing;
  const created: PollState = {
    launchIndexes: new Map(),
    launches: makePollLookup((scan) => scan.complete),
    senders: makePollLookup((parent) => parent !== undefined),
  };
  pollStates.set(clock, created);
  return created;
}

const makeLaunchIndex = (): LaunchIndex => ({ byChild: new Map(), provenCalls: new Set() });

function launchIndexFor(state: PollState, key: string): LaunchIndex {
  const index = state.launchIndexes.get(key) ?? makeLaunchIndex();
  state.launchIndexes.delete(key);
  state.launchIndexes.set(key, index);
  const oldest = state.launchIndexes.keys().next().value;
  if (state.launchIndexes.size > MAX_POLLED_SESSIONS && oldest !== undefined)
    state.launchIndexes.delete(oldest);
  return index;
}

async function scanLaunches(
  profileRoot: string,
  rootSessionId: string,
  childIds: ReadonlyArray<string>,
  index: LaunchIndex,
  byteLimit: number,
  now: number,
): Promise<LaunchScan> {
  const listed = new Set(childIds);
  for (const childId of index.byChild.keys()) {
    if (!listed.has(childId)) index.byChild.delete(childId);
  }
  const budget = { remaining: byteLimit };
  let complete = true;
  for (const childId of childIds) {
    if (index.byChild.has(childId)) continue;
    const messages = await readInbox(profileRoot, childId, budget).catch(() => undefined);
    // An unreadable or oversized sibling inbox could also claim a call, so new calls stay unproven.
    if (messages === undefined) {
      complete = false;
      continue;
    }
    const calls = new Map<string, ResolvedLaunch>();
    for (const message of messages) {
      const call = detachedLaunchCall(message, rootSessionId);
      if (call === undefined || calls.has(call.id)) continue;
      calls.set(call.id, { message, launchedAt: Math.min(now, messageTime(message, now)) });
    }
    if (calls.size > 0) index.byChild.set(childId, calls);
  }
  const launches = new Map<string, Map<string, ResolvedLaunch>>();
  for (const childId of childIds) {
    for (const [callId, launch] of index.byChild.get(childId) ?? []) {
      if (complete) index.provenCalls.add(callId);
      else if (!index.provenCalls.has(callId)) continue;
      const byChild = launches.get(callId) ?? new Map<string, ResolvedLaunch>();
      byChild.set(childId, launch);
      launches.set(callId, byChild);
    }
  }
  return { launches, complete };
}

async function readLaunches(
  profileRoot: string,
  rootSessionId: string,
  childIds: ReadonlyArray<string>,
  clock: Clock.Clock | undefined,
): Promise<LaunchesByCall> {
  if (clock === undefined) {
    const scan = await scanLaunches(
      profileRoot,
      rootSessionId,
      childIds,
      makeLaunchIndex(),
      MAX_LAUNCH_SCAN_BYTES,
      0,
    );
    return scan.launches;
  }
  const state = pollStateFor(clock);
  // A newly launched sibling invalidates the snapshot even inside the polling interval.
  const scan = await state.launches(
    clock,
    JSON.stringify([profileRoot, rootSessionId, childIds]),
    () =>
      scanLaunches(
        profileRoot,
        rootSessionId,
        childIds,
        launchIndexFor(state, JSON.stringify([profileRoot, rootSessionId])),
        MAX_SCAN_BYTES,
        clock.currentTimeMillisUnsafe(),
      ),
  );
  return scan.launches;
}

const launchArguments = (message: ChildMessage) => {
  const argumentsJson = message.sourceMetadata?.tool?.toolCall?.argumentsJson;
  return antigravitySubagentLaunches(
    argumentsJson === undefined ? undefined : Option.getOrUndefined(decodeArgument(argumentsJson)),
  );
};

/**
 * When a batch call stops waiting for workers it asked for but that have no record yet. Followers
 * and turn settlement share this bound, so a worker that never appears cannot hold the turn open.
 */
function siblingDeadline(children: ReadonlyMap<string, ResolvedLaunch>): number | undefined {
  let expected = 0;
  let launchedAt = Number.NEGATIVE_INFINITY;
  for (const launch of children.values()) {
    expected = Math.max(expected, launchArguments(launch.message)?.length ?? 0);
    launchedAt = Math.max(launchedAt, launch.launchedAt);
  }
  return expected > children.size ? launchedAt + MISSING_SIBLING_GRACE_MS : undefined;
}

/**
 * agy 1.5 records detached children under `subagents/` instead of a SQLite `INVOKE_SUBAGENT` step;
 * the child's own inbox carries the parent's launching `invoke_subagent` tool call id.
 */
async function findDetachedInvokeRecord(
  profileRoot: string,
  rootSessionId: string,
  nativeTaskId: string,
  clock: Clock.Clock | undefined,
): Promise<InvokeRecord | undefined> {
  const childIds = await listDetachedChildIds(profileRoot, rootSessionId);
  if (childIds === undefined || childIds.length === 0) return undefined;
  const launches = await readLaunches(profileRoot, rootSessionId, childIds, clock);
  const candidates = launches.get(nativeTaskId);
  if (candidates === undefined) return undefined;
  const matches: Array<InvokeRecord & { readonly isSwarm: boolean }> = [];
  const awaitsSiblingsUntil = siblingDeadline(candidates);
  for (const [childId, { message: launchMessage }] of candidates) {
    const subagent = await readDetachedSubagent(profileRoot, rootSessionId, childId);
    if (subagent === undefined) return undefined;
    const call = launchMessage.sourceMetadata?.tool?.toolCall;
    const isSwarm = call?.name === "swarm";
    const argLaunches = launchArguments(launchMessage);
    const descriptorLabel = swarmRoleLabel(subagent.subagentDescriptor?.role);
    const matchedLaunch =
      isSwarm && descriptorLabel !== undefined
        ? (argLaunches?.find((entry) => entry.role.startsWith(descriptorLabel)) ?? {
            role: descriptorLabel,
            prompt: launchMessage.content ?? argLaunches?.[0]?.prompt ?? "",
          })
        : argLaunches?.[0];
    matches.push({
      isSwarm,
      toolCallId: nativeTaskId,
      expectedChildren: argLaunches?.length,
      awaitsSiblingsUntil,
      launches: [
        matchedLaunch ?? {
          role: descriptorLabel ?? subagent.subagentDescriptor?.role ?? "",
          prompt: launchMessage.content ?? "",
        },
      ],
      children: [{ conversationId: childId }],
    });
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1 && matches.every((entry) => entry.isSwarm)) {
    const ordered = [...matches].sort((left, right) =>
      (left.launches[0]?.role ?? "").localeCompare(right.launches[0]?.role ?? "", undefined, {
        numeric: true,
      }),
    );
    return {
      toolCallId: nativeTaskId,
      launches: ordered.flatMap((entry) => entry.launches),
      children: ordered.flatMap((entry) => entry.children),
      expectedChildren: Math.max(...ordered.map((entry) => entry.expectedChildren ?? 0)),
      awaitsSiblingsUntil,
    };
  }
  return undefined;
}

const PENDING_REPLY_TAIL_BYTES = 64 * 1024;
const HIGH_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_HIGH";
const LOW_PRIORITY_MESSAGE = "MESSAGE_PRIORITY_LOW";

const decodeReadReceipts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Boolean)),
);

const decodeInboxPriorityMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      timestamp: Schema.optional(Schema.String),
      priority: Schema.optional(Schema.String),
    }),
  ),
);

/** Whether a high-priority message waits unread; `undefined` when the inbox cannot be read in full. */
async function readUnreadWakingInboxMessage(
  profileRoot: string,
  sessionId: string,
  budget: InboxBudget,
  after?: number,
): Promise<boolean | undefined> {
  const directory = ["antigravity-acp", "brain", sessionId, ".system_generated", "messages"];
  const inbox = await antigravityManagedPath(profileRoot, directory, "directory");
  if (inbox === undefined) return false;
  const entries = await NodeFSP.readdir(inbox.path).catch(() => undefined);
  if (entries === undefined) return undefined;
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (messageNames.length === 0) return false;
  if (messageNames.length > MAX_INBOX_DIRECTORY_FILES) return undefined;
  let readReceipts: Readonly<Record<string, boolean>> = {};
  if (entries.includes("read.json")) {
    const rawReceipts = await readInboxFile(profileRoot, [...directory, "read.json"], budget).catch(
      () => undefined,
    );
    if (rawReceipts === undefined) return undefined;
    const decodedReceipts = decodeReadReceipts(rawReceipts);
    if (Option.isNone(decodedReceipts)) return undefined;
    readReceipts = decodedReceipts.value;
  }
  const unreadNames = messageNames.filter((name) => readReceipts[name.slice(0, -5)] !== true);
  if (unreadNames.length === 0) return false;
  if (unreadNames.length > MAX_MESSAGE_FILES) return undefined;
  let unreadable = false;
  for (const name of unreadNames) {
    const raw = await readInboxFile(profileRoot, [...directory, name], budget).catch(
      () => undefined,
    );
    const decoded = raw === undefined ? Option.none() : decodeInboxPriorityMessage(raw);
    if (Option.isNone(decoded)) {
      unreadable = true;
      continue;
    }
    if (decoded.value.id !== undefined && readReceipts[decoded.value.id] === true) continue;
    if (
      decoded.value.priority === HIGH_PRIORITY_MESSAGE &&
      (after === undefined || messageTime(decoded.value, Number.POSITIVE_INFINITY) > after)
    )
      return true;
  }
  return unreadable ? undefined : false;
}

async function readLastTranscriptLine(
  profileRoot: string,
  sessionId: string,
  skipCheckpoints = false,
): Promise<(TranscriptStep & { readonly compacted: boolean }) | undefined> {
  const transcript = await antigravityManagedPath(
    profileRoot,
    ["antigravity-acp", "brain", sessionId, ".system_generated", "logs", "transcript.jsonl"],
    "file",
  );
  if (transcript === undefined) return undefined;
  const handle = await NodeFSP.open(
    transcript.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return undefined;
    for (const byteCap of [PENDING_REPLY_TAIL_BYTES, TRANSCRIPT_BYTE_CAP]) {
      const start = Math.max(0, stat.size - byteCap);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      let end = bytesRead;
      let compacted = false;
      while (end > 0) {
        if (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d) {
          end -= 1;
          continue;
        }
        const newline = buffer.lastIndexOf(0x0a, end - 1);
        if (newline === -1 && start > 0) break;
        const line = buffer.toString("utf8", newline + 1, end);
        const step = Option.getOrUndefined(decodeTranscriptLine(line));
        if (step === undefined) return undefined;
        if (!skipCheckpoints || step.type !== "CHECKPOINT") return { ...step, compacted };
        compacted = true;
        end = newline;
      }
      if (start === 0) return undefined;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * agy keeps a stopped child ALIVE and resumes it only on a waking message, whatever its last step.
 * So a child is stopped when its newest step predates the stop notice and nothing woke it since.
 * `created_at` has whole seconds: a step in the notice's second, or an unreadable record, stays at work.
 */
async function stoppedByNotice(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  stoppedAt: number | undefined,
  budget: InboxBudget,
  knownStep?: TranscriptStep,
): Promise<boolean> {
  if (stoppedAt === undefined) return false;
  const stoppedSecond = Math.floor(stoppedAt / 1000) * 1000;
  // A low-priority notice (e.g. its killed task's report) arrives after the stop without waking it.
  const wokenSince = childInbox.some(
    (message) =>
      message.priority !== LOW_PRIORITY_MESSAGE &&
      messageTime(message, Number.POSITIVE_INFINITY) >= stoppedSecond,
  );
  if (wokenSince) return false;
  const lastStep =
    knownStep ?? (await readLastTranscriptLine(profileRoot, childId).catch(() => undefined));
  const stepAt = parseTranscriptTimestamp(lastStep?.created_at);
  if (lastStep === undefined || stepAt === undefined) return false;
  if (DateTime.toEpochMillis(stepAt) >= stoppedSecond) return false;
  const unreadWake = await readUnreadWakingInboxMessage(profileRoot, childId, budget).catch(
    () => undefined,
  );
  if (unreadWake !== false) return false;
  // A wake dequeued between the two reads leaves no unread message but appends a step.
  const stepAfterInbox = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
  return (
    stepAfterInbox?.step_index === lastStep.step_index &&
    stepAfterInbox.type === lastStep.type &&
    stepAfterInbox.status === lastStep.status
  );
}

const RUNNING_STEP_STATUSES = new Set(["RUNNING", "PENDING", "IN_PROGRESS"]);
const isRunningStep = (step: TranscriptStep) =>
  RUNNING_STEP_STATUSES.has(step.status?.trim().toUpperCase() ?? "");

const isWakingStep = (step: TranscriptStep) =>
  step.type === "SYSTEM_MESSAGE" &&
  (step.content === undefined ||
    step.content.includes(`priority=${HIGH_PRIORITY_MESSAGE}`) ||
    !step.content.includes(`priority=${LOW_PRIORITY_MESSAGE}`));

/**
 * True when `agy` still owes a reply: to a queued or dequeued high-priority wake, or to a tool
 * result that compaction followed. A bare tool result does not count, because a released command
 * or a worker continuation can end the turn on one.
 * Fails closed when records are missing, linked, or unreadable.
 */
export const readAntigravityPendingReply = Effect.fn("readAntigravityPendingReply")(
  function* (input: { readonly profileDirectory: string; readonly sessionId: string }) {
    if (!NATIVE_ID.test(input.sessionId)) return false;
    const read = async (): Promise<boolean> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      if (profileRoot === undefined) return false;
      if (
        await readUnreadWakingInboxMessage(profileRoot, input.sessionId, {
          remaining: MAX_SCAN_BYTES,
        })
      )
        return true;
      const lastStep = await readLastTranscriptLine(profileRoot, input.sessionId, true);
      if (lastStep === undefined) return false;
      if (lastStep.compacted && !NON_TOOL_RESULT_STEP_TYPES.has(lastStep.type)) {
        return lastStep.status === "DONE" || lastStep.status === "ERROR" || isRunningStep(lastStep);
      }
      return isWakingStep(lastStep);
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed(() => false));
  },
);

const messageTime = (message: Pick<ChildMessage, "timestamp">, missing: number) => {
  const time = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp);
  return Number.isNaN(time) ? missing : time;
};

// agy writes one of these to the parent when a server restart or the user's Stop ends every
// subagent and background task. It leaves the stopped children's records ALIVE.
const STOP_NOTICE_REASONS = [
  "stopped due to server restart",
  "stopped due to user force cancellation",
] as const;

// A child's idle report quotes its last response, so only a notice that names no child counts.
const isStopNotice = (message: ChildMessage) =>
  message.sender === "system" &&
  message.sourceMetadata?.conversationId === undefined &&
  (message.content ?? "").startsWith("[Notice]") &&
  STOP_NOTICE_REASONS.some((reason) => message.content?.includes(reason));

interface ParentInbox {
  readonly reported: Map<string, number>;
  stoppedAt: number | undefined;
}

function recordReport(parent: ParentInbox, message: ChildMessage) {
  // A system idle notice names its child only in metadata.
  const id = message.sender === "system" ? message.sourceMetadata?.conversationId : message.sender;
  if (id !== undefined) {
    const time = messageTime(message, Number.POSITIVE_INFINITY);
    parent.reported.set(id, Math.max(parent.reported.get(id) ?? Number.NEGATIVE_INFINITY, time));
  } else if (isStopNotice(message)) {
    const time = messageTime(message, Number.NaN);
    if (!Number.isNaN(time)) parent.stoppedAt = Math.max(parent.stoppedAt ?? time, time);
  }
}

async function readInboxSenders(
  profileRoot: string,
  conversationId: string,
): Promise<ParentInbox | undefined> {
  const parent: ParentInbox = { reported: new Map(), stoppedAt: undefined };
  return forEachInboxMessage(
    profileRoot,
    conversationId,
    { remaining: MAX_SCAN_BYTES },
    "reports",
    (message) => recordReport(parent, message),
  ).then(
    () => parent,
    () => undefined,
  );
}

async function activeSinceReport(
  profileRoot: string,
  childId: string,
  childInbox: ReadonlyArray<ChildMessage>,
  ancestorIds: ReadonlyArray<string>,
  lastReport: number | undefined,
  scan: ChildScan,
) {
  if (lastReport === undefined) return true;
  if (
    childInbox.some(
      (message) =>
        message.priority !== LOW_PRIORITY_MESSAGE &&
        ancestorIds.includes(message.sender) &&
        messageTime(message, Number.NEGATIVE_INFINITY) > lastReport,
    )
  )
    return true;
  // A child can wake on its own background task. A dequeued wake survives in the transcript.
  if (await readUnreadWakingInboxMessage(profileRoot, childId, scan, lastReport)) return true;
  const step = await readLastTranscriptLine(profileRoot, childId, true).catch(() => undefined);
  if (step === undefined || !isWakingStep(step)) return false;
  const at = parseTranscriptTimestamp(step.created_at);
  return at !== undefined && DateTime.toEpochMillis(at) > lastReport;
}

const MAX_DESCENDANT_DEPTH = 4;

interface ChildScan extends InboxBudget {
  descendants: number;
}

const childScan = (): ChildScan => ({
  remaining: MAX_SCAN_BYTES,
  descendants: MAX_DETACHED_CHILDREN,
});

async function readChildInbox(profileRoot: string, childId: string, scan: ChildScan) {
  try {
    return await readInbox(profileRoot, childId, scan);
  } catch (error) {
    if (isInboxBudgetExceeded(error)) throw error;
    return undefined;
  }
}

// A stop applies to every descendant, but a later wake only needs to reach its own branch.
async function branchAtWork(
  profileRoot: string,
  ancestorIds: ReadonlyArray<string>,
  childId: string,
  messages: ReadonlyArray<ChildMessage>,
  parent: ParentInbox,
  scan: ChildScan,
): Promise<boolean> {
  if (
    (await activeSinceReport(
      profileRoot,
      childId,
      messages,
      ancestorIds,
      parent.reported.get(childId),
      scan,
    )) &&
    !(await stoppedByNotice(profileRoot, childId, messages, parent.stoppedAt, scan))
  )
    return true;
  if (ancestorIds.length > MAX_DESCENDANT_DEPTH) return false;
  const descendants = await listDetachedChildIds(profileRoot, childId);
  if (!descendants?.length) return false;
  const inbox: ParentInbox = { reported: new Map(), stoppedAt: parent.stoppedAt };
  for (const message of messages) recordReport(inbox, message);
  const ancestors = [...ancestorIds, childId];
  for (const id of descendants) {
    if (ancestors.includes(id)) continue;
    if (scan.descendants <= 0) throw new InboxBudgetExceeded();
    scan.descendants -= 1;
    const record = await readDetachedSubagent(profileRoot, childId, id);
    if (record === undefined || record.state === "SUBAGENT_STATE_KILLED") continue;
    const childMessages = await readChildInbox(profileRoot, id, scan);
    if (
      childMessages !== undefined &&
      (await branchAtWork(profileRoot, ancestors, id, childMessages, inbox, scan))
    )
      return true;
  }
  return false;
}

// Both transcript followers and turn settlement must agree when a reported child wakes again.
async function detachedChildAtWork(
  profileRoot: string,
  rootSessionId: string,
  childId: string,
  parent: ParentInbox,
  swarmMember: DiskSwarmMember | undefined,
  scan: ChildScan,
  purpose: "settlement" | "launches",
): Promise<ReadonlyArray<ChildMessage> | "settled" | undefined> {
  if (swarmMember?.killed || swarmMember?.parked) return "settled";
  const record = await readDetachedSubagent(profileRoot, rootSessionId, childId);
  if (record?.state === "SUBAGENT_STATE_KILLED") return "settled";
  // A live transcript poll need not rescan the launch inbox until a report or stop arrives.
  if (purpose === "settlement" && !parent.reported.has(childId) && parent.stoppedAt === undefined)
    return [];
  const messages = await readChildInbox(profileRoot, childId, scan);
  if (messages === undefined) return undefined;
  if (swarmMember !== undefined) {
    // Board notices do not settle a working roster member. A restart may leave it marked working.
    if (parent.stoppedAt === undefined) return messages;
    const step = await readLastTranscriptLine(profileRoot, childId).catch(() => undefined);
    if (step?.type !== "PLANNER_RESPONSE" || step.status !== "CANCELED") return messages;
    return (await stoppedByNotice(profileRoot, childId, messages, parent.stoppedAt, scan, step))
      ? "settled"
      : messages;
  }
  return (await branchAtWork(profileRoot, [rootSessionId], childId, messages, parent, scan))
    ? messages
    : "settled";
}

async function areDetachedChildrenSettled(
  profileRoot: string,
  rootSessionId: string,
  children: ReadonlyArray<{ readonly conversationId: string }>,
  awaitsSiblingsUntil: number | undefined,
  clock: Clock.Clock,
): Promise<boolean> {
  if (children.length === 0) return false;
  if (awaitsSiblingsUntil !== undefined && clock.currentTimeMillisUnsafe() < awaitsSiblingsUntil)
    return false;
  const parent = await pollStateFor(clock).senders(
    clock,
    JSON.stringify([profileRoot, rootSessionId]),
    () => readInboxSenders(profileRoot, rootSessionId),
  );
  if (parent === undefined) return false;
  const swarmMembers = await readDiskSwarmMembersByConversationId(profileRoot, rootSessionId);
  const scan = childScan();
  for (const { conversationId } of children) {
    const result = await detachedChildAtWork(
      profileRoot,
      rootSessionId,
      conversationId,
      parent,
      swarmMembers.get(conversationId),
      scan,
      "settlement",
    ).catch(() => undefined);
    if (result !== "settled") return false;
  }
  return true;
}

/** Only proven active launch ids hold a turn open. Exhausting a scan budget cannot block a turn. */
export const readAntigravityChildrenAtWork = Effect.fn("readAntigravityChildrenAtWork")(
  function* (input: {
    readonly profileDirectory: string;
    readonly rootSessionId: string;
    readonly toolCallIds: ReadonlyArray<string>;
  }) {
    if (!NATIVE_ID.test(input.rootSessionId) || input.toolCallIds.length === 0) return [];
    const clock = yield* Clock.Clock;
    const read = async (): Promise<ReadonlyArray<string>> => {
      const profileRoot = await antigravityProfileRoot(input.profileDirectory);
      const childIds =
        profileRoot === undefined
          ? undefined
          : await listDetachedChildIds(profileRoot, input.rootSessionId);
      if (profileRoot === undefined || childIds === undefined || childIds.length === 0) return [];
      const parent = await readInboxSenders(profileRoot, input.rootSessionId);
      if (parent === undefined) return [];
      const swarmMembers = await readDiskSwarmMembersByConversationId(
        profileRoot,
        input.rootSessionId,
      );
      const atWork = new Set<string>();
      const scan = childScan();
      for (const childId of childIds) {
        const messages = await detachedChildAtWork(
          profileRoot,
          input.rootSessionId,
          childId,
          parent,
          swarmMembers.get(childId),
          scan,
          "launches",
        );
        if (messages === "settled" || messages === undefined) continue;
        const directTaskId = `swarm:${childId}`;
        if (input.toolCallIds.includes(directTaskId)) atWork.add(directTaskId);
        for (const message of messages) {
          const launch = detachedLaunchCall(message, input.rootSessionId);
          if (launch !== undefined && input.toolCallIds.includes(launch.id)) {
            atWork.add(launch.id);
          }
        }
      }
      // A batch whose known workers finished may still be starting the others.
      if (input.toolCallIds.some((id) => !atWork.has(id))) {
        const launches = await readLaunches(profileRoot, input.rootSessionId, childIds, clock);
        const now = clock.currentTimeMillisUnsafe();
        for (const id of input.toolCallIds) {
          const children = launches.get(id);
          const deadline = children === undefined ? undefined : siblingDeadline(children);
          if (deadline !== undefined && now < deadline) atWork.add(id);
        }
      }
      return [...atWork];
    };
    return yield* Effect.tryPromise({
      try: read,
      catch: (cause) => new AntigravityChildWorkReadError({ cause }),
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  },
);
