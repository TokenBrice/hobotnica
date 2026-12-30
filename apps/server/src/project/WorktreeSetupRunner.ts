// @effect-diagnostics nodeBuiltinImport:off -- runs non-PTY worktree setup scripts via child_process.spawn with process-group cleanup and /proc ownership verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { linkOriginIsFenced, ProjectId, type ProjectScript, ThreadId } from "@hobotnica/contracts";
import { redactProviderFailureText } from "@hobotnica/provider-core/server/failure";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { splitsSurrogatePair } from "@hobotnica/shared/assistantCitations";
import {
  projectScriptRuntimeEnv,
  resolveProjectScripts,
  settleProjectScript,
  setupProjectScript,
} from "@hobotnica/shared/projectScripts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "./ProjectService.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";
import type { WorktreeSetupCompletion } from "./WorktreeSetupTracker.ts";

export type { WorktreeSetupCompletion };

export interface WorktreeSetupRunnerResultNoScript {
  readonly status: "no-script";
}

export interface WorktreeSetupRunnerResultStarted {
  readonly status: "started";
  readonly scriptId: string;
  readonly scriptName: string;
  readonly scriptCommand: string;
  readonly terminalId: string;
  readonly cwd: string;
  readonly async: boolean;
  readonly completion?: Effect.Effect<WorktreeSetupCompletion>;
}

export interface WorktreeSetupRunnerResultSkippedForLink {
  readonly status: "skipped-for-link";
}

export type WorktreeSetupRunnerResult =
  | WorktreeSetupRunnerResultNoScript
  | WorktreeSetupRunnerResultSkippedForLink
  | WorktreeSetupRunnerResultStarted;

export interface WorktreeSetupRunnerInput {
  readonly threadId: string;
  readonly projectId?: string;
  readonly projectCwd?: string;
  readonly worktreePath: string;
  readonly trigger?: "setup" | "settle";
  readonly project?: {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly scripts: ReadonlyArray<ProjectScript>;
  };
  readonly observeCompletion?: {
    /** Handoff and restore have no launch preparation to publish their setup progress. */
    readonly standalone?: boolean;
    readonly onOutputLine?: (line: string) => Effect.Effect<void>;
  };
}

export class WorktreeSetupOperationError extends Schema.TaggedError<WorktreeSetupOperationError>()(
  "WorktreeSetupOperationError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
    operation: Schema.Literals(["readThread", "resolveProject", "readSettings", "spawn"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Worktree setup operation '${this.operation}' failed for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export class WorktreeSetupProjectNotFoundError extends Schema.TaggedError<WorktreeSetupProjectNotFoundError>()(
  "WorktreeSetupProjectNotFoundError",
  {
    threadId: Schema.String,
    projectId: Schema.optional(Schema.String),
    projectCwd: Schema.optional(Schema.String),
    worktreePath: Schema.String,
  },
) {
  override get message(): string {
    return `Project was not found for worktree setup execution for thread '${this.threadId}' in '${this.worktreePath}'.`;
  }
}

export const WorktreeSetupRunnerError = Schema.Union([
  WorktreeSetupOperationError,
  WorktreeSetupProjectNotFoundError,
]);
export type WorktreeSetupRunnerError = typeof WorktreeSetupRunnerError.Type;

export class WorktreeSetupRunner extends Context.Service<
  WorktreeSetupRunner,
  {
    readonly runForThread: (
      input: WorktreeSetupRunnerInput,
    ) => Effect.Effect<WorktreeSetupRunnerResult, WorktreeSetupRunnerError>;
    readonly cancel: (threadId: string) => Effect.Effect<void>;
    readonly isActive: (threadId: string, trigger?: "setup" | "settle") => Effect.Effect<boolean>;
    readonly stopOnSettle: (threadId: string) => Effect.Effect<void>;
  }
>()("hobotnica/project/WorktreeSetupRunner") {}

const OUTPUT_LINE_MAX_LENGTH = 4_096;
const CHUNK_QUEUE_CAPACITY = 256;
const STDIO_DRAIN_AFTER_EXIT_MS = 100;
const SIGKILL_GRACE_MS = 500;
const SIGKILL_SETTLE_MS = 500;
const KILL_POLL_INTERVAL_MS = 25;
type OutputStream = "stdout" | "stderr";

const SENSITIVE_ENV_KEY_PATTERN =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY|CLIENT_SECRET|CREDENTIALS?|COOKIE|SESSION_KEY|SIGNING_KEY)(?:$|_)/iu;
const SCRUBBED_ENV_KEYS = new Set(["ELECTRON_RUN_AS_NODE", "AUTHORIZATION", "PROXY_AUTHORIZATION"]);

function sanitizeWorktreeScriptEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (/^(?:T3CODE|HOBOTNICA)_/iu.test(key)) continue;
    if (SCRUBBED_ENV_KEYS.has(key.toUpperCase())) continue;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function stripAnsiControl(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function clampLine(line: string): string {
  if (line.length <= OUTPUT_LINE_MAX_LENGTH) return line;
  const start = line.length - OUTPUT_LINE_MAX_LENGTH;
  return line.slice(splitsSurrogatePair(line, start) ? start + 1 : start);
}

interface ProcStatInfo {
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly startTime: bigint;
}

/** @internal exported for deterministic unit tests */
export function parseProcStat(raw: string): ProcStatInfo | null {
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = raw
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 20) return null;
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const startTimeRaw = fields[19];
  if (
    state === undefined ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(pgrp) ||
    startTimeRaw === undefined ||
    !/^\d+$/.test(startTimeRaw)
  ) {
    return null;
  }
  return { state, ppid, pgrp, startTime: BigInt(startTimeRaw) };
}

function readProcStatSync(pid: number): ProcStatInfo | null {
  try {
    return parseProcStat(NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

function readProcUidSync(pid: number): number | null {
  try {
    return NodeFS.statSync(`/proc/${pid}`).uid;
  } catch {
    return null;
  }
}

function listOwnedProcessGroupMembersSync(
  pgid: number,
  expectedUid: number | undefined,
): Map<number, ProcStatInfo> {
  const members = new Map<number, ProcStatInfo>();
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync("/proc");
  } catch {
    return members;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (expectedUid !== undefined && readProcUidSync(pid) !== expectedUid) continue;
    const stat = readProcStatSync(pid);
    if (stat === null || stat.pgrp !== pgid || stat.state === "Z") continue;
    members.set(pid, stat);
  }
  return members;
}

interface ProcessGroupOwnershipTracker {
  readonly captureAtLeaderExit: () => void;
  readonly isOwnTreeAlive: () => boolean;
  readonly canSignalProcessGroup: () => boolean;
}

function createProcessGroupOwnershipTracker(
  child: NodeChildProcess.ChildProcess,
  platform: NodeJS.Platform,
): ProcessGroupOwnershipTracker {
  const pgid = child.pid;
  const ownerUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const leaderStartTime =
    platform === "linux" && pgid !== undefined ? (readProcStatSync(pgid)?.startTime ?? null) : null;
  let knownMembers: Map<number, bigint> | null = null;
  let groupDead = false;

  const isLeaderUnreaped = () => child.exitCode === null && child.signalCode === null;

  const verifyLinuxPostExitMembers = (): boolean => {
    if (groupDead || pgid === undefined) return false;
    // Our leader was reaped by libuv on exit; if /proc/<pgid> exists again, the OS recycled the PID.
    if (readProcStatSync(pgid) !== null) {
      groupDead = true;
      return false;
    }
    const live = listOwnedProcessGroupMembersSync(pgid, ownerUid);
    if (live.size === 0) {
      groupDead = true;
      return false;
    }
    if (knownMembers === null) {
      // First post-exit snapshot: accept only members started at or after our leader (if known).
      const captured = new Map<number, bigint>();
      for (const [pid, info] of live) {
        if (leaderStartTime !== null && info.startTime < leaderStartTime) continue;
        captured.set(pid, info.startTime);
      }
      if (captured.size === 0) {
        groupDead = true;
        return false;
      }
      knownMembers = captured;
      return true;
    }
    const matched = new Map<number, bigint>();
    for (const [pid, info] of live) {
      if (knownMembers.get(pid) === info.startTime) {
        matched.set(pid, info.startTime);
      }
    }
    // Include descendants spawned by an already-verified group member.
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [pid, info] of live) {
        if (matched.has(pid)) continue;
        if (matched.has(info.ppid) || knownMembers.has(info.ppid)) {
          if (leaderStartTime === null || info.startTime >= leaderStartTime) {
            matched.set(pid, info.startTime);
            expanded = true;
          }
        }
      }
    }
    if (matched.size === 0) {
      groupDead = true;
      return false;
    }
    knownMembers = matched;
    return true;
  };

  const captureAtLeaderExit = () => {
    if (platform === "linux") {
      verifyLinuxPostExitMembers();
    } else if (!isProcessGroupAlive(pgid, platform)) {
      groupDead = true;
    }
  };

  const isOwnTreeAlive = (): boolean => {
    if (isLeaderUnreaped()) return true;
    if (groupDead || platform === "win32" || pgid === undefined) return false;
    if (platform === "linux") return verifyLinuxPostExitMembers();
    const alive = isProcessGroupAlive(pgid, platform);
    if (!alive) groupDead = true;
    return alive;
  };

  const canSignalProcessGroup = (): boolean => {
    if (platform === "win32" || pgid === undefined) return false;
    if (isLeaderUnreaped()) return true;
    return isOwnTreeAlive();
  };

  return { captureAtLeaderExit, isOwnTreeAlive, canSignalProcessGroup };
}

function isProcessGroupAlive(pid: number | undefined, platform: NodeJS.Platform): boolean {
  if (pid === undefined || platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sendSignalToChildTree(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform,
  ownership: ProcessGroupOwnershipTracker,
): void {
  if (platform !== "win32" && child.pid !== undefined) {
    if (!ownership.canSignalProcessGroup()) {
      return;
    }
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill only when the leader itself has not been reaped.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited children.
    }
  }
}

function terminateChildTreeAsync(
  child: NodeChildProcess.ChildProcess,
  platform: NodeJS.Platform,
  ownership: ProcessGroupOwnershipTracker,
): Promise<void> {
  if (!ownership.isOwnTreeAlive()) return Promise.resolve();
  sendSignalToChildTree(child, "SIGTERM", platform, ownership);
  const waitUntilDead = async (maxMs: number) => {
    const deadlineNs = process.hrtime.bigint() + BigInt(maxMs) * 1_000_000n;
    while (ownership.isOwnTreeAlive() && process.hrtime.bigint() < deadlineNs) {
      await new Promise<void>((resolve) => {
        // @effect-diagnostics-next-line globalTimers:off -- OS process reaping waits on real kernel signal delivery, not TestClock.
        const timer = setTimeout(resolve, KILL_POLL_INTERVAL_MS);
        timer.unref?.();
      });
    }
  };
  return (async () => {
    await waitUntilDead(SIGKILL_GRACE_MS);
    if (ownership.isOwnTreeAlive()) {
      sendSignalToChildTree(child, "SIGKILL", platform, ownership);
      await waitUntilDead(SIGKILL_SETTLE_MS);
    }
  })();
}

function resolveShellInvocation(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): readonly [string, ReadonlyArray<string>] {
  if (platform === "win32") {
    return [env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command]];
  }
  return ["/bin/sh", ["-c", command]];
}

interface ActiveScriptHandle {
  readonly trigger: "setup" | "settle";
  readonly stopOnSettle: boolean;
  readonly isAlive: () => boolean;
  readonly stop: () => Effect.Effect<void>;
}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const activeByThread = new Map<string, Set<ActiveScriptHandle>>();
  const stoppingHandles = new Set<ActiveScriptHandle>();

  const pruneDeadHandles = (threadId: string): Set<ActiveScriptHandle> | undefined => {
    const handles = activeByThread.get(threadId);
    if (handles === undefined) return undefined;
    for (const handle of handles) {
      if (!handle.isAlive()) handles.delete(handle);
    }
    if (handles.size === 0) {
      activeByThread.delete(threadId);
      return undefined;
    }
    return handles;
  };

  const registerActive = (threadId: string, handle: ActiveScriptHandle) => {
    let handles = activeByThread.get(threadId);
    if (!handles) activeByThread.set(threadId, (handles = new Set()));
    handles.add(handle);
    return () => {
      handles.delete(handle);
      if (handles.size === 0 && activeByThread.get(threadId) === handles) {
        activeByThread.delete(threadId);
      }
    };
  };

  const stopHandles = (toStop: ReadonlyArray<ActiveScriptHandle>) => {
    for (const handle of toStop) stoppingHandles.add(handle);
    return Effect.forEach(
      toStop,
      (handle) =>
        handle.stop().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              stoppingHandles.delete(handle);
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  };

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const allHandles = new Set<ActiveScriptHandle>(stoppingHandles);
      for (const handles of activeByThread.values()) {
        for (const handle of handles) allHandles.add(handle);
      }
      activeByThread.clear();
      return Effect.forEach([...allHandles], (handle) => handle.stop(), {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  );

  const cancel: WorktreeSetupRunner["Service"]["cancel"] = Effect.fn("WorktreeSetupRunner.cancel")(
    function* (threadId) {
      const handles = pruneDeadHandles(threadId);
      if (!handles) return;
      const snapshot = [...handles];
      for (const handle of snapshot) handles.delete(handle);
      if (handles.size === 0 && activeByThread.get(threadId) === handles) {
        activeByThread.delete(threadId);
      }
      yield* stopHandles(snapshot);
    },
  );

  const stopOnSettle: WorktreeSetupRunner["Service"]["stopOnSettle"] = Effect.fn(
    "WorktreeSetupRunner.stopOnSettle",
  )(function* (threadId) {
    const handles = pruneDeadHandles(threadId);
    if (!handles) return;
    const toStop = [...handles].filter((handle) => handle.stopOnSettle);
    if (toStop.length === 0) return;
    for (const handle of toStop) handles.delete(handle);
    if (handles.size === 0 && activeByThread.get(threadId) === handles) {
      activeByThread.delete(threadId);
    }
    yield* stopHandles(toStop);
  });

  const runForThread: WorktreeSetupRunner["Service"]["runForThread"] = Effect.fn(
    "WorktreeSetupRunner.runForThread",
  )(function* (input) {
    const errorContext = {
      threadId: input.threadId,
      worktreePath: input.worktreePath,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
    };
    const threadId = ThreadId.make(input.threadId);
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorktreeSetupOperationError({ ...errorContext, operation: "readThread", cause }),
        ),
      );
    if (thread?.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
      return { status: "skipped-for-link" } as const;
    }

    const project =
      input.project ??
      (input.projectId
        ? yield* projects.getById(ProjectId.make(input.projectId)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new WorktreeSetupOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : undefined) ??
      (input.projectCwd
        ? yield* projects.getByWorkspaceRoot(input.projectCwd).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(
              (cause) =>
                new WorktreeSetupOperationError({
                  ...errorContext,
                  operation: "resolveProject",
                  cause,
                }),
            ),
          )
        : undefined);
    if (!project) {
      return yield* new WorktreeSetupProjectNotFoundError(errorContext);
    }

    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new WorktreeSetupOperationError({ ...errorContext, operation: "readSettings", cause }),
      ),
    );
    const trigger = input.trigger ?? "setup";
    const consentedScripts = resolveProjectScripts(settings, project);
    const script =
      trigger === "settle"
        ? settleProjectScript(consentedScripts)
        : setupProjectScript(consentedScripts);
    if (!script) {
      return { status: "no-script" } as const;
    }

    const runId =
      trigger === "settle"
        ? `settle-${script.id}-${(yield* random.uuidV4()).slice(0, 8)}`
        : `setup-${script.id}`;
    const env: NodeJS.ProcessEnv = {
      ...sanitizeWorktreeScriptEnv(hostEnvironment),
      ...projectScriptRuntimeEnv({
        project: { cwd: project.workspaceRoot },
        worktreePath: input.worktreePath,
      }),
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    };

    const [shell, shellArgs] = resolveShellInvocation(script.command, platform, env);
    const startedAtMs = yield* Clock.currentTimeMillis;
    const done = yield* Deferred.make<WorktreeSetupCompletion>();
    const chunkQueue = yield* Queue.dropping<{ stream: OutputStream; text: string }, Cause.Done>(
      CHUNK_QUEUE_CAPACITY,
    );
    const child = yield* Effect.try({
      try: () =>
        NodeChildProcess.spawn(shell, shellArgs, {
          cwd: input.worktreePath,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: platform !== "win32",
        }),
      catch: (cause) =>
        new WorktreeSetupOperationError({ ...errorContext, operation: "spawn", cause }),
    });

    const standalone = trigger === "setup" && input.observeCompletion?.standalone === true;
    const onOutputLine = input.observeCompletion?.onOutputLine;
    const shouldStopOnSettle = trigger === "setup" && script.stopOnSettle === true;
    const ownership = createProcessGroupOwnershipTracker(child, platform);
    const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
    const stderrDecoder = new TextDecoder("utf-8", { fatal: false });
    let settled = false;
    let childExited = false;
    let exitCodeCaptured: number | null = null;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let exitResult: WorktreeSetupCompletion | undefined;
    let stopPromise: Promise<void> | undefined;

    const offerText = (stream: OutputStream, text: string) => {
      if (text.length > 0 && (standalone || onOutputLine !== undefined)) {
        Queue.offerUnsafe(chunkQueue, { stream, text });
      }
    };

    const onStdoutChunk = (chunk: Buffer | string) => {
      offerText(
        "stdout",
        typeof chunk === "string" ? chunk : stdoutDecoder.decode(chunk, { stream: true }),
      );
    };

    const onStderrChunk = (chunk: Buffer | string) => {
      offerText(
        "stderr",
        typeof chunk === "string" ? chunk : stderrDecoder.decode(chunk, { stream: true }),
      );
    };

    const detachPipes = () => {
      child.stdout?.removeListener("data", onStdoutChunk);
      child.stderr?.removeListener("data", onStderrChunk);
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const finalizeExit = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      detachPipes();
      offerText("stdout", stdoutDecoder.decode());
      offerText("stderr", stderrDecoder.decode());
      if (shouldStopOnSettle) {
        ownership.captureAtLeaderExit();
      }
      if (!shouldStopOnSettle || !ownership.isOwnTreeAlive()) {
        unregister();
      }
      exitResult = {
        exitCode,
        durationMs: Math.max(0, clock.currentTimeMillisUnsafe() - startedAtMs),
      };
      Queue.endUnsafe(chunkQueue);
    };

    const stopProcess = (): Effect.Effect<void> =>
      Effect.promise(() => {
        if (stopPromise === undefined) {
          stopPromise = terminateChildTreeAsync(child, platform, ownership).finally(() => {
            unregister();
            finalizeExit(null);
          });
        }
        return stopPromise;
      });

    const unregister = registerActive(input.threadId, {
      trigger,
      stopOnSettle: shouldStopOnSettle,
      isAlive: () => (shouldStopOnSettle ? ownership.isOwnTreeAlive() : !settled),
      stop: stopProcess,
    });

    const maybeFinishIfPipesDone = () => {
      if (childExited && stdoutEnded && stderrEnded) {
        finalizeExit(exitCodeCaptured);
      }
    };

    const onChildExit = (code: number | null) => {
      if (childExited) return;
      childExited = true;
      exitCodeCaptured = code;
      if (stdoutEnded && stderrEnded) {
        finalizeExit(code);
        return;
      }
      // Drain buffered output briefly without hanging if a background grandchild holds stdio open.
      // @effect-diagnostics-next-line globalTimers:off -- OS stdio pipe drain after child exit must use real wall-clock time.
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        finalizeExit(exitCodeCaptured);
      }, STDIO_DRAIN_AFTER_EXIT_MS);
      drainTimer.unref?.();
    };

    child.stdout?.on("data", onStdoutChunk);
    child.stderr?.on("data", onStderrChunk);
    child.stdout?.once("end", () => {
      stdoutEnded = true;
      maybeFinishIfPipesDone();
    });
    child.stdout?.once("close", () => {
      stdoutEnded = true;
      maybeFinishIfPipesDone();
    });
    child.stderr?.once("end", () => {
      stderrEnded = true;
      maybeFinishIfPipesDone();
    });
    child.stderr?.once("close", () => {
      stderrEnded = true;
      maybeFinishIfPipesDone();
    });
    child.once("error", () => finalizeExit(null));
    child.once("exit", (code) => onChildExit(code));
    child.once("close", (code) => {
      if (!childExited) {
        childExited = true;
        exitCodeCaptured = code;
      }
      finalizeExit(exitCodeCaptured);
    });

    if (standalone) {
      yield* tracker.begin({
        threadId,
        worktreePath: input.worktreePath,
        branch: thread?.worktreePath === input.worktreePath ? thread.branch : null,
        baseRef: null,
        stages: ["setup-script"],
        fiber: null,
        setupScript: {
          name: script.name,
          command: script.command,
          terminalId: runId,
          async: script.async !== false,
        },
      });
      yield* tracker.stageStatus(threadId, "setup-script", "running");
    }
    yield* Effect.gen(function* () {
      const partial = {
        stdout: { text: "", clipped: false },
        stderr: { text: "", clipped: false },
      };
      const emitLine = Effect.fn("WorktreeSetupRunner.emitLine")((
        rawLine: string,
        clipped: boolean,
      ) => {
        let text = stripAnsiControl(rawLine);
        if (clipped) {
          // A clipped prefix may land inside a quoted value or token containing spaces.
          for (const quote of ['"', "'"]) {
            const count = text.split(quote).length - 1;
            if (count % 2 === 1) {
              text = text.slice(text.indexOf(quote) + 1);
            }
          }
          text = text.replace(/^\S*/u, "");
        }
        const cleaned = clampLine(redactProviderFailureText(text));
        if (cleaned.length === 0) return Effect.void;
        const notify = onOutputLine?.(cleaned) ?? Effect.void;
        return standalone
          ? tracker.appendTail(threadId, "setup-script", cleaned).pipe(Effect.andThen(notify))
          : notify;
      });
      while (true) {
        const next = yield* Effect.result(Queue.take(chunkQueue));
        if (Result.isFailure(next)) break;
        const { stream, text } = next.success;
        const buffer = partial[stream];
        const lines = (buffer.text + text).split(/\r\n|\r|\n/);
        buffer.text = lines.pop() ?? "";
        for (const line of lines) {
          yield* emitLine(line, buffer.clipped);
          buffer.clipped = false;
        }
        if (buffer.text.length > OUTPUT_LINE_MAX_LENGTH) {
          buffer.clipped = true;
          buffer.text = clampLine(buffer.text);
        }
      }
      for (const { text, clipped } of Object.values(partial)) {
        if (text.length > 0) yield* emitLine(text, clipped);
      }
      const completion = exitResult ?? {
        exitCode: exitCodeCaptured,
        durationMs: Math.max(0, clock.currentTimeMillisUnsafe() - startedAtMs),
      };
      if (standalone) {
        yield* tracker.scriptCompleted(threadId, completion);
        yield* tracker.finish(threadId, "done");
      }
      yield* Deferred.succeed(done, completion);
    }).pipe(Effect.forkIn(serviceScope));

    const completion = input.observeCompletion
      ? Deferred.await(done).pipe(Effect.onInterrupt(() => stopProcess()))
      : undefined;

    return {
      status: "started",
      scriptId: script.id,
      scriptName: script.name,
      scriptCommand: script.command,
      terminalId: runId,
      cwd: input.worktreePath,
      async: script.async !== false,
      ...(completion ? { completion } : {}),
    } as const;
  });

  return WorktreeSetupRunner.of({
    runForThread,
    cancel,
    stopOnSettle,
    isActive: Effect.fn("WorktreeSetupRunner.isActive")((id, trigger) =>
      Effect.sync(() => {
        const handles = pruneDeadHandles(id);
        if (handles === undefined) return false;
        return trigger === undefined || [...handles].some((handle) => handle.trigger === trigger);
      }),
    ),
  });
});

export const layer = Layer.effect(WorktreeSetupRunner, make).pipe(
  Layer.provide(WorktreeSetupTracker.layer),
);
