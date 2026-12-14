/**
 * Effect-free wire and protocol constants shared between server, shared utilities, and cockpit.
 * Keep this module free of runtime imports so cockpit bundles tree-shake individual constants.
 */

export const MCP_APP_DOCUMENT_MESSAGE = "t3-mcp-app-document";

export const PROJECT_FAVICON_FALLBACK_MARKER = "project-favicon-missing";

export const ORCHESTRATION_PROTOCOL_VERSION_TEXT = "2";
export const ORCHESTRATION_PROTOCOL_HEADER = "x-hobotnica-orchestration-protocol";

export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export const SUPPORTED_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

export const EFFORT_OPTION_IDS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "reasoningEffort",
  "effort",
  "reasoning",
  "thinkingLevel",
  "thinkingEffort",
  "thinking",
  "thought_level",
]);

export const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;

export const GLM_REGISTRY_AGENT_ID = "glm-acp-agent";

export const AGY_CLI_IMPORT_METHOD_ID = "agy-cli-import";
