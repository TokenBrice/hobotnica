import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

import {
  RecordingMessageReader,
  sanitizeReplayText,
  sanitizeSdkMessageForReplay,
} from "./claudeReplayRecorder.ts";
import {
  createReplaySleep,
  materializeReplayFrame,
  parseReplayTurns,
  SCENARIOS,
  streamChunks,
} from "./dev-replay-agent.ts";

interface AgentMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: {
    readonly update?: {
      readonly sessionUpdate?: string;
      readonly toolCallId?: string;
      readonly status?: string;
    };
  };
  readonly result?: { readonly sessionId?: string; readonly stopReason?: string };
  readonly error?: { readonly code?: number };
}

/**
 * Runs the agent over stdio and returns every message it sent until each request is answered.
 * Permission requests get `permissionResult`.
 */
async function talkToAgent(
  requests: ReadonlyArray<(sessionId: string) => object>,
  permissionResult: object = { outcome: { outcome: "selected", optionId: "allow-once" } },
) {
  const agent = NodeChildProcess.spawn(
    process.execPath,
    [NodeURL.fileURLToPath(new URL("./dev-replay-agent.ts", import.meta.url))],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, HOBOTNICA_REPLAY_DELAY_MS: "0" },
    },
  );
  const lines = NodeReadline.createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  const received: Array<AgentMessage> = [];
  let sessionId = "";
  try {
    for (const [index, request] of requests.entries()) {
      agent.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request(sessionId) })}\n`,
      );
      for (;;) {
        const message = JSON.parse((await lines.next()).value as string) as AgentMessage;
        received.push(message);
        if (message.method === "session/request_permission") {
          const answer = { jsonrpc: "2.0", id: message.id, result: permissionResult };
          agent.stdin.write(`${JSON.stringify(answer)}\n`);
        }
        if (message.id !== index + 1 || message.method !== undefined) continue;
        sessionId = message.result?.sessionId ?? sessionId;
        break;
      }
    }
  } finally {
    agent.kill();
  }
  return { sessionId, received };
}

describe("dev replay agent", () => {
  it("keeps sessions and tool ids unique across processes and reloads", async () => {
    const prompt = (sessionId: string) => ({ method: "session/prompt", params: { sessionId } });
    const selectTodoList = (sessionId: string) => ({
      method: "session/set_model",
      params: { sessionId, modelId: "todo-list" },
    });
    const run = () =>
      talkToAgent([
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        selectTodoList,
        prompt,
        prompt,
      ]);
    const [first, second] = await Promise.all([run(), run()]);
    expect(first.sessionId).not.toBe(second.sessionId);
    // A server restart loads the same session in a new agent process.
    const reloaded = await talkToAgent([
      () => ({ method: "session/load", params: { sessionId: first.sessionId, cwd: "/tmp" } }),
      () => selectTodoList(first.sessionId),
      () => prompt(first.sessionId),
    ]);
    const toolCallIds = [...first.received, ...reloaded.received].flatMap((message) =>
      message.params?.update?.toolCallId === undefined ? [] : [message.params.update.toolCallId],
    );
    expect(new Set(toolCallIds).size).toBe(6);
  });

  it.each(SCENARIOS)("$id plays a turn without session setup frames", ({ file }) => {
    const turns = parseReplayTurns(NodeFS.readFileSync(new URL(file, import.meta.url), "utf8"));
    expect(turns.length).toBeGreaterThan(0);
    const updates = turns.flatMap((turn) =>
      turn.frames.flatMap(({ frame }) =>
        frame.method === "session/update"
          ? [(frame.params as { update: { sessionUpdate: string } }).update.sessionUpdate]
          : [],
      ),
    );
    expect(updates).toContain("agent_message_chunk");
    expect(updates).not.toContain("available_commands_update");
  });

  it("keeps permission requests and the recorded stop reason in order", () => {
    const turns = parseReplayTurns(
      NodeFS.readFileSync(new URL(SCENARIOS[0].file, import.meta.url), "utf8"),
    );
    const methods = turns[0]!.frames.map(({ frame }) => frame.method);
    expect(methods).toContain("session/request_permission");
    expect(turns[0]!.stopReason).toBe("end_turn");
  });

  it("rejects an unknown scenario instead of playing another one", async () => {
    const { received } = await talkToAgent([
      () => ({ method: "session/new", params: { cwd: "/tmp" } }),
      (sessionId) => ({ method: "session/set_model", params: { sessionId, modelId: "typo" } }),
    ]);
    expect(received.at(-1)?.error?.code).toBe(-32602);
  });

  it("ends the turn with a failed tool call when the user rejects an approval", async () => {
    const { received } = await talkToAgent(
      [
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        (sessionId) => ({ method: "session/prompt", params: { sessionId } }),
      ],
      { outcome: { outcome: "selected", optionId: "reject-once" } },
    );
    const updates = received.flatMap((message) =>
      message.params?.update === undefined ? [] : [message.params.update],
    );
    expect(updates.at(-1)).toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
    expect(updates.some((update) => update.toolCallId?.endsWith("showcase-test"))).toBe(false);
    expect(received.at(-1)?.result?.stopReason).toBe("end_turn");
  });

  it("ends the turn as cancelled when the client cancels an open approval", async () => {
    const { received } = await talkToAgent(
      [
        () => ({ method: "session/new", params: { cwd: "/tmp" } }),
        (sessionId) => ({ method: "session/prompt", params: { sessionId } }),
      ],
      { outcome: { outcome: "cancelled" } },
    );
    const requestIndex = received.findIndex(
      (message) => message.method === "session/request_permission",
    );
    expect(received.slice(requestIndex + 1).some((message) => message.method !== undefined)).toBe(
      false,
    );
    expect(received.at(-1)?.result?.stopReason).toBe("cancelled");
  });

  it("leaves frames after a prompt's response out of that turn", () => {
    const update = (text: string) => ({
      type: "emit_inbound",
      frame: {
        kind: "notification",
        method: "session/update",
        params: {
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      },
    });
    const transcript = [
      { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
      update("root"),
      { type: "emit_inbound", frame: { kind: "response", method: "session/prompt", result: {} } },
      update("background"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const turns = parseReplayTurns(transcript);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.frames).toHaveLength(1);
  });

  it("streams text in chunks that rebuild the original", () => {
    const text = "One two three four five\n\n```ts\nx\n```";
    const chunks = streamChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });

  it("yields via a timer on recorded zero delays unless override is 0 or already aborted", async () => {
    const scheduled: Array<{ readonly ms: number; readonly callback: () => void }> = [];
    const cleared: Array<number> = [];
    const fakeTimers = {
      setTimeout: (callback: () => void, ms: number) => {
        scheduled.push({ ms, callback });
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        cleared.push(handle as unknown as number);
      },
    };

    const defaultSleep = createReplaySleep(undefined, fakeTimers);
    const controller = new AbortController();
    let settled = false;
    const pending = defaultSleep(0, controller.signal).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.ms).toBe(0);
    expect(settled).toBe(false);
    controller.abort();
    await pending;
    expect(settled).toBe(true);
    expect(cleared).toEqual([1]);

    // Already-aborted signal and explicit override=0 skip scheduling a timer.
    await defaultSleep(250, controller.signal);
    const immediateSleep = createReplaySleep(0, fakeTimers);
    await immediateSleep(250, new AbortController().signal);
    expect(scheduled).toHaveLength(1);
  });

  it("cancels bench-heavy before draining buffered zero-delay updates when override is unset", async () => {
    const { HOBOTNICA_REPLAY_DELAY_MS: _ignored, ...defaultEnv } = process.env;
    const agent = NodeChildProcess.spawn(
      process.execPath,
      [NodeURL.fileURLToPath(new URL("./dev-replay-agent.ts", import.meta.url))],
      {
        stdio: ["pipe", "pipe", "inherit"],
        env: defaultEnv,
      },
    );
    const lines = NodeReadline.createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
    const send = (message: object) =>
      agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const readUntilResponse = async (id: number) => {
      for (;;) {
        const message = JSON.parse((await lines.next()).value as string) as AgentMessage;
        if (message.id === id && message.method === undefined) return message;
      }
    };

    try {
      send({ id: 1, method: "session/new", params: { cwd: "/tmp" } });
      const created = await readUntilResponse(1);
      const sessionId = created.result?.sessionId ?? "";
      expect(sessionId.length).toBeGreaterThan(0);

      send({ id: 2, method: "session/set_model", params: { sessionId, modelId: "bench-heavy" } });
      await readUntilResponse(2);

      send({ id: 3, method: "session/prompt", params: { sessionId } });
      let cancelledAtRead0 = false;
      const updatesAfterCancel: Array<NonNullable<AgentMessage["params"]>["update"]> = [];
      let promptResponse: AgentMessage | undefined;
      for (;;) {
        const message = JSON.parse((await lines.next()).value as string) as AgentMessage;
        if (message.id === 3 && message.method === undefined) {
          promptResponse = message;
          break;
        }
        const update = message.params?.update;
        if (cancelledAtRead0 && update !== undefined) {
          updatesAfterCancel.push(update);
        }
        if (
          !cancelledAtRead0 &&
          update?.sessionUpdate === "tool_call" &&
          update.toolCallId?.endsWith("-read-0")
        ) {
          cancelledAtRead0 = true;
          send({ method: "session/cancel", params: { sessionId } });
        }
      }

      expect(cancelledAtRead0).toBe(true);
      expect(promptResponse?.result?.stopReason).toBe("cancelled");
      // Without the timer yield on recorded afterMs: 0 frames, all 27 remaining zero-delay updates
      // through agent_message_chunk drain before session/cancel is read from stdin.
      expect(
        updatesAfterCancel.some((update) => update?.sessionUpdate === "agent_message_chunk"),
      ).toBe(false);
      expect(updatesAfterCancel.length).toBeLessThan(20);
    } finally {
      agent.kill();
    }
  });

  it("preserves literal $&, $$, and $1 in workspace replacement for both dev and acp replay agents", () => {
    const workspace = "/tmp/ws-$&-$$-$1";
    const materialized = materializeReplayFrame(
      { path: "<workspace>/file.ts", nested: ["<workspace>/a"] },
      { sessionId: "sess-1", workspace, turnKey: "turn-1" },
    );
    expect(materialized).toEqual({
      path: `${workspace}/file.ts`,
      nested: [`${workspace}/a`],
    });

    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-replay-dollar-"));
    try {
      const statusPath = NodePath.join(tempDir, "status.json");
      const transcript = {
        scenario: "dollar",
        entries: [
          {
            type: "expect_outbound",
            frame: { kind: "request", method: "session/new", params: { cwd: "<workspace>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              kind: "response",
              method: "session/new",
              result: { sessionId: "s1", workspace: "<workspace>" },
            },
          },
        ],
      };
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [NodeURL.fileURLToPath(new URL("./acp-replay-agent.ts", import.meta.url))],
        {
          input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: workspace } })}\n`,
          encoding: "utf8",
          env: {
            ...process.env,
            T3_ACP_REPLAY_TRANSCRIPT: Buffer.from(JSON.stringify(transcript)).toString("base64"),
            T3_ACP_REPLAY_STATUS_PATH: statusPath,
            T3_ACP_REPLAY_WORKSPACE: workspace,
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const reply = JSON.parse(result.stdout.trim()) as {
        readonly result?: { readonly workspace?: string };
      };
      expect(reply.result?.workspace).toBe(workspace);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("cancels RecordingMessageReader.peekWithin timers on early resolution and sanitizes host home paths", async () => {
    const cleared: Array<number> = [];
    let nextHandle = 1;
    const fakeTimers = {
      setTimeout: (_cb: () => void, _ms: number) =>
        nextHandle++ as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        cleared.push(handle as unknown as number);
      },
    };
    const message = { type: "system", subtype: "status", status: null } as never;
    const iterator: AsyncIterator<never> = {
      next: () => Promise.resolve({ done: false, value: message }),
    };
    const reader = new RecordingMessageReader(iterator, fakeTimers);
    const peeked = await reader.peekWithin(5_000);
    expect(peeked).toBe(message);
    expect(cleared).toEqual([1]);

    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const sanitizedText = sanitizeReplayText({
      text: `repo=${repoRoot}/apps/server home=/home/julius/.cache/claude-1001/-home-julius--cache-tmp/task.output`,
      scenario: "claude_nested_subagent_model",
      homeDir: "/home/julius",
    });
    expect(sanitizedText).not.toContain("/home/julius");
    expect(sanitizedText).not.toContain("-home-julius");
    expect(sanitizedText).not.toContain(repoRoot);
    expect(sanitizedText).toContain(
      "/home/replay-user/.cache/claude-1001/-home-replay-user--cache-tmp/task.output",
    );

    const sanitizedNotification = sanitizeSdkMessageForReplay({
      message: {
        type: "system",
        subtype: "task_notification",
        task_id: "t1",
        status: "completed",
        output_file:
          "/home/julius/.cache/tmp-v2work/claude-1001/-home-julius--cache-tmp-v2work/tasks/t1.output",
        summary: "ok",
        uuid: "u1",
        session_id: "s1",
      } as never,
      scenario: "claude_nested_subagent_model",
      homeDir: "/home/julius",
    }) as { readonly output_file?: string };
    expect(sanitizedNotification.output_file).toBe(
      "/home/replay-user/.cache/tmp-v2work/claude-1001/-home-replay-user--cache-tmp-v2work/tasks/t1.output",
    );
  });

  it("handles --help with exit 0 and rejects unknown flags in Codex and Claude replay recorders without touching fixtures", () => {
    const scripts = [
      {
        script: NodeURL.fileURLToPath(
          new URL("./record-codex-app-server-replay-fixture.ts", import.meta.url),
        ),
        fixture: NodeURL.fileURLToPath(
          new URL(
            "../src/orchestration-v2/testkit/fixtures/simple/codex_transcript.ndjson",
            import.meta.url,
          ),
        ),
      },
      {
        script: NodeURL.fileURLToPath(
          new URL("./record-claude-agent-sdk-replay-fixture.ts", import.meta.url),
        ),
        fixture: NodeURL.fileURLToPath(
          new URL(
            "../src/orchestration-v2/testkit/fixtures/simple/claude_transcript.ndjson",
            import.meta.url,
          ),
        ),
      },
    ];

    for (const { script, fixture } of scripts) {
      const mtimeBefore = NodeFS.statSync(fixture).mtimeMs;
      const help = NodeChildProcess.spawnSync(process.execPath, [script, "--help"], {
        encoding: "utf8",
      });
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain("USAGE");
      expect(NodeFS.statSync(fixture).mtimeMs).toBe(mtimeBefore);

      const unknown = NodeChildProcess.spawnSync(process.execPath, [script, "--unknown-flag"], {
        encoding: "utf8",
      });
      expect(unknown.status).not.toBe(0);
      expect(NodeFS.statSync(fixture).mtimeMs).toBe(mtimeBefore);
    }
  });
});
