#!/usr/bin/env node
import * as NodeAssert from "node:assert/strict";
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

  if (process.env.DSH_FIXTURE === "test-plugin") {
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
  const send = (payload) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  let pendingPrompt;
  for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === "dsh-permission") {
      NodeAssert.deepEqual(JSON.parse(line).result, {
        outcome: { outcome: "selected", optionId: "reject-once" },
      });
      send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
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
          send({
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
            send({
              id,
              error: { code: -32602, message: "session is not resumable: " + sessionId },
            });
            continue;
          }
          if (cwd !== session.cwd) {
            send({ id, error: { code: -32602, message: "session cwd does not match: " + cwd } });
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
          send({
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
        if (process.env.DSH_FIXTURE === "approval") {
          pendingPrompt = id;
          const toolCall = {
            toolCallId: "exec",
            title: "Shell command",
            kind: "execute",
            status: "pending",
            rawInput: { command: "pwd" },
          };
          send({
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } },
          });
          send({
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
        send({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Reviewed." },
            },
          },
        });
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: 18, size: 1234 } },
        });
        result = { stopReason: "end_turn" };
        break;
      case "session/close":
        sessions.delete(sessionId);
        result = {};
        break;
      default:
        result = {};
    }
    if (id !== undefined) send({ id, result });
  }
}
