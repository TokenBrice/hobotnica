import type { AcpSidebandPromptUsage } from "@hobotnica/provider-acp/server/AcpSharedProcessPool";
import { ACP_USAGE_PROMPT_META_KEY } from "@hobotnica/provider-acp/server/AcpSessionRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const usagePatchSource = String.raw`
function installUsage(ctx) {
  const incarnation = randomUUID();
  const sessions = new Map();
  const requests = new Map();
  const writeUsage = (prompt, frame) => {
    try {
      emit({ incarnation, sessionId: prompt.sessionId, promptId: prompt.promptId, ...frame });
    } catch {
      // Accounting must never throw into ACP or DSH's event bus.
    }
  };
  const markAmbiguous = (prompt) => {
    if (prompt.ambiguous) return;
    prompt.ambiguous = true;
    writeUsage(prompt, { kind: "prompt_ambiguous" });
  };
  const start = (prompt, turn) => {
    prompt.turn = { turn, expectedSteps: 0, measuredSteps: 0, missingUsageSteps: 0 };
    prompt.started++;
    writeUsage(prompt, { kind: "turn_start", turn });
  };

  // ACP creates a new user message, while a resumed inbox replays without an insert event.
  ctx.on("agent/inbox/inserted", (event) => {
    const { agent, message } = event ?? {};
    const prompt = sessions.get(agent?.session?.id);
    if (!prompt || message?.source?.kind !== "user" || typeof message.id !== "string") return;
    if (prompt.messageId === undefined) prompt.messageId = message.id;
    else if (prompt.messageId !== message.id) markAmbiguous(prompt);
  });
  ctx.on("agent/inbox/claimed", (event) => {
    const { agent, message, turn } = event ?? {};
    const prompt = sessions.get(agent?.session?.id);
    if (prompt?.messageId === undefined || prompt.messageId !== message?.id || prompt.turn) return;
    if (prompt.ambiguous || prompt.activityClosed || prompt.openTurn !== turn) {
      markAmbiguous(prompt);
      return;
    }
    start(prompt, turn);
  });
  ctx.on("agent/status", (event) => {
    const prompt = sessions.get(event?.agent?.session?.id);
    if (prompt?.turn && event.status === "idle") prompt.activityClosed = true;
  });
  ctx.on("session/event", (session, event) => {
    const prompt = sessions.get(session?.id);
    if (!prompt || prompt.ambiguous || !event) return;
    const data = event.data;
    const turn = data?.turn;
    if (event.type === "turn/start") {
      prompt.openTurn = turn;
      // A new activity after root idle may have started after native ACP settlement.
      if (prompt.activityClosed) markAmbiguous(prompt);
      else if (prompt.turn) start(prompt, turn);
      return;
    }
    if (event.type === "turn/end" && prompt.openTurn === turn) prompt.openTurn = undefined;
    const counters = prompt.turn;
    if (!counters || counters.turn !== turn) return;
    if (event.type === "turn/end") {
      const { expectedSteps, measuredSteps, missingUsageSteps } = counters;
      const reason = data.reason?.kind;
      writeUsage(prompt, {
        kind: "turn_end", turn, expectedSteps, measuredSteps, missingUsageSteps,
        reason: typeof reason === "string" ? { kind: reason } : undefined,
      });
    } else if (event.type === "assistant/message" || event.type === "assistant/attempt") {
      counters.expectedSteps++;
      if (event.type === "assistant/attempt" || data.usage == null) {
        counters.missingUsageSteps++;
        return;
      }
      counters.measuredSteps++;
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = data.usage;
      writeUsage(prompt, {
        kind: "step", turn, step: data.step, interrupted: Boolean(data.interrupted),
        usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens },
      });
    }
  });

  const observeRequest = (message) => {
    const cancelling =
      message?.method === "session/cancel" ? sessions.get(message.params?.sessionId) :
      message?.method === "$/cancel_request" ? requests.get(message.params?.requestId) :
      undefined;
    if (cancelling) cancelling.activityClosed = true;
    if (message?.method !== "session/prompt") return;
    const sessionId = message.params?.sessionId;
    const promptId = message.params?._meta?.[${JSON.stringify(ACP_USAGE_PROMPT_META_KEY)}];
    if (typeof sessionId !== "string" || typeof promptId !== "string" || sessions.has(sessionId) ||
        (typeof message.id !== "number" && typeof message.id !== "string")) return;
    const prompt = { sessionId, promptId, started: 0, ambiguous: false };
    sessions.set(sessionId, prompt);
    requests.set(message.id, prompt);
  };
  const observeResponse = (message) => {
    if (!message || message.method !== undefined) return;
    const prompt = requests.get(message.id);
    if (!prompt) return;
    requests.delete(message.id);
    sessions.delete(prompt.sessionId);
    writeUsage(prompt, { kind: "prompt_end", turns: prompt.started, ambiguous: prompt.ambiguous });
  };
  const observe = (message, callback) => {
    if (Array.isArray(message)) message.forEach(callback);
    else callback(message);
  };
  const wrapped = new WeakMap();
  const wrap = (transport) => {
    const existing = wrapped.get(transport);
    if (existing) return existing;
    if (transport.readable.locked || transport.writable.locked) return undefined;
    const writer = transport.writable.getWriter();
    try {
      const writable = new WritableStream({
        write(message) {
          observe(message, observeResponse);
          return writer.write(message);
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      });
      const readable = transport.readable.pipeThrough(new TransformStream({
        transform(message, controller) {
          observe(message, observeRequest);
          controller.enqueue(message);
        },
      }));
      const result = { readable, writable };
      wrapped.set(transport, result);
      wrapped.set(result, result);
      return result;
    } catch (error) {
      writer.releaseLock();
      throw error;
    }
  };
  let stdio;
  const stream = (transport) => {
    try {
      if (transport != null) return wrap(transport);
      if (stdio) return stdio;
      const cli = createRequire(realpathSync(process.argv[1]));
      const app = createRequire(cli.resolve("@deepseek-ai/dsh-acp-app"));
      const acp = createRequire(app.resolve("@deepseek-ai/dsh-acp"));
      const { ndJsonStream } = acp("@agentclientprotocol/sdk");
      stdio = wrap(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
      return stdio;
    } catch {
      // Unsupported CLI layouts retain the upstream transport and leave usage unavailable.
      return undefined;
    }
  };
  // Wrap after interpolation so the loader preserves the stream objects and configured model.
  ctx.on("internal/config", (fiber, next) => {
    const config = next();
    const entry = fiber.entry?.options;
    if (entry?.id !== "acp" || entry.name !== "@deepseek-ai/dsh-acp") return config;
    const transport = stream(config?.stream);
    return transport === undefined ? config : { ...config, stream: transport };
  }, { global: true, prepend: true });
  return incarnation;
}
`;

const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/));
export const isUsageId = Schema.is(Id);
const Counter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const frameIdentity = { incarnation: Id, sessionId: Id, promptId: Id };
const turnIdentity = { ...frameIdentity, turn: Counter };
const StepUsage = Schema.Struct({
  inputTokens: Counter,
  outputTokens: Counter,
  cacheReadTokens: Schema.optionalKey(Counter),
  cacheWriteTokens: Schema.optionalKey(Counter),
  reasoningTokens: Schema.optionalKey(Counter),
});
const TurnEnd = Schema.Struct({
  ...turnIdentity,
  kind: Schema.Literal("turn_end"),
  reason: Schema.optionalKey(Schema.Struct({ kind: Id })),
  expectedSteps: Counter,
  measuredSteps: Counter,
  missingUsageSteps: Counter,
});
const PromptEnd = Schema.Struct({
  ...frameIdentity,
  kind: Schema.Literal("prompt_end"),
  turns: Counter,
  ambiguous: Schema.Boolean,
});
const decodeUsageFrame = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ ...frameIdentity, kind: Schema.Literal("prompt_ambiguous") }),
    Schema.Struct({ ...turnIdentity, kind: Schema.Literal("turn_start") }),
    Schema.Struct({
      ...turnIdentity,
      kind: Schema.Literal("step"),
      step: Counter,
      interrupted: Schema.Boolean,
      usage: StepUsage,
    }),
    TurnEnd,
    PromptEnd,
  ]),
  { onExcessProperty: "error" },
);

interface TurnState {
  end?: typeof TurnEnd.Type;
  readonly steps: Map<number, typeof StepUsage.Type>;
}

interface ActivePrompt {
  readonly id: string;
  readonly ended: Deferred.Deferred<void>;
  readonly turns: Map<number, TurnState>;
  ambiguous: boolean;
  end?: typeof PromptEnd.Type;
  lastTurn: number;
  totalTokens: number;
}

interface SessionUsage {
  lastClosedTurn: number;
  active?: ActivePrompt;
}

function reconcile(prompt: ActivePrompt, joined: boolean): AcpSidebandPromptUsage | undefined {
  if (prompt.ambiguous || prompt.end?.ambiguous) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens: number | undefined;
  let cachedWriteTokens: number | undefined;
  let thoughtTokens: number | undefined;
  let measured = false;
  let complete = joined && prompt.end?.turns === prompt.turns.size;
  for (const { steps, end } of prompt.turns.values()) {
    complete &&=
      end !== undefined &&
      end.missingUsageSteps === 0 &&
      end.expectedSteps > 0 &&
      steps.size === end.measuredSteps &&
      steps.size === end.expectedSteps;
    for (const step of steps.values()) {
      measured = true;
      inputTokens += step.inputTokens + (step.cacheReadTokens ?? 0) + (step.cacheWriteTokens ?? 0);
      outputTokens += step.outputTokens;
      if (step.cacheReadTokens !== undefined)
        cachedReadTokens = (cachedReadTokens ?? 0) + step.cacheReadTokens;
      if (step.cacheWriteTokens !== undefined)
        cachedWriteTokens = (cachedWriteTokens ?? 0) + step.cacheWriteTokens;
      if (step.reasoningTokens !== undefined)
        thoughtTokens = (thoughtTokens ?? 0) + step.reasoningTokens;
    }
  }
  if (!measured) return undefined;
  return {
    complete,
    usage: {
      totalTokens: prompt.totalTokens,
      inputTokens,
      outputTokens,
      ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
      ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
      ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
    },
  };
}

export function makeDeepSeekUsage() {
  let incarnation: string | undefined;
  const sessions = new Map<string, SessionUsage>();
  return {
    setIncarnation: (id: string) => {
      incarnation = id;
    },
    abandon: (sessionId: string) => sessions.delete(sessionId),
    onFrame: (input: unknown) => {
      const frame = Option.getOrUndefined(decodeUsageFrame(input));
      if (frame === undefined || frame.incarnation !== incarnation) return;
      const session = sessions.get(frame.sessionId);
      const prompt = session?.active;
      if (prompt === undefined || prompt.id !== frame.promptId || prompt.end !== undefined) return;
      if (frame.kind === "prompt_end") {
        prompt.end = frame;
        Deferred.doneUnsafe(prompt.ended, Effect.void);
        return;
      }
      if (frame.kind === "prompt_ambiguous") {
        prompt.ambiguous = true;
        Deferred.doneUnsafe(prompt.ended, Effect.void);
        return;
      }
      if (prompt.ambiguous) return;
      if (frame.kind === "turn_start") {
        if (frame.turn <= prompt.lastTurn) return;
        prompt.lastTurn = frame.turn;
        prompt.turns.set(frame.turn, { steps: new Map() });
        return;
      }
      const turn = prompt.turns.get(frame.turn);
      if (turn === undefined || turn.end !== undefined) return;
      if (frame.kind === "turn_end") {
        turn.end = frame;
        return;
      }
      if (turn.steps.has(frame.step)) return;
      const usage = frame.usage;
      const total =
        prompt.totalTokens +
        usage.inputTokens +
        usage.outputTokens +
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0);
      if (!Number.isSafeInteger(total) || (usage.reasoningTokens ?? 0) > usage.outputTokens) return;
      turn.steps.set(frame.step, usage);
      prompt.totalTokens = total;
    },
    beginPrompt: (sessionId: string, promptId: string) => {
      if (incarnation === undefined || !isUsageId(sessionId) || !isUsageId(promptId))
        return undefined;
      const session = sessions.get(sessionId) ?? { lastClosedTurn: 0 };
      if (session.active !== undefined) return undefined;
      const prompt: ActivePrompt = {
        id: promptId,
        ended: Deferred.makeUnsafe(),
        turns: new Map(),
        ambiguous: false,
        lastTurn: session.lastClosedTurn,
        totalTokens: 0,
      };
      session.active = prompt;
      sessions.set(sessionId, session);
      return {
        awaitEnd: Deferred.await(prompt.ended).pipe(
          Effect.timeoutOption("250 millis"),
          Effect.map(Option.isSome),
        ),
        finish: (joined: boolean) => {
          if (session.active !== prompt) return undefined;
          delete session.active;
          session.lastClosedTurn = prompt.lastTurn;
          return reconcile(prompt, joined);
        },
      };
    },
  };
}
