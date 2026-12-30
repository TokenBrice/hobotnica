// @effect-diagnostics nodeBuiltinImport:off -- Verify the spawn directory owner, mode, and symlinks with lstat.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import { ACP_MCP_ENV_PREFIX, THREAD_ID_ENV } from "@hobotnica/shared/mcpIdentity";
import { stableStringify } from "@hobotnica/shared/relaySigning";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Acp from "effect-acp/client";
import type * as Wire from "effect-acp/compat";
import * as Errors from "effect-acp/errors";
import { acpRequestIdentity, type AcpProtocolLogEvent } from "effect-acp/protocol";
import * as AcpV1 from "effect-acp/schema-v1";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { spawnAcpProcess, type AcpSessionRuntimeOptions } from "./AcpSessionRuntime.ts";
import { appendAcpStderrTail, sanitizeAcpStderrLogLine } from "./stderr.ts";

const decodeSideband = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isHttpServer = Schema.is(AcpV1.McpServerHttp);
const requestTimeout = "90 seconds";
const closeTimeout = "10 seconds";
const stderrDrainTimeout = "250 millis";
const earlyTtlMs = 5_000;
const earlyMaxCount = 256;
const earlyMaxBytes = 256 * 1024;
const maxSidebandLineBytes = 64 * 1024;

export interface AcpSidebandPromptUsage {
  readonly usage: Wire.Usage;
  readonly complete: boolean;
}

interface AcpPromptUsageTracker {
  readonly awaitEnd: Effect.Effect<boolean>;
  readonly finish: (joined: boolean) => AcpSidebandPromptUsage | undefined;
}

interface AcpPoolSideband {
  readonly onFrame: (frame: unknown) => Effect.Effect<void, Errors.AcpError>;
  /** A dropped frame cannot satisfy readiness or admission. */
  readonly skipMalformedFrames?: boolean;
  readonly beginPromptUsage?: (
    sessionId: string,
    promptId: string,
  ) => AcpPromptUsageTracker | undefined;
  readonly awaitSlotReady?: Effect.Effect<void, Errors.AcpError>;
  readonly awaitSessionAdmitted?: (sessionId: string) => Effect.Effect<void, Errors.AcpError>;
  readonly canResume?: (sessionId: string) => boolean;
  /** True when the slot must stop taking new leases. */
  readonly abandon?: (sessionId: string) => Effect.Effect<boolean>;
}

export interface AcpSharedPoolKey {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly neutralSpawnCwd: string;
  readonly stateHome: string;
  readonly instanceOnlyEnv: Readonly<NodeJS.ProcessEnv>;
  readonly credentialsGeneration: string | number;
  readonly permissionPolicyKey: string;
  readonly overlayHash: string;
  readonly sideband?: {
    /** Change this when the FD 3 protocol or admission rules change. */
    readonly compatibilityKey: string;
    readonly make: () => AcpPoolSideband;
  };
}

interface AcpSharedPoolOptions {
  readonly maxSessionsPerProcess?: number;
  readonly maxProcessesPerKey?: number;
  readonly idleProcessGraceMs?: number;
  /** Literal secrets the agent can print; its last stderr lines reach every session it ends. */
  readonly sensitiveValues?: ReadonlyArray<string>;
  readonly onSlotStderr?: (tail: string) => Effect.Effect<void>;
}

type Client = Acp.AcpClient["Service"];
type UpdateHandler = Parameters<Client["handleSessionUpdate"]>[0];
type PermissionHandler = Parameters<Client["handleRequestPermission"]>[0];
type LeaseCallbacks = Pick<
  AcpSessionRuntimeOptions,
  | "onIncomingRequest"
  | "onOutgoingResponse"
  | "onOutgoingResponseFailure"
  | "onUndecodableNotification"
  | "protocolLogging"
  | "transformSessionUpdate"
>;

interface LeaseInput {
  readonly initialize: Wire.InitializeRequest;
  readonly resumeSessionId?: string;
  readonly options: LeaseCallbacks;
  readonly onTermination: (error: Errors.AcpError) => Effect.Effect<void>;
}

export interface PooledAcpSessionLease {
  readonly client: Omit<Client, "agent"> & {
    readonly agent: Omit<Client["agent"], "listSessions">;
  };
  readonly beginPromptUsage?: NonNullable<AcpPoolSideband["beginPromptUsage"]>;
  readonly retire: (error: Errors.AcpError) => Effect.Effect<void>;
  readonly closeSession: (
    sessionId?: string,
  ) => Effect.Effect<Wire.CloseSessionResponse, Errors.AcpError>;
}

export interface AcpSharedProcessPool {
  readonly acquire: (
    key: AcpSharedPoolKey,
    input: LeaseInput,
  ) => Effect.Effect<PooledAcpSessionLease, Errors.AcpError, Scope.Scope>;
}

export interface AcpSharedPoolConnection {
  readonly pool: AcpSharedProcessPool;
  readonly key: AcpSharedPoolKey;
}

type EarlyFrame =
  | { readonly sessionId: string; readonly update: Wire.SessionNotification }
  | { readonly sessionId: string; readonly log: AcpProtocolLogEvent };

interface Slot {
  readonly key: string;
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<Client, Errors.AcpError>;
  readonly disposed: Deferred.Deferred<void>;
  /** Fails with the error that ended the slot, once it is known in full. */
  readonly stopped: Deferred.Deferred<never, Errors.AcpError>;
  readonly redact: (text: string) => string;
  readonly leases: Set<Lease>;
  readonly bound: Map<string, Lease>;
  readonly approvals: Map<string, Lease>;
  readonly requests: Map<string, Lease>;
  readonly early: Array<{ frame: EarlyFrame; bytes: number; expires: number }>;
  readonly sideband: AcpPoolSideband | undefined;
  state: "available" | "draining" | "dead";
  openingNew: number;
  idle: Deferred.Deferred<void> | undefined;
  initialized: Deferred.Deferred<Wire.InitializeResponse, Errors.AcpError> | undefined;
  exitCode: ChildProcessSpawner.ChildProcessHandle["exitCode"] | undefined;
  /** The process exited and its last stderr is still being read; nothing else may name the cause. */
  exiting: boolean;
}

interface Lease {
  readonly slot: Slot;
  readonly input: LeaseInput;
  readonly unavailable: Deferred.Deferred<never, Errors.AcpError>;
  readonly terminated: Deferred.Deferred<{
    readonly error: Errors.AcpError;
    readonly requestIds: ReadonlyArray<string>;
  }>;
  readonly callbacks: Queue.Queue<Effect.Effect<void, Errors.AcpError>>;
  readonly acknowledgements: Queue.Queue<Effect.Effect<void, Errors.AcpError>>;
  readonly logs: Queue.Queue<AcpProtocolLogEvent>;
  readonly updateHandlers: Array<UpdateHandler>;
  readonly closeResult: Deferred.Deferred<Wire.CloseSessionResponse, Errors.AcpError>;
  sessionId: string | undefined;
  fenceKey: string | undefined;
  permission: PermissionHandler | undefined;
  opening:
    | {
        readonly done: Deferred.Deferred<void>;
        readonly fail: (error: Errors.AcpError) => void;
        setupTimedOut: boolean;
      }
    | undefined;
  closing: boolean;
  admitted: boolean;
}

const transportError = (detail: string) =>
  new Errors.AcpTransportError({ detail, cause: undefined });
const maxCauseDepth = 4;
/** The innermost message of a spawn or exit cause, as text: the cause itself can hold the env. */
const causeSummary = (cause: unknown, redact: (text: string) => string): Error | undefined => {
  let current = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  for (let depth = 0; depth < maxCauseDepth && current instanceof Error; depth++) {
    if (current.cause === undefined) break;
    current = Cause.isCause(current.cause) ? Cause.squash(current.cause) : current.cause;
  }
  const message = current instanceof Error ? current.message : current;
  const summary = typeof message === "string" ? redact(message) : "";
  return summary.length > 0 ? new Error(summary) : undefined;
};

/** What a session may learn about a failure of the process it shares with other sessions. */
const physicalError = (
  error: Errors.AcpError,
  redact: (text: string) => string = () => "",
): Errors.AcpError => {
  switch (error._tag) {
    case "AcpProcessExitedError": {
      const stderr = error.stderr === undefined ? "" : redact(error.stderr);
      const cause = causeSummary(error.cause, redact);
      return new Errors.AcpProcessExitedError({
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.signal === undefined ? {} : { signal: error.signal }),
        ...(stderr.length === 0 ? {} : { stderr }),
        ...(cause === undefined ? {} : { cause }),
      });
    }
    case "AcpSpawnError":
      return new Errors.AcpSpawnError({ cause: causeSummary(error.cause, redact) });
    case "AcpInputStreamEndedError":
      return new Errors.AcpInputStreamEndedError({});
    default:
      return transportError("The pooled ACP transport failed.");
  }
};

const physicalRpc = <A>(slot: Slot, rpc: Effect.Effect<A, Errors.AcpError>) =>
  rpc.pipe(
    Effect.catch((error): Effect.Effect<never, Errors.AcpError> => {
      if (error._tag === "AcpRequestError") return Effect.fail(error);
      // The slot's own error carries the exited process's stderr; this one never does.
      if (error._tag === "AcpProcessExitedError") return Deferred.await(slot.stopped);
      return Effect.fail(physicalError(error));
    }),
  );

const secretEnvName = /key|token|secret|passw|credential|auth/i;
const slotRedaction = (
  env: Readonly<NodeJS.ProcessEnv>,
  homeDirectory: string,
  sensitiveValues: ReadonlyArray<string> = [],
) => {
  const secrets = [
    ...sensitiveValues,
    ...Object.entries(env).flatMap(([name, value]) =>
      value !== undefined && secretEnvName.test(name) ? [value] : [],
    ),
  ];
  return (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => sanitizeAcpStderrLogLine(line, homeDirectory, secrets))
      .filter((line) => line.length > 0)
      .join("\n");
};

const unsupported = <A>(): Effect.Effect<A, Errors.AcpError> =>
  Effect.fail(Errors.AcpRequestError.methodNotFound("pooled ACP callback or operation"));
const closed = () => transportError("The pooled ACP session is closed.");
const cancelled = { outcome: { outcome: "cancelled" } } as const;

const deadline = <A>(
  effect: Effect.Effect<A, Errors.AcpError>,
  duration: Duration.Input,
  method: string,
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(transportError(`Pooled ACP ${method} timed out.`)),
    }),
  );

const readSideband = (
  bytes: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  sideband: AcpPoolSideband,
) =>
  Effect.suspend(() => {
    const line = new Uint8Array(maxSidebandLineBytes);
    let used = 0;
    let discarding = false;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return bytes.pipe(
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          let start = 0;
          while (start < chunk.length) {
            const end = chunk.indexOf(10, start);
            const segment = chunk.subarray(start, end < 0 ? chunk.length : end);
            if (!discarding && used + segment.length > line.length) {
              if (!sideband.skipMalformedFrames)
                return yield* transportError("An ACP sideband frame exceeded its byte limit.");
              discarding = true;
            }
            if (!discarding) {
              line.set(segment, used);
              used += segment.length;
            }
            if (end < 0) break;
            if (!discarding) {
              const decoded = Effect.try({
                try: () => decoder.decode(line.subarray(0, used)),
                catch: () => transportError("Invalid UTF-8 on the ACP sideband."),
              }).pipe(
                Effect.flatMap((text) =>
                  decodeSideband(text).pipe(
                    Effect.mapError(() => transportError("Invalid JSON on the ACP sideband.")),
                  ),
                ),
              );
              const frame = yield* sideband.skipMalformedFrames
                ? Effect.option(decoded)
                : Effect.asSome(decoded);
              if (Option.isSome(frame)) yield* sideband.onFrame(frame.value);
            }
            used = 0;
            discarding = false;
            start = end + 1;
          }
        }),
      ),
      Effect.andThen(
        Effect.failSync(() =>
          transportError(
            used === 0 && !discarding
              ? "The ACP sideband ended unexpectedly."
              : "The ACP sideband ended mid-frame.",
          ),
        ),
      ),
    );
  });

export async function isInsideGitWorkspace(cwd: string): Promise<boolean> {
  const lstatIfExists = (path: string) =>
    NodeFSP.lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
  for (let dir = cwd; ; dir = NodePath.dirname(dir)) {
    const dotGit = NodePath.join(dir, ".git");
    const git = await lstatIfExists(dotGit);
    if (
      git !== undefined &&
      (!git.isDirectory() || (await lstatIfExists(NodePath.join(dotGit, "HEAD"))) !== undefined)
    ) {
      return true;
    }
    if (dir === NodePath.dirname(dir)) return false;
  }
}

const verifySpawnPaths = Effect.fn("AcpSharedProcessPool.verifySpawnPaths")(function* (
  key: AcpSharedPoolKey,
) {
  const uid = yield* HostProcess.UserId;
  return yield* Effect.tryPromise({
    try: async () => {
      const supplied = NodePath.resolve(key.neutralSpawnCwd);
      const cwd = NodePath.join(
        await NodeFSP.realpath(NodePath.dirname(supplied)),
        NodePath.basename(supplied),
      );
      const stat = await NodeFSP.lstat(cwd);
      if (
        !stat.isDirectory() ||
        (stat.mode & 0o7777) !== 0o700 ||
        (uid !== undefined && stat.uid !== uid)
      ) {
        throw new Error("Expected a private, canonical ACP spawn directory");
      }
      if (await isInsideGitWorkspace(cwd)) {
        throw new Error("ACP spawn directory is inside a Git workspace");
      }
      return { cwd, stateHome: await NodeFSP.realpath(key.stateHome) };
    },
    catch: (cause) => new Errors.AcpSpawnError({ command: key.command, cause }),
  });
});

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function sessionIdOf(value: unknown): string | undefined {
  const id = field(value, "sessionId");
  return typeof id === "string" ? id : undefined;
}

function requestIdOf(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? acpRequestIdentity(value)
    : undefined;
}

function failLease(lease: Lease, error: Errors.AcpError, requestIds: ReadonlyArray<string> = []) {
  Deferred.doneUnsafe(lease.unavailable, Effect.fail(error));
  lease.opening?.fail(error);
  if (!lease.closing) Deferred.doneUnsafe(lease.terminated, Effect.succeed({ error, requestIds }));
}

function enqueue(
  lease: Lease,
  callback: Effect.Effect<void, Errors.AcpError>,
  queue = lease.callbacks,
) {
  if (lease.closing) return;
  if (!Queue.offerUnsafe(queue, callback)) {
    failLease(lease, transportError("The pooled ACP session callback queue is full."));
  }
}

const flushCallbacks = (lease: Lease) =>
  Effect.suspend(() => {
    const flushed = Deferred.makeUnsafe<void>();
    enqueue(lease, Deferred.succeed(flushed, undefined).pipe(Effect.asVoid));
    return Deferred.await(flushed);
  });

function deliver(lease: Lease, frame: EarlyFrame) {
  if (lease.closing) return;
  if ("update" in frame) {
    enqueue(
      lease,
      Effect.suspend(() => {
        const notification =
          lease.input.options.transformSessionUpdate?.(frame.update) ?? frame.update;
        return Effect.forEach(lease.updateHandlers, (handler) => handler(notification), {
          discard: true,
        });
      }),
    );
  } else {
    const logging = lease.input.options.protocolLogging;
    if (
      logging?.logger !== undefined &&
      (frame.log.direction === "incoming" ? logging.logIncoming : logging.logOutgoing)
    ) {
      Queue.offerUnsafe(lease.logs, frame.log);
    }
  }
}

function pruneEarly(slot: Slot, now: number) {
  while (slot.early.length > 0 && slot.early[0]!.expires <= now) slot.early.shift();
}

function routeFrame(slot: Slot, frame: EarlyFrame, now: number) {
  const lease = slot.bound.get(frame.sessionId);
  if (lease !== undefined) return deliver(lease, frame);
  if (slot.openingNew === 0) return;

  pruneEarly(slot, now);
  const bytes = Buffer.byteLength(JSON.stringify(frame));
  if (bytes > earlyMaxBytes) return;
  let total = bytes + slot.early.reduce((sum, entry) => sum + entry.bytes, 0);
  while (slot.early.length >= earlyMaxCount || total > earlyMaxBytes) {
    total -= slot.early.shift()!.bytes;
  }
  slot.early.push({ frame, bytes, expires: now + earlyTtlMs });
}

function routeLog(slot: Slot, event: AcpProtocolLogEvent, now: number) {
  if (
    event.stage !== "decoded" ||
    ![...slot.leases].some(
      ({ input }) =>
        input.options.protocolLogging?.logger !== undefined &&
        (input.options.protocolLogging.logIncoming ||
          (event.direction === "outgoing" && input.options.protocolLogging.logOutgoing)),
    )
  )
    return;
  const frames: ReadonlyArray<unknown> = Array.isArray(event.payload)
    ? event.payload
    : [event.payload];
  for (const frame of frames) {
    const payload = field(frame, "payload");
    const sessionId = sessionIdOf(payload);
    const requestId = requestIdOf(field(frame, "id"));
    const responseId = requestIdOf(field(frame, "requestId"));
    const log = { ...event, payload: frame };
    if (sessionId !== undefined) {
      const lease = slot.bound.get(sessionId);
      if (event.direction === "outgoing" && requestId !== undefined && lease !== undefined) {
        if (slot.requests.size >= 4096) slot.requests.delete(slot.requests.keys().next().value!);
        slot.requests.set(requestId, lease);
      }
      // Only session updates may arrive before their new session is bound.
      if (lease !== undefined || field(frame, "tag") === "session/update") {
        routeFrame(slot, { sessionId, log }, now);
      }
    } else if (responseId !== undefined) {
      const owners = event.direction === "incoming" ? slot.requests : slot.approvals;
      const lease = owners.get(responseId);
      if (event.direction === "incoming") owners.delete(responseId);
      if (lease?.sessionId !== undefined) deliver(lease, { sessionId: lease.sessionId, log });
    }
  }
}

export const make = Effect.fn("AcpSharedProcessPool.make")(function* (
  instanceId: string,
  options: AcpSharedPoolOptions = {},
) {
  const ownerScope = yield* Scope.Scope;
  const slotContext = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  const maxSessions = options.maxSessionsPerProcess ?? 32;
  const maxProcesses = options.maxProcessesPerKey ?? 8;
  const idleGrace = options.idleProcessGraceMs ?? 60_000;
  if (
    !Number.isSafeInteger(maxSessions) ||
    maxSessions < 1 ||
    !Number.isSafeInteger(maxProcesses) ||
    maxProcesses < 1 ||
    !Number.isFinite(idleGrace) ||
    idleGrace < 0
  ) {
    return yield* transportError("Invalid ACP pool capacity or idle grace.");
  }
  const slots = new Set<Slot>();
  const fences = new Map<string, Lease>();
  const homeDirectory = yield* HostProcess.HomeDirectory;
  let shuttingDown = false;
  let warnedContainment = false;

  const stopSlot = Effect.fnUntraced(function* (
    slot: Slot,
    reason: string | Errors.AcpError,
    diagnostic?: unknown,
  ) {
    if (slot.state === "dead") return;
    slot.state = "dead";
    const error =
      typeof reason === "string" ? transportError(reason) : physicalError(reason, slot.redact);
    Deferred.doneUnsafe(slot.stopped, Effect.fail(error));
    Deferred.doneUnsafe(slot.ready, Effect.fail(error));
    if (slot.initialized !== undefined) Deferred.doneUnsafe(slot.initialized, Effect.fail(error));
    const pendingResponses = new Map<Lease, Array<string>>();
    for (const [id, lease] of slot.approvals) {
      const requestIds = pendingResponses.get(lease);
      if (requestIds === undefined) pendingResponses.set(lease, [id]);
      else requestIds.push(id);
    }
    for (const lease of slot.leases) {
      failLease(lease, error, pendingResponses.get(lease));
      Deferred.doneUnsafe(lease.closeResult, Effect.fail(error));
    }
    slot.leases.clear();
    slot.bound.clear();
    slot.early.length = 0;
    slot.requests.clear();
    slot.approvals.clear();
    yield* Effect.gen(function* () {
      if (typeof reason !== "string" || diagnostic !== undefined) {
        yield* Effect.logDebug("Pooled ACP process terminated", diagnostic ?? reason);
      }
      yield* Scope.close(slot.scope, Exit.fail(error)).pipe(Effect.ignoreCause({ log: true }));
      // EOF can precede physical exit. A resume fence outlives the transport.
      yield* slot.exitCode?.pipe(Effect.ignore) ?? Effect.void;
      for (const [id, lease] of fences) {
        if (lease.slot === slot) fences.delete(id);
      }
      slots.delete(slot);
      yield* Deferred.succeed(slot.disposed, undefined);
    }).pipe(Effect.setContext(slotContext), Effect.forkDetach);
  }, Effect.uninterruptible);

  yield* Scope.addFinalizer(
    ownerScope,
    Effect.suspend(() => {
      shuttingDown = true;
      return Effect.forEach(
        slots,
        (slot) =>
          stopSlot(slot, "The ACP process pool is shutting down.").pipe(
            Effect.andThen(Deferred.await(slot.disposed)),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }),
  );

  const parkSlot = Effect.fnUntraced(function* (slot: Slot) {
    if (slot.state === "dead") return;
    if (slot.state === "draining") {
      // A timed-out collector stays reserved while healthy sessions can still use the child.
      if ([...slot.leases].every((lease) => lease.opening?.setupTimedOut === true)) {
        yield* stopSlot(slot, "The draining ACP process was retired.");
      }
      return;
    }
    if (slot.leases.size !== 0) return;
    const idle = Deferred.makeUnsafe<void>();
    slot.idle = idle;
    yield* Effect.raceFirst(
      Effect.sleep(Duration.millis(idleGrace)).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            slot.idle === idle && slot.leases.size === 0
              ? stopSlot(slot, "The idle ACP process was retired.")
              : Effect.void,
          ),
        ),
      ),
      Deferred.await(idle),
    ).pipe(Effect.forkIn(slot.scope));
  });

  const spawnSlot = Effect.fnUntraced(function* (
    slot: Slot,
    key: AcpSharedPoolKey,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const platform = yield* HostProcess.Platform;
    if (platform === "darwin" && !warnedContainment) {
      warnedContainment = true;
      yield* Effect.logWarning(
        "Pooled ACP agents on macOS are stopped by process group only; a command that starts its own group can outlive its agent.",
      );
    }
    const { child } = yield* spawnAcpProcess(
      {
        cwd,
        spawn: { command: key.command, args: key.args, cwd, env, extendEnv: false, shell: false },
        ownDetachedProcessGroup: true,
        // Only Linux can track descendants that leave the agent's process group.
        ownDescendantProcessGroups: platform === "linux",
        processGroupPlatform: platform,
      },
      slot.scope,
      { fd3: slot.sideband !== undefined },
    );
    slot.exitCode = child.exitCode;
    let stderrTail = "";
    const stderrDrained = yield* Deferred.make<void>();
    const processFailed = (error: Errors.AcpError) =>
      Effect.suspend(() => {
        if (slot.exiting) return Effect.void;
        if (error._tag !== "AcpProcessExitedError") return stopSlot(slot, error);
        slot.exiting = true;
        if (slot.state === "available") slot.state = "draining";
        // The exit can be seen before the last stderr, which names why it happened.
        return Deferred.await(stderrDrained).pipe(
          Effect.timeoutOption(stderrDrainTimeout),
          Effect.andThen(
            Effect.suspend(() =>
              stopSlot(
                slot,
                new Errors.AcpProcessExitedError({
                  ...(error.code === undefined ? {} : { code: error.code }),
                  ...(error.signal === undefined ? {} : { signal: error.signal }),
                  ...(error.cause === undefined ? {} : { cause: error.cause }),
                  pid: child.pid,
                  stderr: stderrTail,
                }),
              ),
            ),
          ),
        );
      });
    yield* child.exitStatus.pipe(
      Effect.match({
        onFailure: (cause) => new Errors.AcpProcessExitedError({ pid: child.pid, cause }),
        onSuccess: (status) =>
          new Errors.AcpProcessExitedError({
            pid: child.pid,
            ...(status._tag === "Exited" ? { code: status.code } : { signal: status.signal }),
          }),
      }),
      Effect.flatMap(processFailed),
      Effect.forkIn(slot.scope),
    );

    const stderrUpdates = yield* Queue.sliding<string>(1);
    if (options.onSlotStderr !== undefined) {
      yield* Stream.fromQueue(stderrUpdates).pipe(
        Stream.runForEach((tail) => Effect.suspend(() => options.onSlotStderr!(tail))),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(slot.scope),
      );
    }
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderrTail = appendAcpStderrTail(stderrTail, text);
          if (options.onSlotStderr !== undefined) Queue.offerUnsafe(stderrUpdates, stderrTail);
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
      Effect.forkIn(slot.scope),
    );
    if (slot.sideband !== undefined) {
      yield* readSideband(child.getOutputFd(3), slot.sideband).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : slot.exiting
              ? Effect.void
              : stopSlot(slot, "The ACP sideband failed.", cause),
        ),
        Effect.forkIn(slot.scope),
      );
    }

    const context = yield* Layer.build(
      Acp.layerChildProcess(child, {
        logIncoming: true,
        logOutgoing: true,
        logger: (event) =>
          event.stage !== "decoded"
            ? Effect.void
            : Effect.map(Clock.currentTimeMillis, (now) => routeLog(slot, event, now)),
        onTermination: processFailed,
        onUndecodableNotification: (method, payload) =>
          Effect.suspend(() => {
            if (method !== "session/update") return Effect.void;
            const id = sessionIdOf(payload);
            if (id === undefined || id.trim().length === 0) {
              return stopSlot(slot, "An undecodable ACP session/update could not be routed.");
            }
            const lease = slot.bound.get(id);
            if (lease !== undefined) {
              enqueue(
                lease,
                Effect.suspend(
                  () =>
                    lease.input.options.onUndecodableNotification?.(method, payload) ?? Effect.void,
                ),
              );
            }
            return Effect.void;
          }),
        onIncomingRequest: (requestId, method, payload) =>
          Effect.sync(() => {
            const id = sessionIdOf(payload);
            const lease = id === undefined ? undefined : slot.bound.get(id);
            if (lease === undefined || lease.closing || method !== "session/request_permission")
              return;
            if (slot.approvals.has(requestId) || slot.approvals.size >= 4096) return;
            slot.approvals.set(requestId, lease);
          }),
        onOutgoingResponse: (id) =>
          Effect.sync(() => {
            const lease = slot.approvals.get(id);
            slot.approvals.delete(id);
            if (lease !== undefined) {
              enqueue(
                lease,
                Effect.suspend(() => lease.input.options.onOutgoingResponse?.(id) ?? Effect.void),
                lease.acknowledgements,
              );
            }
          }),
        onOutgoingResponseFailure: (id, error) =>
          Effect.sync(() => {
            const lease = slot.approvals.get(id);
            slot.approvals.delete(id);
            if (lease !== undefined) {
              enqueue(
                lease,
                Effect.suspend(
                  () =>
                    lease.input.options.onOutgoingResponseFailure?.(id, physicalError(error)) ??
                    Effect.void,
                ),
                lease.acknowledgements,
              );
            }
          }),
      }),
    ).pipe(Effect.provideService(Scope.Scope, slot.scope));
    const client = yield* Effect.service(Acp.AcpClient).pipe(Effect.provide(context));

    yield* client.handleSessionUpdate((update) =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        routeFrame(slot, { sessionId: update.sessionId, update }, now),
      ),
    );
    yield* client.handleElicitationComplete(() => Effect.void);
    yield* client.handleRequestPermission((request, context) =>
      Effect.suspend(() => {
        const lease = slot.approvals.get(context.requestId);
        if (
          lease === undefined ||
          lease !== slot.bound.get(request.sessionId) ||
          lease.closing ||
          !lease.admitted
        ) {
          return Effect.succeed(cancelled);
        }
        return Effect.raceFirst(
          flushCallbacks(lease).pipe(
            Effect.andThen(
              Effect.suspend(
                () =>
                  lease.input.options.onIncomingRequest?.(
                    context.requestId,
                    context.method,
                    request,
                  ) ?? Effect.void,
              ),
            ),
            Effect.andThen(
              Effect.suspend(
                () => lease.permission?.(request, context) ?? Effect.succeed(cancelled),
              ),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.sync(() => {
                    failLease(
                      lease,
                      new Errors.AcpTransportError({
                        detail: "A pooled ACP permission callback failed.",
                        cause,
                      }),
                    );
                    return cancelled;
                  }),
            ),
          ),
          Deferred.await(lease.unavailable).pipe(Effect.orElseSucceed(() => cancelled)),
        );
      }),
    );
    yield* Deferred.succeed(slot.ready, client);
  });

  const acquire = Effect.fn("AcpSharedProcessPool.acquire")(function* (
    key: AcpSharedPoolKey,
    input: LeaseInput,
  ) {
    const callerScope = yield* Scope.Scope;
    const { cwd, stateHome } = yield* verifySpawnPaths(key);
    const initializePayload: Wire.InitializeRequest = {
      ...input.initialize,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...(input.initialize.clientCapabilities?.session === undefined
          ? {}
          : { session: input.initialize.clientCapabilities.session }),
        ...(input.initialize.clientCapabilities?._meta === undefined
          ? {}
          : { _meta: input.initialize.clientCapabilities._meta }),
      },
    };
    const env = Object.fromEntries(
      Object.entries(key.instanceOnlyEnv).filter(
        ([name, value]) =>
          value !== undefined &&
          name.toUpperCase() !== THREAD_ID_ENV &&
          !name.toUpperCase().startsWith(ACP_MCP_ENV_PREFIX),
      ),
    );
    const hash = NodeCrypto.createHash("sha256")
      .update(
        stableStringify([
          instanceId,
          key.command,
          key.args,
          cwd,
          stateHome,
          env,
          key.credentialsGeneration,
          key.permissionPolicyKey,
          key.overlayHash,
          key.sideband?.compatibilityKey ?? null,
          initializePayload,
        ]),
      )
      .digest("hex");

    return yield* Effect.uninterruptibleMask((restoreAcquire) =>
      Effect.gen(function* () {
        const callbacks = yield* Queue.dropping<Effect.Effect<void, Errors.AcpError>>(1024);
        const acknowledgements = yield* Queue.dropping<Effect.Effect<void, Errors.AcpError>>(1024);
        const logs = yield* Queue.dropping<AcpProtocolLogEvent>(256);
        const canResume = (slot: Slot) =>
          input.resumeSessionId === undefined ||
          slot.sideband?.canResume === undefined ||
          (slot.bound.get(input.resumeSessionId)?.closing !== true &&
            slot.sideband.canResume(input.resumeSessionId));
        let slot: Slot | undefined;
        while (true) {
          if (shuttingDown) return yield* transportError("The ACP process pool is shutting down.");
          const matching = [...slots].filter((candidate) => candidate.key === hash);
          slot = matching.find(
            (candidate) =>
              candidate.state === "available" &&
              candidate.leases.size < maxSessions &&
              canResume(candidate),
          );
          if (slot !== undefined || matching.length < maxProcesses) break;
          // A stopping process still holds its place until it is gone.
          const stopping = matching.find((candidate) => candidate.state === "dead");
          if (stopping !== undefined) {
            const disposed = yield* restoreAcquire(
              Deferred.await(stopping.disposed).pipe(Effect.timeoutOption(requestTimeout)),
            );
            if (Option.isSome(disposed)) continue;
            return yield* transportError("The ACP process pool is full.");
          }
          const idle = matching.find(
            (candidate) =>
              candidate.state === "available" &&
              candidate.leases.size === 0 &&
              !canResume(candidate),
          );
          if (idle === undefined) return yield* transportError("The ACP process pool is full.");
          yield* stopSlot(idle, "Replacing an idle ACP process for fresh session admission.");
          yield* restoreAcquire(Deferred.await(idle.disposed));
        }
        const newSlot = slot === undefined;
        if (slot === undefined) {
          slot = {
            key: hash,
            scope: Scope.makeUnsafe(),
            ready: Deferred.makeUnsafe(),
            disposed: Deferred.makeUnsafe(),
            stopped: Deferred.makeUnsafe(),
            redact: slotRedaction(env, homeDirectory, options.sensitiveValues),
            leases: new Set(),
            bound: new Map(),
            approvals: new Map(),
            requests: new Map(),
            early: [],
            sideband: key.sideband?.make(),
            state: "available",
            openingNew: 0,
            idle: undefined,
            initialized: undefined,
            exitCode: undefined,
            exiting: false,
          };
          slots.add(slot);
        }
        const physical = slot;
        if (physical.idle !== undefined) {
          Deferred.doneUnsafe(physical.idle, Effect.void);
          physical.idle = undefined;
        }
        const lease: Lease = {
          slot: physical,
          input,
          unavailable: Deferred.makeUnsafe(),
          terminated: Deferred.makeUnsafe(),
          callbacks,
          acknowledgements,
          logs,
          closeResult: Deferred.makeUnsafe(),
          sessionId: undefined,
          fenceKey: undefined,
          permission: undefined,
          opening: undefined,
          closing: false,
          admitted: false,
          updateHandlers: [],
        };
        physical.leases.add(lease);

        const unbind = (confirmed: boolean) => {
          if (lease.sessionId !== undefined && physical.bound.get(lease.sessionId) === lease) {
            physical.bound.delete(lease.sessionId);
          }
          if (confirmed && lease.fenceKey !== undefined && fences.get(lease.fenceKey) === lease) {
            fences.delete(lease.fenceKey);
          }
        };
        const release = (confirmed: boolean) =>
          Effect.sync(() => {
            physical.leases.delete(lease);
            unbind(confirmed);
            for (const owners of [physical.approvals, physical.requests]) {
              for (const [id, owner] of owners) if (owner === lease) owners.delete(id);
            }
            if (!confirmed && physical.state === "available") physical.state = "draining";
          });

        const closeSession: PooledAcpSessionLease["closeSession"] = (id) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (id !== undefined && id !== lease.sessionId)
                return yield* unsupported<Wire.CloseSessionResponse>();
              yield* beginClose;
              return yield* restore(Deferred.await(lease.closeResult));
            }),
          );
        const abandon = Effect.fnUntraced(function* (id: string) {
          const drain = yield* physical.sideband?.abandon?.(id) ?? Effect.succeed(false);
          if (drain && physical.state === "available") physical.state = "draining";
        });
        const beginClose = Effect.uninterruptible(
          Effect.gen(function* () {
            if (!lease.closing && physical.state !== "dead") {
              lease.closing = true;
              const error = closed();
              Deferred.doneUnsafe(lease.unavailable, Effect.fail(error));
              lease.opening?.fail(error);
              yield* Effect.gen(function* () {
                if (lease.opening !== undefined) yield* Deferred.await(lease.opening.done);
                const sessionId = lease.sessionId;
                const result = yield* Effect.exit(
                  sessionId === undefined
                    ? Effect.succeed({})
                    : Deferred.await(physical.ready).pipe(
                        Effect.flatMap((client) =>
                          deadline(
                            physicalRpc(physical, client.agent.closeSession({ sessionId })),
                            closeTimeout,
                            "session/close",
                          ),
                        ),
                      ),
                );
                if (sessionId !== undefined) yield* abandon(sessionId);
                yield* release(Exit.isSuccess(result));
                yield* Deferred.done(lease.closeResult, result);
                yield* parkSlot(physical);
              }).pipe(
                Effect.interruptible,
                Effect.setContext(slotContext),
                Effect.forkIn(physical.scope),
              );
            }
          }),
        );

        const leaseScope = yield* Scope.fork(callerScope);
        yield* Scope.addFinalizer(
          leaseScope,
          Effect.suspend(() =>
            lease.opening === undefined ? closeSession().pipe(Effect.ignoreCause) : beginClose,
          ),
        );
        yield* Effect.gen(function* () {
          const { error, requestIds } = yield* Deferred.await(lease.terminated);
          yield* Effect.all(
            [
              closeSession().pipe(Effect.ignore),
              Effect.forEach(
                requestIds,
                (id) =>
                  Effect.suspend(
                    () => input.options.onOutgoingResponseFailure?.(id, error) ?? Effect.void,
                  ).pipe(Effect.ignoreCause({ log: true })),
                { concurrency: "unbounded", discard: true },
              ),
              Effect.suspend(() => input.onTermination(error)).pipe(
                Effect.ignoreCause({ log: true }),
              ),
            ],
            { concurrency: "unbounded", discard: true },
          );
        }).pipe(Effect.interruptible, Effect.forkIn(leaseScope));
        const callbackFailed = (cause: unknown) =>
          Effect.sync(() =>
            failLease(
              lease,
              new Errors.AcpTransportError({
                detail: "A pooled ACP session callback failed.",
                cause,
              }),
            ),
          );
        // The adapter can hold its projection permit while it awaits an approval acknowledgement.
        for (const queue of [callbacks, acknowledgements]) {
          yield* Stream.fromQueue(queue).pipe(
            Stream.runForEach((callback) => callback),
            Effect.catchCause(callbackFailed),
            Effect.interruptible,
            Effect.forkIn(leaseScope),
          );
        }
        yield* Stream.fromQueue(logs).pipe(
          Stream.runForEach((event) =>
            Effect.suspend(() => input.options.protocolLogging?.logger?.(event) ?? Effect.void),
          ),
          Effect.catchCause(callbackFailed),
          Effect.interruptible,
          Effect.forkIn(leaseScope),
        );
        if (newSlot) {
          yield* spawnSlot(physical, key, cwd, env).pipe(
            Effect.setContext(slotContext),
            Effect.catchCause((cause) =>
              stopSlot(
                physical,
                new Errors.AcpSpawnError({
                  command: key.command,
                  cause,
                }),
              ),
            ),
            Effect.interruptible,
            Effect.forkIn(physical.scope),
          );
        }

        const live = <A>(effect: Effect.Effect<A, Errors.AcpError>) =>
          Effect.suspend(() =>
            lease.closing
              ? Effect.fail(closed())
              : Effect.raceFirst(effect, Deferred.await(lease.unavailable)),
          );
        const client = yield* restoreAcquire(Deferred.await(physical.ready)).pipe(
          Effect.onError((cause) =>
            beginClose.pipe(
              Effect.andThen(
                Effect.sync(() => {
                  lease.closing = true;
                }),
              ),
              Effect.ensuring(Scope.close(leaseScope, Exit.failCause(cause))),
            ),
          ),
        );
        const initialize = Effect.suspend(() => {
          if (physical.initialized !== undefined) return Deferred.await(physical.initialized);
          const pending = Deferred.makeUnsafe<Wire.InitializeResponse, Errors.AcpError>();
          physical.initialized = pending;
          return physicalRpc(physical, client.agent.initialize(initializePayload)).pipe(
            Effect.flatMap((result) => {
              if (result.authMethods?.length !== 0) {
                return Effect.fail(
                  transportError("Pooled ACP agents must advertise an empty authMethods list."),
                );
              }
              if (result.agentCapabilities?.sessionCapabilities?.close == null) {
                return Effect.fail(transportError("Pooled ACP agents must support session/close."));
              }
              const capabilities = result.agentCapabilities;
              const session = capabilities?.sessionCapabilities;
              return (physical.sideband?.awaitSlotReady ?? Effect.void).pipe(
                Effect.catchCause((cause) => {
                  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                  const error = Cause.findErrorOption(cause);
                  return Effect.fail(
                    physicalError(
                      error._tag === "Some" ? error.value : new Errors.AcpTransportError({ cause }),
                    ),
                  );
                }),
                Effect.as({
                  ...result,
                  agentCapabilities: {
                    ...(capabilities?._meta === undefined ? {} : { _meta: capabilities._meta }),
                    ...(capabilities?.promptCapabilities === undefined
                      ? {}
                      : { promptCapabilities: capabilities.promptCapabilities }),
                    mcpCapabilities: { http: capabilities?.mcpCapabilities?.http === true },
                    sessionCapabilities: {
                      close: {},
                      ...(session?.resume == null ? {} : { resume: session.resume }),
                      ...(session?.additionalDirectories == null
                        ? {}
                        : { additionalDirectories: session.additionalDirectories }),
                    },
                  },
                } satisfies Wire.InitializeResponse),
              );
            }),
            Effect.timeoutOrElse({
              duration: requestTimeout,
              orElse: () => {
                const detail = "Pooled ACP initialize timed out.";
                return stopSlot(physical, detail).pipe(
                  Effect.andThen(Effect.fail(transportError(detail))),
                );
              },
            }),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit) && physical.state === "available")
                  physical.initialized = undefined;
                Deferred.doneUnsafe(pending, exit);
              }),
            ),
            Effect.interruptible,
            Effect.setContext(slotContext),
            Effect.forkIn(physical.scope),
            Effect.andThen(Deferred.await(pending)),
          );
        }).pipe(live);

        const fenceId = (id: string) => JSON.stringify([instanceId, stateHome, id]);
        const reserveResume = Effect.fnUntraced(function* (id: string) {
          const fenceKey = fenceId(id);
          const existing = fences.get(fenceKey);
          if (existing?.closing) {
            yield* Deferred.await(existing.closeResult).pipe(
              Effect.ignore,
              Effect.timeoutOption(requestTimeout),
            );
          }
          const owner = fences.get(fenceKey);
          if (owner !== undefined) {
            return yield* transportError(
              owner.closing
                ? "The ACP session is fenced pending process exit."
                : "The ACP session is already active.",
            );
          }
          if (physical.bound.has(id))
            return yield* transportError("The ACP session is already bound to this process.");
          if (physical.sideband?.canResume?.(id) === false)
            return yield* transportError("The ACP session requires a fresh process for admission.");
          if (lease.closing || physical.state !== "available") return yield* closed();
          lease.fenceKey = fenceKey;
          fences.set(fenceKey, lease);
          lease.sessionId = id;
          physical.bound.set(id, lease);
        });

        const bind = (id: string) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const fenceKey = fenceId(id);
            if (fences.has(fenceKey) || physical.bound.has(id)) return false;
            lease.sessionId = id;
            lease.fenceKey = fenceKey;
            fences.set(fenceKey, lease);
            physical.bound.set(id, lease);
            pruneEarly(physical, now);
            for (let index = 0; index < physical.early.length;) {
              const entry = physical.early[index]!;
              if (entry.frame.sessionId !== id) {
                index++;
                continue;
              }
              physical.early.splice(index, 1);
              deliver(lease, entry.frame);
            }
            return true;
          });

        const open = Effect.fnUntraced(function* <A>(
          servers: ReadonlyArray<Wire.McpServer>,
          rpc: () => Effect.Effect<A, Errors.AcpError>,
          idFromResponse: (response: A) => string,
          resumeId?: string,
        ) {
          if (!servers.every(isHttpServer)) return yield* unsupported<A>();
          const initialized = yield* initialize;
          if (servers.length > 0 && initialized.agentCapabilities?.mcpCapabilities?.http !== true) {
            return yield* transportError("The pooled ACP agent does not support HTTP MCP servers.");
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (
                lease.closing ||
                lease.opening !== undefined ||
                lease.sessionId !== undefined ||
                physical.state !== "available"
              )
                return yield* closed();
              const result = Deferred.makeUnsafe<A, Errors.AcpError>();
              const opening = {
                done: Deferred.makeUnsafe<void>(),
                setupTimedOut: false,
                fail: (error: Errors.AcpError) => {
                  Deferred.doneUnsafe(result, Effect.fail(error));
                },
              };
              lease.opening = opening;
              let setupStarted = false;
              yield* Effect.gen(function* () {
                if (resumeId !== undefined) {
                  // A second caller may claim the ID as soon as the prior close finishes.
                  yield* live(reserveResume(resumeId));
                } else {
                  physical.openingNew++;
                }
                setupStarted = true;
                // Cancelling the opener cannot cancel an ACP setup request on the wire.
                const response = yield* Effect.scoped(
                  Effect.gen(function* () {
                    yield* Effect.sleep(requestTimeout).pipe(
                      Effect.andThen(
                        Effect.uninterruptible(
                          Effect.gen(function* () {
                            if (physical.state === "dead") return;
                            opening.setupTimedOut = true;
                            physical.state = "draining";
                            opening.fail(transportError("Pooled ACP session setup timed out."));
                            yield* beginClose;
                            yield* parkSlot(physical);
                          }),
                        ),
                      ),
                      Effect.forkScoped,
                    );
                    return yield* physicalRpc(physical, rpc()).pipe(
                      Effect.tapError((error) =>
                        Effect.gen(function* () {
                          if (resumeId !== undefined && error._tag === "AcpRequestError") {
                            yield* abandon(resumeId);
                            unbind(true);
                            lease.sessionId = undefined;
                            lease.fenceKey = undefined;
                          }
                        }),
                      ),
                    );
                  }),
                ).pipe(
                  Effect.tap((result) =>
                    Effect.gen(function* () {
                      if (resumeId === undefined && !(yield* bind(idFromResponse(result)))) {
                        if (physical.state === "available") physical.state = "draining";
                        return yield* transportError("The ACP agent reused an active session ID.");
                      }
                    }),
                  ),
                  Effect.ensuring(
                    Effect.sync(() => {
                      opening.setupTimedOut = false;
                      if (resumeId === undefined) physical.openingNew--;
                    }),
                  ),
                );
                if (!lease.closing) {
                  yield* live(
                    deadline(
                      physical.sideband?.awaitSessionAdmitted?.(lease.sessionId!) ?? Effect.void,
                      requestTimeout,
                      "session admission",
                    ),
                  );
                  yield* live(flushCallbacks(lease));
                  lease.admitted = true;
                }
                return response;
              }).pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    lease.opening = undefined;
                    // An unconfirmed activation may have no ID to close.
                    if (
                      setupStarted &&
                      Exit.isFailure(exit) &&
                      Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag !==
                        "AcpRequestError" &&
                      resumeId === undefined &&
                      lease.sessionId === undefined &&
                      physical.sideband?.awaitSessionAdmitted !== undefined &&
                      physical.state === "available"
                    ) {
                      physical.state = "draining";
                    }
                    if (physical.openingNew === 0) physical.early.length = 0;
                    Deferred.doneUnsafe(opening.done, Effect.void);
                    Deferred.doneUnsafe(result, exit);
                    if (Exit.isFailure(exit)) yield* beginClose;
                  }),
                ),
                Effect.interruptible,
                Effect.setContext(slotContext),
                Effect.forkIn(physical.scope),
              );
              return yield* restore(Deferred.await(result)).pipe(
                Effect.onInterrupt(() => beginClose),
              );
            }),
          );
        });

        const bound =
          <A, P extends { readonly sessionId: string }>(
            run: (payload: P) => Effect.Effect<A, Errors.AcpError>,
            drainUpdates = true,
          ) =>
          (payload: P) =>
            live(
              Effect.suspend(() =>
                lease.admitted && payload.sessionId === lease.sessionId
                  ? physicalRpc(physical, run(payload)).pipe(
                      Effect.tap(() => (drainUpdates ? flushCallbacks(lease) : Effect.void)),
                      Effect.tapError((error) =>
                        drainUpdates && error._tag === "AcpRequestError"
                          ? flushCallbacks(lease)
                          : Effect.void,
                      ),
                    )
                  : unsupported<A>(),
              ),
            );

        const pooledClient: PooledAcpSessionLease["client"] = {
          raw: { notifications: Stream.empty, request: unsupported, notify: unsupported },
          agent: {
            initialize: () => initialize,
            authenticate: unsupported,
            logout: unsupported,
            createSession: (payload) =>
              open(
                payload.mcpServers,
                () => client.agent.createSession(payload),
                (result) => result.sessionId,
              ),
            resumeSession: (payload) =>
              open(
                payload.mcpServers ?? [],
                () => client.agent.resumeSession(payload),
                () => payload.sessionId,
                payload.sessionId,
              ),
            closeSession: ({ sessionId }) => closeSession(sessionId),
            cancel: bound(client.agent.cancel, false),
            prompt: bound(client.agent.prompt),
            setSessionConfigOption: bound(client.agent.setSessionConfigOption),
            setSessionMode: bound(client.agent.setSessionMode),
            setSessionModel: bound(client.agent.setSessionModel),
            loadSession: unsupported,
            forkSession: unsupported,
            deleteSession: unsupported,
            listProviders: unsupported,
            setProvider: unsupported,
            disableProvider: unsupported,
          },
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              lease.updateHandlers.push(handler);
            }),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              lease.permission = handler;
            }),
          handleElicitation: () => Effect.void,
          handleElicitationComplete: () => Effect.void,
          handleMcpConnect: () => Effect.void,
          handleMcpMessage: () => Effect.void,
          handleMcpDisconnect: () => Effect.void,
          handleMcpNotification: () => Effect.void,
          handleReadTextFile: () => Effect.void,
          handleWriteTextFile: () => Effect.void,
          handleCreateTerminal: () => Effect.void,
          handleTerminalOutput: () => Effect.void,
          handleTerminalWaitForExit: () => Effect.void,
          handleTerminalKill: () => Effect.void,
          handleTerminalRelease: () => Effect.void,
          handleUnknownExtRequest: () => Effect.void,
          handleUnknownExtNotification: () => Effect.void,
          handleExtRequest: () => Effect.void,
          handleExtNotification: () => Effect.void,
        };
        return {
          client: pooledClient,
          ...(physical.sideband?.beginPromptUsage === undefined
            ? {}
            : {
                beginPromptUsage: (sessionId, promptId) =>
                  lease.admitted && !lease.closing && sessionId === lease.sessionId
                    ? physical.sideband?.beginPromptUsage?.(sessionId, promptId)
                    : undefined,
              }),
          closeSession,
          retire: (error) => Effect.sync(() => failLease(lease, error)),
        } satisfies PooledAcpSessionLease;
      }),
    );
  });

  return { acquire } satisfies AcpSharedProcessPool;
});
