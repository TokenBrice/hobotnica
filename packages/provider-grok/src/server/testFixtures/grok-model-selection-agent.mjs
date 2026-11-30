// Grok's model and effort wire contract (grok 1.0.41): per-model efforts on `models`, a
// `thought_level` option `reasoning_effort`, and `config_option_update` after set_model.
// HOBOTNICA_GROK_MOCK_PROTOCOL picks the protocol (default 1); HOBOTNICA_GROK_MOCK_REJECT_EFFORT names
// an advertised effort Grok refuses.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const sessionId = "grok-model-selection-session";
const protocolVersion = Number(process.env.HOBOTNICA_GROK_MOCK_PROTOCOL ?? "1");
const rejectedEffort = process.env.HOBOTNICA_GROK_MOCK_REJECT_EFFORT;
const rejectedEffortCode = Number(process.env.HOBOTNICA_GROK_MOCK_REJECT_EFFORT_CODE ?? "-32602");
const advertiseBuild = process.env.HOBOTNICA_GROK_MOCK_ADVERTISE_BUILD;
const models = {
  "grok-4.6": { efforts: ["xhigh", "high", "medium", "low"], defaultEffort: "xhigh" },
  "grok-4.6-fast": { efforts: ["high", "low"], defaultEffort: "high" },
  ...(advertiseBuild === "1" || advertiseBuild === "config_only"
    ? { "grok-build": { efforts: ["high", "low"], defaultEffort: "high" } }
    : {}),
};
let authenticated = process.env.HOBOTNICA_GROK_REQUIRE_AUTH !== "1";
let currentModelId = "grok-4.6";
let currentEffort = models[currentModelId].defaultEffort;
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const modelState = () => ({
  currentModelId,
  availableModels: Object.entries(models)
    .filter(([modelId]) => !(advertiseBuild === "config_only" && modelId === "grok-build"))
    .map(([modelId, model]) => ({
      modelId,
      name: modelId,
      _meta: {
        supportsReasoningEffort: true,
        reasoningEffort: modelId === currentModelId ? currentEffort : model.defaultEffort,
        reasoningEfforts: model.efforts.map((value) => ({ id: value, value, label: value })),
      },
    })),
});

const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModelId,
    options: Object.keys(models).map((value) => ({ value, name: value })),
  },
  {
    id: "reasoning_effort",
    name: "Reasoning Effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: models[currentModelId].efforts.map((value) => ({ value, name: value })),
  },
];

// Returns an error message when Grok would refuse the switch.
const switchTo = (modelId, effort) => {
  const model = models[modelId];
  if (model === undefined) return "Unknown Grok model";
  if (effort !== undefined && (effort === rejectedEffort || !model.efforts.includes(effort))) {
    return `Unsupported reasoning effort ${effort}`;
  }
  currentEffort = effort ?? (modelId === currentModelId ? currentEffort : model.defaultEffort);
  currentModelId = modelId;
  return undefined;
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (process.env.HOBOTNICA_ACP_REQUEST_LOG_PATH) {
    NodeFS.appendFileSync(process.env.HOBOTNICA_ACP_REQUEST_LOG_PATH, `${line}\n`);
  }
  if (request.id === undefined) continue;
  const fail = (message, effort) => {
    const code = effort !== undefined && effort === rejectedEffort ? rejectedEffortCode : -32602;
    write({
      jsonrpc: "2.0",
      id: request.id,
      error: { code, message: code === -32003 ? "Rate limit exceeded" : message },
    });
  };
  let result;
  switch (request.method) {
    case "initialize":
      result = {
        protocolVersion,
        agentInfo: { name: "grok", version: "mock" },
        authMethods: [
          { id: "cached_token", name: "Grok account" },
          { id: "xai.api_key", name: "xAI API key" },
        ],
        _meta: {
          modelState: modelState(),
          availableCommands: [
            { name: "review", description: "Review changes", input: { hint: "scope" } },
            { name: "always-approve", description: "Bypass approvals" },
            { name: "context", description: "Display context" },
          ],
        },
      };
      break;
    case "authenticate":
      authenticated = true;
      result = {};
      break;
    case "session/new":
      if (!authenticated) {
        write({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: "Authentication required" },
        });
        continue;
      }
      result = {
        sessionId,
        models: modelState(),
        configOptions: configOptions(),
      };
      break;
    case "session/set_model": {
      const effort = request.params._meta?.reasoningEffort;
      const error = switchTo(request.params.modelId, effort);
      if (error !== undefined) {
        fail(error, effort);
        continue;
      }
      write({ jsonrpc: "2.0", id: request.id, result: {} });
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        },
      });
      continue;
    }
    case "session/set_config_option": {
      const { configId, value } = request.params;
      const error =
        configId === "model"
          ? switchTo(value, undefined)
          : configId === "reasoning_effort"
            ? switchTo(currentModelId, value)
            : `Unknown config option ${configId}`;
      if (error !== undefined) {
        fail(error, configId === "reasoning_effort" ? value : undefined);
        continue;
      }
      result = { configOptions: configOptions() };
      break;
    }
    case "session/prompt":
      result = { stopReason: "end_turn" };
      break;
    default:
      write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      });
      continue;
  }
  write({ jsonrpc: "2.0", id: request.id, result });
}
