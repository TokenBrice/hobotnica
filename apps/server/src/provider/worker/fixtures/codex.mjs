#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";

const directory = process.env.HOBOTNICA_TEST_CODEX_CONTROL;
const cwd = process.cwd();
const nativeThread = "pilot-native-thread";
const nativeTurn = "pilot-native-turn";
const emit = (frame, written) => process.stdout.write(JSON.stringify(frame) + "\n", written);
const turn = (status) => ({
  id: nativeTurn,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1782622440,
  completedAt: status === "completed" ? 1782622450 : null,
  durationMs: null,
});
const thread = {
  id: nativeThread,
  sessionId: nativeThread,
  projectId: null,
  forkedFromId: null,
  preview: "",
  ephemeral: false,
  modelProvider: "openai",
  createdAt: 1782622440,
  updatedAt: 1782622440,
  status: { type: "idle" },
  path: NodePath.join(directory, "rollout.jsonl"),
  cwd,
  cliVersion: "0.156.1",
  source: "vscode",
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
};
const threadResult = {
  thread,
  cwd,
  model: "gpt-5.4",
  modelProvider: "openai",
  serviceTier: null,
  instructionSources: [],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
  reasoningEffort: "medium",
};
const notify = (method, params, written) =>
  emit({ method, params: { threadId: nativeThread, ...params } }, written);
const controls = new Set();
let responded = false;
let finished = false;
const watcher = NodeFS.watch(directory, (_event, filename) => {
  if (filename === null || !filename.startsWith("signal-") || controls.has(filename)) return;
  controls.add(filename);
  if (filename === "signal-before") {
    notify("item/agentMessage/delta", {
      turnId: nativeTurn,
      itemId: "pilot-assistant",
      delta: "before ",
    });
  }
  if (filename === "signal-approval") {
    notify("item/agentMessage/delta", {
      turnId: nativeTurn,
      itemId: "pilot-assistant",
      delta: "after",
    });
    emit({
      id: 99,
      method: "item/tool/requestUserInput",
      params: {
        threadId: nativeThread,
        turnId: nativeTurn,
        itemId: "pilot-question",
        isBlocking: true,
        questions: [{ id: "color", header: "Color", question: "Pick a color." }],
      },
    });
  }
  if (filename === "signal-overflow") {
    for (let index = 0; index < 16; index++) {
      emit({
        id: 100 + index,
        method: "item/tool/requestUserInput",
        params: {
          threadId: nativeThread,
          turnId: nativeTurn,
          itemId: `question-${index}`,
          isBlocking: true,
          questions: [{ id: "color", header: "Color", question: "Pick a color." }],
        },
      });
    }
  }
  if (filename === "signal-exit") {
    notify("turn/completed", { turn: turn("completed") }, () => process.exit(0));
  }
  if (filename === "signal-mid-turn-exit") process.exit(0);
  if (filename === "signal-finish") {
    finished = true;
    if (responded) notify("turn/completed", { turn: turn("completed") });
  }
});
NodeFS.writeFileSync(NodePath.join(directory, "codex-env.json"), JSON.stringify(process.env), {
  mode: 0o600,
});
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, result } = JSON.parse(line);
  if (typeof id !== "number") continue;
  if (method === undefined) {
    NodeFS.appendFileSync(
      NodePath.join(directory, "codex-answers.jsonl"),
      JSON.stringify(result) + "\n",
    );
    responded = true;
    if (finished) notify("turn/completed", { turn: turn("completed") });
    continue;
  }
  switch (method) {
    case "initialize":
      emit({
        id,
        result: {
          userAgent: "Codex/0.156.1",
          codexHome: directory,
          platformFamily: "unix",
          platformOs: "linux",
        },
      });
      break;
    case "config/read":
      emit({ id, result: { config: {}, origins: {} } });
      break;
    case "thread/start":
    case "thread/resume":
      emit({ id, result: threadResult });
      break;
    case "thread/read":
      emit({ id, result: { thread } });
      break;
    case "turn/start":
      emit({ id, result: { turn: turn("inProgress") } });
      notify("turn/started", { turn: turn("inProgress") });
      break;
    case "turn/interrupt":
      NodeFS.appendFileSync(NodePath.join(directory, "codex-interrupts"), nativeTurn + "\n");
      emit({ id, result: {} });
      notify("turn/completed", { turn: turn("interrupted") });
      break;
    default:
      emit({ id, result: {} });
  }
}
watcher.close();
