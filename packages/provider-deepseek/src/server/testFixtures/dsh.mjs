#!/usr/bin/env node
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

const args = process.argv.slice(2);
const home = process.env.DSH_HOME;
const mode = process.env.DSH_PERMISSION_MODE;
const log = (value) =>
  NodeFS.appendFileSync(NodePath.join(home, "requests.ndjson"), JSON.stringify(value) + "\n");
if (args[0] === "--version") {
  NodeAssert.equal(process.env.DEEPSEEK_API_KEY, undefined);
  log({ method: "--version" });
  process.stdout.write("0.2.2-rc.5\n");
} else {
  await run();
}

async function run() {
  const patch = args[3];
  NodeAssert.deepEqual(args.slice(0, 3), ["--profile", "acp", "--patch"]);
  if (process.env.DSH_FIXTURE === "git-state") {
    NodeAssert.notEqual(process.cwd(), NodePath.join(home, "cwd"));
    NodeAssert.equal(NodeFS.statSync(process.cwd()).mode & 0o777, 0o700);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(process.cwd(), ".env")), false);
  } else {
    NodeAssert.equal(process.cwd(), NodePath.join(home, "cwd"));
  }
  NodeAssert.equal(process.env.DSH_TELEMETRY_DISABLED, "1");
  NodeAssert.equal(process.env.HOBOTNICA_ACP_MCP_AUTHORIZATION, undefined);
  NodeAssert.equal(process.env.HOBOTNICA_THREAD_ID, undefined);
  const overlay = NodeFS.readFileSync(patch, "utf8");
  if (process.env.DSH_FIXTURE === "home-credentials") {
    const credentials = JSON.parse(/^    path: (.+)$/m.exec(overlay)[1]);
    NodeAssert.equal(credentials, NodePath.join(home, "runtime", "credentials.yaml"));
    const document = NodeFS.readFileSync(credentials, "utf8");
    NodeAssert.doesNotMatch(document, /DEEPSEEK_API_KEY/);
    NodeAssert.match(document, /OTHER_PROVIDER_KEY: retained/);
    NodeAssert.equal(process.env.DEEPSEEK_API_KEY, "fixture-only");
  }
  const preset = /^    defaultPreset: (.+)$/m.exec(overlay)[1];
  const plugin = JSON.parse(/^      name: (.+)$/m.exec(overlay)[1]);
  NodeAssert.equal(NodePath.isAbsolute(plugin), true);
  const { apply, inject } = await import(NodeURL.pathToFileURL(plugin).href);
  const events = new Map();
  let guard;
  const presets = {
    "danger-full-access": { sandbox: "danger-full-access", approval: "never" },
    "workspace-write": { sandbox: "workspace-write", approval: "ask" },
    "read-only-never": { sandbox: "read-only", approval: "never" },
  };
  const ctx = {
    tools: { guard: (check) => (guard = check) },
    on: (event, handler) => events.set(event, handler),
    provide: (name, service) =>
      NodeAssert.deepEqual([name, service], ["hobotnicaPolicy", { ready: true }]),
    permissionPresets: {
      set: (session, value) => {
        session.preset = value;
      },
      current: (session) => session.preset,
    },
    approval: {
      overrideOf: (session) =>
        NodePath.basename(session.cwd) === "bad-session"
          ? "never"
          : presets[session.preset].approval,
      config: { policy: presets[preset].approval },
    },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: presets[session.preset].sandbox }) },
  };
  const missingSlot = process.env.DSH_FIXTURE === "missing-slot";
  if (!missingSlot) apply(ctx);

  const incoming = new TransformStream();
  const input = incoming.writable.getWriter();
  const usageProbe = ["test-usage-plugin", "test-usage-ownership"].includes(
    process.env.DSH_FIXTURE,
  );
  let lateCancellation;
  let blockedWrite;
  const original = {
    readable: incoming.readable,
    writable: new WritableStream({
      write: (message) => {
        if (message.id === "sibling" && blockedWrite) {
          blockedWrite.entered.resolve();
          return blockedWrite.release.promise;
        }
        if (!usageProbe && lateCancellation?.response !== message)
          process.stdout.write(JSON.stringify(message) + "\n");
      },
    }),
  };
  const configure = events.get("internal/config");
  const acpFiber = { entry: { options: { id: "acp", name: "@deepseek-ai/dsh-acp" } } };
  const config = { provider: "test-provider", model: "test-model", stream: original };
  const wire = configure?.(acpFiber, () => config);
  if (wire) {
    NodeAssert.equal(wire.provider, "test-provider");
    NodeAssert.equal(wire.model, "test-model");
  }
  const reader = wire?.stream.readable.getReader();
  const writer = wire?.stream.writable.getWriter();
  const receive = async (message) => {
    if (!reader) return message;
    const [, observed] = await Promise.all([input.write(message), reader.read()]);
    return observed.value;
  };
  const send = async (payload) => {
    const message = { jsonrpc: "2.0", ...payload };
    if (writer) await writer.write(message);
    else process.stdout.write(JSON.stringify(message) + "\n");
  };
  const report = (session, type, data) => events.get("session/event")?.(session, { type, data });
  const startUserTurn = (session, turn) => {
    const agent = { session };
    const message = { id: "user-" + turn, source: { kind: "user" } };
    events.get("agent/inbox/inserted")?.({ agent, message });
    report(session, "turn/start", { turn });
    events.get("agent/inbox/claimed")?.({ agent, message, turn });
  };
  const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 3 };
  if (process.env.DSH_FIXTURE === "test-usage-ownership") {
    NodeAssert.equal(configure(acpFiber, () => config).stream, wire.stream);
    NodeAssert.equal(configure(acpFiber, () => wire).stream, wire.stream);
    const locked = { readable: new ReadableStream(), writable: new WritableStream() };
    const lock = locked.writable.getWriter();
    const lockedConfig = { ...config, stream: locked };
    NodeAssert.equal(
      configure(acpFiber, () => lockedConfig),
      lockedConfig,
    );
    NodeAssert.equal(locked.readable.locked, false);
    lock.releaseLock();

    const session = { id: "usage-fixture", cwd: home, preset };
    events.get("agent/created")({ agent: { session } });
    const request = (id) => ({
      id,
      method: "session/prompt",
      params: { sessionId: session.id, _meta: { "hobotnica/usagePromptId": "prompt-" + id } },
    });
    const measured = (turn, inputTokens) => {
      report(session, "assistant/message", {
        turn,
        step: 1,
        usage: { inputTokens, outputTokens: 5 },
      });
      report(session, "turn/end", { turn, reason: { kind: "completed" } });
    };
    await receive(request(1));
    startUserTurn(session, 1);
    measured(1, 100);
    startUserTurn(session, 2);
    measured(2, 10);
    await send({ id: 1, result: { stopReason: "end_turn" } });

    await receive(request(2));
    startUserTurn(session, 3);
    measured(3, 10);
    events.get("agent/status")?.({ agent: { session }, status: "idle" });
    blockedWrite = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const sibling = send({ id: "sibling", result: { stopReason: "end_turn" } });
    await blockedWrite.entered.promise;
    const queuedReply = send({ id: 2, result: { stopReason: "end_turn" } });
    report(session, "turn/start", { turn: 4 });
    measured(4, 100);
    blockedWrite.release.resolve();
    await Promise.all([sibling, queuedReply]);
    return;
  }
  if (process.env.DSH_FIXTURE === "test-usage-plugin") {
    NodeAssert.equal(NodeFS.statSync(plugin).mode & 0o777, 0o600);
    const shell = NodeChildProcess.spawnSync(
      "bash",
      ["--noprofile", "--norc", "-c", "printf forged >&3"],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
    );
    NodeAssert.equal(shell.status, 1);
    NodeAssert.match(shell.stderr, /Bad file descriptor/);
    const session = { id: "usage-fixture", cwd: home, preset };
    const turn = 1;
    events.get("agent/created")({ agent: { session } });
    const request = (id) => ({
      id,
      method: "session/prompt",
      params: { sessionId: session.id, _meta: { "hobotnica/usagePromptId": "prompt-" + id } },
    });
    await receive(request(1));
    startUserTurn(session, turn);
    report(session, "assistant/message", { turn, step: 1, usage });
    report(session, "assistant/message", { turn, step: 2 });
    report(session, "assistant/attempt", { turn, step: 3 });
    report(session, "assistant/message", { turn, step: 3, usage, interrupted: true });
    report(session, "turn/end", { turn, reason: { kind: "aborted", detail: "private" } });
    await send({ id: 1, result: { stopReason: "cancelled" } });
    NodeFS.closeSync(3);
    await receive(request(2));
    startUserTurn(session, 2);
    report(session, "assistant/message", { turn: 2, step: 1, usage });
    report(session, "turn/end", { turn: 2 });
    await send({ id: 2, result: { stopReason: "end_turn" } });
    return;
  } else if (process.env.DSH_FIXTURE === "test-plugin") {
    NodeAssert.deepEqual(inject, ["tools", "approval", "sandboxPolicy", "permissionPresets"]);
    NodeAssert.throws(() => apply({ ...ctx, tools: {} }), /does not support tool guards/);
    const intercept = events.get("tools/pre-execute");
    for (const name of [
      "read",
      "read_image",
      "glob",
      "grep",
      "todo_write",
      "web_search",
      "mcp__hobotnica__get_thread",
    ]) {
      const call = { name, token: Symbol("dsh.tool.execution") };
      NodeAssert.deepEqual(await intercept(call, async () => ({ kind: "allow" })), {
        kind: "allow",
      });
      NodeAssert.equal(guard(call), undefined);
    }
    for (const name of [
      "bash",
      "pwsh",
      "write",
      "edit",
      "apply_patch",
      "web_fetch",
      "working_directory",
      "future_tool",
    ]) {
      const call = { name, token: Symbol("dsh.tool.execution") };
      NodeAssert.match(guard(call), /did not intercept/);
      NodeAssert.deepEqual(await intercept(call, async () => ({ kind: "allow" })), { kind: "ask" });
      NodeAssert.equal(guard(call), undefined);
    }
    const deny = { kind: "deny", reason: "native denial" };
    NodeAssert.equal(
      await intercept({ name: "write", token: Symbol("dsh.tool.execution") }, async () => deny),
      deny,
    );
    NodeAssert.equal(
      await intercept({ name: "read", token: Symbol("dsh.tool.execution") }, async () => deny),
      deny,
    );
    const session = { id: "resumed", cwd: home, preset: "danger-full-access" };
    events.get("agent/created")({ agent: { session } });
    NodeAssert.equal(session.preset, "workspace-write");
    return;
  }

  const model = JSON.stringify(["deepseek-official", "model-one"]);
  const effort = {
    id: "reasoning_effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
  };
  const sessions = new Map();
  const configuration = (session) => [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: session.model,
      options: [
        {
          group: "alternate",
          name: "Alternate",
          options: [{ value: JSON.stringify(["alternate", "model-one"]), name: "Alternate One" }],
        },
        {
          group: "deepseek-official",
          name: "DeepSeek",
          options: [
            { value: model, name: "Official One" },
            { value: JSON.stringify(["deepseek-official", "model-two"]), name: "Official Two" },
          ],
        },
      ],
    },
    {
      ...effort,
      currentValue: session.effort,
      options:
        session.model === model
          ? [
              { value: "", name: "Provider default" },
              { value: "low", name: "Low" },
            ]
          : [
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
    },
  ];
  let pendingPrompt;
  const usagePrompts = [];
  for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (
      lateCancellation &&
      request.method === "session/prompt" &&
      request.params.sessionId === lateCancellation.session.id
    ) {
      const { session, response } = lateCancellation;
      report(session, "assistant/message", { turn: 1, step: 2, usage });
      report(session, "turn/end", { turn: 1, reason: { kind: "aborted" } });
      await writer.write(response);
      lateCancellation = undefined;
    }
    const { id, method, params } = await receive(request);
    if (id === "dsh-permission") {
      NodeAssert.deepEqual(JSON.parse(line).result, {
        outcome: { outcome: "selected", optionId: "reject-once" },
      });
      await send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
      continue;
    }
    if (typeof method !== "string") continue;
    const { sessionId, cwd, configId, value } = params ?? {};
    log({
      method,
      mode,
      preset,
      pid: process.pid,
      sessionId,
      configId,
      value,
      mcpCount: params?.mcpServers?.length,
      mcpExposures: params?.mcpServers?.map(
        ({ headers }) => headers?.find(({ name }) => name === "hobotnica-tool-exposure")?.value,
      ),
    });
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: 1,
          authMethods: [],
          agentCapabilities: {
            mcpCapabilities: { http: true },
            sessionCapabilities: { resume: {}, close: {} },
          },
        };
        if (missingSlot) NodeFS.closeSync(3);
        break;
      case "session/new":
      case "session/resume": {
        if (process.env.DSH_FIXTURE === "mcp-outage" && params.mcpServers.length > 0) {
          await send({
            id,
            error: {
              code: -32603,
              message: "Internal error",
              data: {
                details: "mcp-client(hobotnica): initial connection or tool synchronization failed",
              },
            },
          });
          continue;
        }
        let session;
        if (method === "session/new") {
          session = { id: NodeCrypto.randomUUID(), model, effort: "", cwd, preset };
        } else {
          try {
            session = JSON.parse(
              NodeFS.readFileSync(NodePath.join(home, sessionId + ".json"), "utf8"),
            );
          } catch {
            await send({
              id,
              error: { code: -32602, message: "session is not resumable: " + sessionId },
            });
            continue;
          }
          if (cwd !== session.cwd) {
            await send({
              id,
              error: { code: -32602, message: "session cwd does not match: " + cwd },
            });
            continue;
          }
        }
        events.get("agent/created")({ agent: { session } });
        sessions.set(session.id, session);
        NodeFS.writeFileSync(NodePath.join(home, session.id + ".json"), JSON.stringify(session));
        result = {
          ...(method === "session/new" ? { sessionId: session.id } : {}),
          configOptions: configuration(session),
        };
        break;
      }
      case "session/set_config_option": {
        const session = sessions.get(sessionId);
        if (configId === "model") {
          session.model = value;
          session.effort = value === model ? "" : "high";
        } else if (configId === "reasoning_effort") {
          session.effort = value;
        }
        if (process.env.DSH_FIXTURE === "repeat-session-policy") {
          events.get("agent/created")({ agent: { session } });
        }
        if (process.env.DSH_FIXTURE === "config-notification" && configId === "model") {
          await send({
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "config_option_update",
                configOptions: configuration(session),
              },
            },
          });
          result = {};
          break;
        }
        result = { configOptions: configuration(session) };
        break;
      }
      case "session/prompt":
        if (process.env.DSH_FIXTURE === "prompt-error") {
          await send({
            id,
            error: {
              code: -32603,
              message: "Internal error",
              data: { details: "402 Insufficient Balance for " + process.env.DEEPSEEK_API_KEY },
            },
          });
          continue;
        }
        if (process.env.DSH_FIXTURE === "usage") {
          usagePrompts.push({ id, session: sessions.get(sessionId) });
          if (usagePrompts.length < 2) continue;
          const [first, second] = usagePrompts.toSorted((left, right) =>
            left.session.cwd.localeCompare(right.session.cwd),
          );
          for (const prompt of [first, second]) {
            const session = prompt.session;
            report(session, "turn/start", { turn: 41 });
            events.get("agent/inbox/claimed")({
              agent: { session },
              message: { id: "replayed-user", source: { kind: "user" } },
              turn: 41,
            });
            report(session, "assistant/message", { turn: 41, step: 1, usage });
            report(session, "turn/end", { turn: 41, reason: { kind: "completed" } });
            startUserTurn(session, 42);
            report(session, "assistant/message", { turn: 42, step: 1, usage });
          }
          NodeFS.writeSync(3, "{invalid json}\n");
          NodeFS.writeSync(3, Buffer.from([0xff, 0x0a]));
          for (let chunk = 0; chunk < 17; chunk++) NodeFS.writeSync(3, "x".repeat(4096));
          NodeFS.writeSync(3, "\n");
          report(second.session, "assistant/message", {
            turn: 42,
            step: 2,
            usage: { ...usage, inputTokens: -1 },
          });
          report(first.session, "turn/end", { turn: 42, reason: { kind: "completed" } });
          report(first.session, "turn/start", { turn: 43 });
          report(first.session, "assistant/message", {
            turn: 43,
            step: 1,
            usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 1 },
          });
          report(second.session, "turn/end", { turn: 42, reason: { kind: "completed" } });
          report(first.session, "turn/end", { turn: 43, reason: { kind: "completed" } });
          for (const prompt of [second, first])
            await send({ id: prompt.id, result: { stopReason: "end_turn" } });
          continue;
        }
        if (
          process.env.DSH_FIXTURE === "usage-cancel" ||
          process.env.DSH_FIXTURE === "usage-prestart"
        ) {
          const session = sessions.get(sessionId);
          const turn = (session.nextTurn = (session.nextTurn ?? 0) + 1);
          if (turn === 1 && process.env.DSH_FIXTURE === "usage-prestart") {
            await send({ id, result: { stopReason: "cancelled" } });
            continue;
          }
          startUserTurn(session, turn);
          report(session, "assistant/message", { turn, step: 1, usage });
          if (turn === 1) {
            pendingPrompt = id;
            await send({
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Measured." },
                },
              },
            });
            continue;
          }
          report(session, "turn/end", { turn, reason: { kind: "completed" } });
          await send({ id, result: { stopReason: "end_turn" } });
          continue;
        }
        if (process.env.DSH_FIXTURE === "approval") {
          pendingPrompt = id;
          const toolCall = {
            toolCallId: "exec",
            title: "Shell command",
            kind: "execute",
            status: "pending",
            rawInput: { command: "pwd" },
          };
          await send({
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } },
          });
          await send({
            id: "dsh-permission",
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall,
              options: [
                { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
                { optionId: "reject-once", kind: "reject_once", name: "Reject" },
              ],
            },
          });
          continue;
        }
        await send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Reviewed." },
            },
          },
        });
        await send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: 18, size: 1234 } },
        });
        result = { stopReason: "end_turn" };
        break;
      case "session/cancel":
        if (process.env.DSH_FIXTURE === "usage-cancel") {
          const response = {
            jsonrpc: "2.0",
            id: pendingPrompt,
            result: { stopReason: "cancelled" },
          };
          lateCancellation = { session: sessions.get(sessionId), response };
          process.stdout.write(JSON.stringify(response) + "\n");
        }
        break;
      case "session/close":
        sessions.delete(sessionId);
        result = {};
        break;
      default:
        result = {};
    }
    if (id !== undefined) await send({ id, result });
  }
}
