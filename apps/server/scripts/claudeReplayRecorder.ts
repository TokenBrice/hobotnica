import * as NodeOS from "node:os";

import {
  forkSession,
  query,
  type CanUseTool,
  type PermissionResult,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { SpawnExecutableResolution } from "@hobotnica/shared/shell";
import {
  ProviderReplayEntry,
  type ModelSelection,
  type ProviderApprovalDecision,
} from "@hobotnica/contracts";
import { randomUuidV4 } from "@hobotnica/provider-core/server/randomUuid";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  isWindowsClaudeLauncherShimPath,
  resolveClaudeSdkExecutablePath,
} from "../src/provider/Drivers/ClaudeExecutable.ts";
import { CLAUDE_PROVIDER } from "../src/orchestration-v2/Adapters/claudeIdentity.ts";
import { type ClaudeAgentSdkQueryOptions } from "../src/orchestration-v2/Adapters/claudeQueryRunner.ts";
import { type ClaudeAgentSdkQueryTools } from "../src/orchestration-v2/Adapters/claudeRuntimePolicy.ts";
import { isClaudePromptUuid } from "../src/orchestration-v2/Adapters/ClaudeAdapterV2.launch.ts";
import { makeClaudeQueryOptions } from "../src/orchestration-v2/Adapters/claudeQueryOptions.ts";
import { makeClaudeUserMessage } from "../src/orchestration-v2/Adapters/claudeUserMessage.ts";
import {
  CLAUDE_AGENT_SDK_REPLAY_PROTOCOL,
  claudeBackgroundWakeResultLabel,
  type ClaudeAgentSdkReplayTranscript,
  type ClaudePermissionRequestFrame,
  makeClaudePermissionResponseFrame,
  makeClaudePromptOfferFrame,
  makeClaudeQueryOpenFrame,
  sanitizedReplayCwd,
} from "../src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import type { ClaudeRecordingQueryMode } from "./claudeReplayRecordingConfig.ts";

function serializeReplayError(error: unknown, scenario?: string): unknown {
  return error instanceof Error
    ? {
        name: error.name,
        message:
          scenario === undefined
            ? error.message
            : sanitizeReplayText({ text: error.message, scenario }),
      }
    : error;
}

function permissionResultForRecording(input: {
  readonly decision: ProviderApprovalDecision;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions?: Parameters<CanUseTool>[2]["suggestions"];
}): PermissionResult {
  if (input.decision === "accept" || input.decision === "acceptForSession") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification:
        input.decision === "acceptForSession" ? "user_permanent" : "user_temporary",
      ...(input.decision === "acceptForSession" && input.suggestions !== undefined
        ? { updatedPermissions: input.suggestions }
        : {}),
    };
  }
  return {
    behavior: "deny",
    message:
      input.decision === "cancel"
        ? "User cancelled tool execution."
        : "User declined tool execution.",
    toolUseID: input.toolUseID,
    decisionClassification: "user_reject",
    ...(input.decision === "cancel" ? { interrupt: true } : {}),
  };
}

function permissionRequestFrame(input: {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly callbackOptions: Parameters<CanUseTool>[2];
}): ClaudePermissionRequestFrame {
  const { callbackOptions } = input;
  return {
    type: "permission.request",
    toolName: input.toolName,
    input: input.toolInput,
    options: {
      ...(callbackOptions.suggestions === undefined
        ? {}
        : { suggestions: callbackOptions.suggestions }),
      ...(callbackOptions.blockedPath === undefined
        ? {}
        : { blockedPath: callbackOptions.blockedPath }),
      ...(callbackOptions.decisionReason === undefined
        ? {}
        : { decisionReason: callbackOptions.decisionReason }),
      ...(callbackOptions.title === undefined ? {} : { title: callbackOptions.title }),
      ...(callbackOptions.displayName === undefined
        ? {}
        : { displayName: callbackOptions.displayName }),
      ...(callbackOptions.description === undefined
        ? {}
        : { description: callbackOptions.description }),
      toolUseID: callbackOptions.toolUseID,
      ...(callbackOptions.agentID === undefined ? {} : { agentID: callbackOptions.agentID }),
    },
  };
}

function parentDirectory(input: string): string {
  const trimmed = input.replace(/\/+$/u, "");
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return trimmed.slice(0, lastSlash);
}

const SERVER_ROOT = parentDirectory(import.meta.dirname);
const REPO_ROOT = parentDirectory(parentDirectory(SERVER_ROOT));
const SANITIZED_REPLAY_HOME = "/home/replay-user";
const SANITIZED_REPLAY_HOME_SLUG = "-home-replay-user";

export function sanitizeReplayText(input: {
  readonly text: string;
  readonly scenario: string;
  readonly homeDir?: string | undefined;
}): string {
  const sanitizedCwd = sanitizedReplayCwd(input.scenario);
  let sanitized = [REPO_ROOT, SERVER_ROOT]
    .toSorted((left, right) => right.length - left.length)
    .reduce((text, localPath) => text.replaceAll(localPath, () => sanitizedCwd), input.text);

  const homeDir = (input.homeDir ?? NodeOS.homedir()).replace(/\/+$/u, "");
  if (homeDir.length > 1) {
    sanitized = sanitized.replaceAll(homeDir, () => SANITIZED_REPLAY_HOME);
    const homeSlug = homeDir.replace(/[^A-Za-z0-9]/gu, "-");
    if (homeSlug.length > 1) {
      sanitized = sanitized.replaceAll(homeSlug, () => SANITIZED_REPLAY_HOME_SLUG);
    }
  }
  return sanitized;
}

export function sanitizeSdkMessageForReplay(input: {
  readonly message: SDKMessage;
  readonly scenario: string;
  readonly homeDir?: string | undefined;
}): SDKMessage {
  const { message } = input;
  if (message.type === "system" && message.subtype === "init") {
    return {
      type: "system",
      subtype: "init",
      ...(message.agents === undefined ? {} : { agents: [] }),
      apiKeySource: message.apiKeySource,
      ...(message.betas === undefined ? {} : { betas: message.betas }),
      claude_code_version: message.claude_code_version,
      cwd: sanitizedReplayCwd(input.scenario),
      tools: [],
      mcp_servers: [],
      model: message.model,
      permissionMode: message.permissionMode,
      slash_commands: [],
      output_style: message.output_style,
      skills: [],
      plugins: [],
      ...(message.fast_mode_state === undefined
        ? {}
        : { fast_mode_state: message.fast_mode_state }),
      uuid: message.uuid,
      session_id: message.session_id,
    };
  }
  // Recorded commands and skills are account configuration.
  if (message.type === "system" && message.subtype === "commands_changed") {
    return { ...message, commands: [] };
  }
  if (
    message.type === "system" &&
    message.subtype === "task_notification" &&
    typeof message.output_file === "string"
  ) {
    return {
      ...message,
      output_file: sanitizeReplayText({
        text: message.output_file,
        scenario: input.scenario,
        homeDir: input.homeDir,
      }),
    };
  }
  if (message.type === "rate_limit_event") {
    return {
      ...message,
      rate_limit_info: {
        status: message.rate_limit_info.status,
      },
    };
  }
  if (message.type === "result" && message.subtype !== "success" && message.errors.length > 0) {
    return {
      ...message,
      errors: message.errors.map((error) =>
        sanitizeReplayText({ text: error, scenario: input.scenario, homeDir: input.homeDir }),
      ),
    };
  }
  return message;
}

export class RecordingMessageReader implements AsyncIterator<SDKMessage> {
  private pending: Promise<IteratorResult<SDKMessage>> | undefined;
  private readonly iterator: AsyncIterator<SDKMessage>;
  private readonly timers: {
    readonly setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
    readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  };

  constructor(
    iterator: AsyncIterator<SDKMessage>,
    timers: {
      readonly setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
      readonly clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
    } = { setTimeout, clearTimeout },
  ) {
    this.iterator = iterator;
    this.timers = timers;
  }

  next(): Promise<IteratorResult<SDKMessage>> {
    const pending = this.pending ?? this.iterator.next();
    this.pending = undefined;
    return pending;
  }

  async peekWithin(ms: number): Promise<SDKMessage | undefined> {
    const pending = this.pending ?? this.iterator.next();
    this.pending = pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending.then(
          (result) => (result.done === true ? undefined : result.value),
          () => undefined,
        ),
        new Promise<undefined>((resolve) => {
          timer = this.timers.setTimeout(() => {
            timer = undefined;
            resolve(undefined);
          }, ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        this.timers.clearTimeout(timer);
      }
    }
  }
}

class RecordingPromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly pending: Array<IteratorResult<SDKUserMessage>> = [];
  private readonly waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = [];
  private closed = false;

  offer(message: SDKUserMessage): void {
    if (this.closed) {
      throw new Error("Cannot offer a prompt to a closed Claude recording queue.");
    }
    this.push({ done: false, value: message });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.push({ done: true, value: undefined });
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const next = await this.take();
      if (next.done === true) {
        return;
      }
      yield next.value;
    }
  }

  private push(result: IteratorResult<SDKUserMessage>): void {
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.pending.push(result);
      return;
    }
    waiter(result);
  }

  private take(): Promise<IteratorResult<SDKUserMessage>> {
    const next = this.pending.shift();
    if (next !== undefined) {
      return Promise.resolve(next);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

interface ClaudeRecordingInput {
  readonly scenario: string;
  readonly prompts: ReadonlyArray<string>;
  readonly modelSelection: ModelSelection;
  readonly cwd: string;
  readonly sessionId?: string;
  readonly queryMode?: ClaudeRecordingQueryMode;
  readonly enableTools?: boolean;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly permissionMode?: ClaudeAgentSdkQueryOptions["permissionMode"];
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly enablePermissionCallback?: boolean;
  readonly permissionDecision?: ProviderApprovalDecision;
  readonly backgroundWakeCounts?: ReadonlyArray<number>;
  readonly offerNextPromptImmediately?: boolean;
  readonly interruptAfter?: "prompt_offer" | "tool_use";
  readonly interruptAfterToolUses?: number;
}

interface ClaudeRecordingRun extends ClaudeRecordingInput {
  readonly sessionId: string;
  readonly entries: Array<ProviderReplayEntry>;
  readonly metadata: Record<string, unknown>;
}

type RecordingSink = Pick<ClaudeRecordingRun, "entries" | "scenario">;

/** Records messages until `isLast` accepts one; false when the query ends first. */
async function recordMessagesUntil(
  sink: RecordingSink,
  iterator: AsyncIterator<SDKMessage>,
  isLast: (message: SDKMessage) => boolean,
): Promise<boolean> {
  while (true) {
    const next = await iterator.next();
    if (next.done === true) {
      return false;
    }
    const replayMessage = sanitizeSdkMessageForReplay({
      message: next.value,
      scenario: sink.scenario,
    });
    sink.entries.push({
      type: "emit_inbound",
      label: replayMessage.type,
      frame: replayMessage,
    });
    if (isLast(replayMessage)) {
      return true;
    }
  }
}

const isTurnResult = (message: SDKMessage): boolean => message.type === "result";

async function recordMessagesUntilToolUse(
  sink: RecordingSink,
  iterator: AsyncIterator<SDKMessage>,
  toolUseCount: number,
): Promise<void> {
  let toolUses = 0;
  const started = await recordMessagesUntil(sink, iterator, (message) => {
    if (isTurnResult(message)) {
      throw new Error(`Claude query completed before ${sink.scenario} started a tool use.`);
    }
    if (sdkMessageHasRootToolUse(message)) {
      toolUses += 1;
    }
    return toolUses >= toolUseCount;
  });
  if (!started) {
    throw new Error(`Claude query ended before ${sink.scenario} started a tool use.`);
  }
}

const CLAUDE_RECORDING_WAKE_QUIET_MS = 5_000;

function isSystemInitFrame(message: SDKMessage | undefined): boolean {
  return message?.type === "system" && message.subtype === "init";
}

function isTaskNotificationOriginResultFrame(frame: unknown): boolean {
  if (typeof frame !== "object" || frame === null || Reflect.get(frame, "type") !== "result") {
    return false;
  }
  const origin: unknown = Reflect.get(frame, "origin");
  return (
    typeof origin === "object" &&
    origin !== null &&
    Reflect.get(origin, "kind") === "task-notification"
  );
}

function sdkMessageHasRootToolUse(message: SDKMessage): boolean {
  return (
    message.type === "assistant" &&
    message.parent_tool_use_id === null &&
    message.message.content.some((part) => part.type === "tool_use")
  );
}

// The SDK may lack a platform executable. Prefer installed Claude only when directly spawnable,
// including Windows shims resolved to package entries.
const resolveClaudeRecordingExecutablePath = Effect.fn("resolveClaudeRecordingExecutablePath")(
  function* (environment: NodeJS.ProcessEnv) {
    const resolveExecutable = yield* SpawnExecutableResolution;
    const platform = yield* HostProcess.Platform;
    const resolved = yield* Effect.promise(async () =>
      resolveExecutable("claude", platform, environment),
    );
    if (resolved === undefined) {
      return undefined;
    }
    const executablePath = yield* resolveClaudeSdkExecutablePath(resolved, environment);
    if (platform === "win32" && isWindowsClaudeLauncherShimPath(executablePath)) {
      return undefined;
    }
    return executablePath;
  },
);

async function openRecordingQuery(input: Parameters<typeof query>[0]) {
  const executablePath = await Effect.runPromise(resolveClaudeRecordingExecutablePath(process.env));
  return query({
    ...input,
    options: {
      ...input.options,
      ...(executablePath === undefined ? {} : { pathToClaudeCodeExecutable: executablePath }),
    },
  });
}
function recordingPermissionCallback(run: ClaudeRecordingRun): CanUseTool | undefined {
  if (run.enablePermissionCallback !== true) {
    return undefined;
  }
  return async (toolName, toolInput, callbackOptions) => {
    run.entries.push({
      type: "emit_inbound",
      label: `permission.request:${toolName}`,
      frame: permissionRequestFrame({ toolName, toolInput, callbackOptions }),
    });
    const result = permissionResultForRecording({
      decision: run.permissionDecision ?? "accept",
      toolInput,
      toolUseID: callbackOptions.toolUseID,
      ...(callbackOptions.suggestions === undefined
        ? {}
        : { suggestions: callbackOptions.suggestions }),
    });
    run.entries.push({
      type: "expect_outbound",
      label: `permission.response:${toolName}`,
      frame: makeClaudePermissionResponseFrame(result),
    });
    return result;
  };
}

interface RecordingSessionTarget {
  readonly openLabel: string;
  readonly resume: boolean;
  /** Defaults to the run's own session. */
  readonly nativeThreadId?: string;
  readonly canUseTool?: CanUseTool | undefined;
}

async function openRecordingSession(run: ClaudeRecordingRun, target: RecordingSessionTarget) {
  const promptQueue = new RecordingPromptQueue();
  const options = makeClaudeQueryOptions({
    modelSelection: run.modelSelection,
    nativeThreadId: target.nativeThreadId ?? run.sessionId,
    resume: target.resume,
    cwd: run.cwd,
    ...(run.enableTools === true
      ? {
          tools: run.tools ?? { type: "preset", preset: "claude_code" },
          permissionMode: run.permissionMode ?? "default",
          ...(run.allowedTools === undefined ? {} : { allowedTools: run.allowedTools }),
          ...(run.disallowedTools === undefined ? {} : { disallowedTools: run.disallowedTools }),
          ...(run.allowDangerouslySkipPermissions === true
            ? { allowDangerouslySkipPermissions: true }
            : {}),
          ...(target.canUseTool === undefined ? {} : { canUseTool: target.canUseTool }),
        }
      : {}),
  });
  run.entries.push({
    type: "expect_outbound",
    label: target.openLabel,
    frame: makeClaudeQueryOpenFrame({ options }),
  });
  const runtime = await openRecordingQuery({ prompt: promptQueue, options });
  return {
    iterator: runtime[Symbol.asyncIterator](),
    interrupt: () => runtime.interrupt(),
    offerPrompt: (promptNumber: number, message: SDKUserMessage) => {
      run.entries.push({
        type: "expect_outbound",
        label: `prompt.offer:${promptNumber}`,
        frame: makeClaudePromptOfferFrame(message),
      });
      promptQueue.offer(message);
    },
    closePrompts: () => promptQueue.close(),
    close: () => {
      promptQueue.close();
      runtime.close();
    },
  };
}

type RecordingSession = Awaited<ReturnType<typeof openRecordingSession>>;

function recordFailedExit(run: ClaudeRecordingRun, error: unknown): void {
  run.entries.push({
    type: "runtime_exit",
    status: "error",
    error: serializeReplayError(error, run.scenario),
  });
}

async function withRecordingSession<A>(
  run: ClaudeRecordingRun,
  target: RecordingSessionTarget,
  record: (session: RecordingSession) => Promise<A>,
): Promise<A> {
  const session = await openRecordingSession(run, target);
  try {
    const result = await record(session);
    session.close();
    run.entries.push({ type: "runtime_exit", status: "success" });
    return result;
  } catch (error) {
    session.close();
    recordFailedExit(run, error);
    throw error;
  }
}

async function recordClaudeStreamingQuery(run: ClaudeRecordingRun): Promise<void> {
  await withRecordingSession(
    run,
    { openLabel: "query.open", resume: false, canUseTool: recordingPermissionCallback(run) },
    async (session) => {
      const iterator = new RecordingMessageReader(session.iterator);
      let wakeNumber = 0;
      const recordTurn = async (promptNumber: number): Promise<"prompt" | "wake"> => {
        if (!(await recordMessagesUntil(run, iterator, isTurnResult))) {
          throw new Error(
            `Claude streaming query ended before prompt ${promptNumber} and its background wakes completed.`,
          );
        }
        const resultEntry = run.entries.at(-1);
        const resultFrame = resultEntry?.type === "emit_inbound" ? resultEntry.frame : undefined;
        if (!isTaskNotificationOriginResultFrame(resultFrame)) {
          return "prompt";
        }
        wakeNumber += 1;
        run.entries[run.entries.length - 1] = {
          type: "emit_inbound",
          label: claudeBackgroundWakeResultLabel(wakeNumber),
          frame: resultFrame,
        };
        return "wake";
      };
      for (const [index, prompt] of run.prompts.entries()) {
        const message = makeClaudeUserMessage({
          text: prompt,
          uuid: await Effect.runPromise(
            SecureRandom.SecureRandom.pipe(
              Effect.flatMap((random) => random.uuidV4()),
              Effect.filterOrFail(isClaudePromptUuid),
              Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        });
        session.offerPrompt(index + 1, message);
        // Wake turns can precede the prompt turn; identify results by origin.
        let promptSettled = false;
        let wakes = 0;
        const expectedWakes = run.backgroundWakeCounts?.[index] ?? 0;
        while (!promptSettled || wakes < expectedWakes) {
          if ((await recordTurn(index + 1)) === "prompt") {
            promptSettled = true;
          } else {
            wakes += 1;
          }
        }
        if (run.backgroundWakeCounts !== undefined && run.offerNextPromptImmediately !== true) {
          // system:init opens each turn; leave ongoing subagent frames for the next recording.
          while (isSystemInitFrame(await iterator.peekWithin(CLAUDE_RECORDING_WAKE_QUIET_MS))) {
            await recordTurn(index + 1);
          }
        }
      }
    },
  );
}

async function recordClaudeActiveSteeringQuery(run: ClaudeRecordingRun): Promise<void> {
  if (run.prompts.length < 2) {
    throw new Error("Claude active steering replay recording requires at least two prompts.");
  }

  await withRecordingSession(
    run,
    { openLabel: "query.open", resume: false, canUseTool: recordingPermissionCallback(run) },
    async (session) => {
      for (const [index, text] of run.prompts.entries()) {
        session.offerPrompt(
          index + 1,
          makeClaudeUserMessage({ text, ...(index === 0 ? {} : { priority: "now" }) }),
        );
      }
      let results = 0;
      const completed = await recordMessagesUntil(run, session.iterator, (message) => {
        if (isTurnResult(message)) {
          results += 1;
        }
        return results >= run.prompts.length;
      });
      if (!completed) {
        throw new Error("Claude active steering query ended before the turn completed.");
      }
    },
  );
}

/** Runs one prompt in its own process, resuming the session after the first. */
async function recordClaudeSinglePromptProcess(
  run: ClaudeRecordingRun,
  promptNumber: number,
): Promise<void> {
  await withRecordingSession(
    run,
    { openLabel: `query.open:${promptNumber}`, resume: promptNumber > 1 },
    async (session) => {
      session.offerPrompt(
        promptNumber,
        makeClaudeUserMessage({ text: run.prompts[promptNumber - 1]! }),
      );
      session.closePrompts();
      await recordMessagesUntil(run, session.iterator, () => false);
    },
  );
}

async function recordClaudeRestartingQueries(run: ClaudeRecordingRun): Promise<void> {
  for (const index of run.prompts.keys()) {
    await recordClaudeSinglePromptProcess(run, index + 1);
  }
}

async function recordClaudeForkSessionQuery(
  run: ClaudeRecordingRun,
  forkFrom: "latest_turn" | "first_turn",
): Promise<void> {
  if (run.prompts.length < 2) {
    throw new Error(
      `Claude fork-session replay scenario ${run.scenario} requires at least two prompts.`,
    );
  }

  const sourceCursors = await withRecordingSession(
    run,
    { openLabel: "query.open:source", resume: false },
    async (session) => {
      const cursors: Array<SDKAssistantMessage["uuid"]> = [];
      for (const [index, text] of run.prompts.slice(0, -1).entries()) {
        session.offerPrompt(index + 1, makeClaudeUserMessage({ text }));
        let cursor: SDKAssistantMessage["uuid"] | undefined;
        const completed = await recordMessagesUntil(run, session.iterator, (message) => {
          if (message.type === "assistant") {
            cursor = message.uuid;
          }
          return isTurnResult(message);
        });
        if (!completed) {
          throw new Error(`Claude source query ended before prompt ${index + 1} completed.`);
        }
        if (cursor === undefined) {
          throw new Error(
            `Claude replay scenario ${run.scenario} prompt ${index + 1} completed without an SDKAssistantMessage.uuid cursor.`,
          );
        }
        cursors.push(cursor);
      }
      return cursors;
    },
  );

  const upToMessageId = sourceCursors.at(forkFrom === "first_turn" ? 0 : -1)!;
  run.metadata.sourceAssistantMessageUuids = sourceCursors;
  run.metadata.forkUpToMessageId = upToMessageId;
  run.entries.push({
    type: "expect_outbound",
    label: "session.fork",
    frame: {
      type: "session.fork",
      sessionId: run.sessionId,
      options: { upToMessageId },
    },
  });
  const forked = await forkSession(run.sessionId, { upToMessageId });
  run.entries.push({
    type: "emit_inbound",
    label: "session.forked",
    frame: { type: "session.forked", sessionId: forked.sessionId },
  });

  await withRecordingSession(
    run,
    { openLabel: "query.open:fork", resume: true, nativeThreadId: forked.sessionId },
    async (session) => {
      const promptNumber = run.prompts.length;
      session.offerPrompt(
        promptNumber,
        makeClaudeUserMessage({ text: run.prompts[promptNumber - 1]! }),
      );
      if (!(await recordMessagesUntil(run, session.iterator, isTurnResult))) {
        throw new Error(`Claude fork query ended before prompt ${promptNumber} completed.`);
      }
    },
  );
  run.metadata.forkedNativeSessionId = forked.sessionId;
  run.metadata.forkedNativeSessionIds = [forked.sessionId];
}

async function recordInterruptedClaudeQuery(
  run: ClaudeRecordingRun,
  openLabel: string,
  interruptAfterToolUses: number,
): Promise<void> {
  const session = await openRecordingSession(run, { openLabel, resume: false });
  session.offerPrompt(1, makeClaudeUserMessage({ text: run.prompts[0]! }));

  try {
    if (run.interruptAfter === "tool_use") {
      await recordMessagesUntilToolUse(run, session.iterator, interruptAfterToolUses);
      await Effect.runPromise(Effect.sleep(Duration.millis(250)));
    }
    run.entries.push({
      type: "expect_outbound",
      label: "query.interrupt:1",
      frame: { type: "query.interrupt" },
    });

    let cancelledError: unknown;
    try {
      await session.interrupt();
    } catch (error) {
      cancelledError = error;
    }
    session.close();
    try {
      await recordMessagesUntil(run, session.iterator, () => false);
    } catch (error) {
      cancelledError = error;
    }
    run.entries.push({
      type: "runtime_exit",
      status: cancelledError === undefined ? "success" : "cancelled",
      ...(cancelledError === undefined
        ? {}
        : { error: serializeReplayError(cancelledError, run.scenario) }),
    });
  } catch (error) {
    session.close();
    recordFailedExit(run, error);
    throw error;
  }
}

async function recordClaudeInterruptQuery(run: ClaudeRecordingRun): Promise<void> {
  if (run.prompts.length !== 1) {
    throw new Error(
      `Claude interrupt replay scenario ${run.scenario} requires exactly one prompt.`,
    );
  }
  await recordInterruptedClaudeQuery(run, "query.open", run.interruptAfterToolUses ?? 1);
}

async function recordClaudeInterruptRestartQuery(run: ClaudeRecordingRun): Promise<void> {
  if (run.prompts.length !== 2) {
    throw new Error(
      `Claude interrupt-restart replay scenario ${run.scenario} requires exactly two prompts.`,
    );
  }
  await recordInterruptedClaudeQuery(run, "query.open:1", 1);
  await recordClaudeSinglePromptProcess(run, 2);
}

function recordClaudeQueryMode(
  run: ClaudeRecordingRun,
  queryMode: ClaudeRecordingQueryMode,
): Promise<void> {
  switch (queryMode) {
    case "streaming":
      return recordClaudeStreamingQuery(run);
    case "active_steering":
      return recordClaudeActiveSteeringQuery(run);
    case "restart":
      return recordClaudeRestartingQueries(run);
    case "fork_session":
      return recordClaudeForkSessionQuery(run, "latest_turn");
    case "fork_session_prior_turn":
      return recordClaudeForkSessionQuery(run, "first_turn");
    case "interrupt":
      return recordClaudeInterruptQuery(run);
    case "interrupt_restart":
      return recordClaudeInterruptRestartQuery(run);
  }
}

export async function recordClaudeAgentSdkReplayTranscript(
  input: ClaudeRecordingInput,
): Promise<ClaudeAgentSdkReplayTranscript> {
  if (input.prompts.length === 0) {
    throw new Error(
      `Claude Agent SDK replay scenario ${input.scenario} needs at least one prompt.`,
    );
  }

  const entries: Array<ProviderReplayEntry> = [];
  const sessionId = input.sessionId ?? (await Effect.runPromise(randomUuidV4));
  const queryMode = input.queryMode ?? "streaming";
  const recordingMetadata: Record<string, unknown> = {};
  await recordClaudeQueryMode(
    { ...input, sessionId, entries, metadata: recordingMetadata },
    queryMode,
  );

  return {
    provider: CLAUDE_PROVIDER,
    protocol: CLAUDE_AGENT_SDK_REPLAY_PROTOCOL,
    version: "0.2.111",
    scenario: input.scenario,
    metadata: {
      prompts: [...input.prompts],
      model: input.modelSelection.model,
      nativeSessionId: sessionId,
      queryMode,
      tools: input.enableTools === true ? (input.tools ?? "claude_code") : "none",
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
      ...(input.disallowedTools === undefined ? {} : { disallowedTools: input.disallowedTools }),
      ...(input.enablePermissionCallback === undefined
        ? {}
        : { enablePermissionCallback: input.enablePermissionCallback }),
      ...(input.permissionDecision === undefined
        ? {}
        : { permissionDecision: input.permissionDecision }),
      ...(input.backgroundWakeCounts === undefined
        ? {}
        : { backgroundWakeCounts: [...input.backgroundWakeCounts] }),
      ...(input.offerNextPromptImmediately === true ? { offerNextPromptImmediately: true } : {}),
      ...(input.interruptAfter === undefined ? {} : { interruptAfter: input.interruptAfter }),
      ...(input.interruptAfterToolUses === undefined
        ? {}
        : { interruptAfterToolUses: input.interruptAfterToolUses }),
      generatedBy: "recordClaudeAgentSdkReplayTranscript",
      ...recordingMetadata,
    },
    entries,
  };
}
