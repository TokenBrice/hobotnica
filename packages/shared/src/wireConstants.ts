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

export const EFFORT_OPTION_ID_ORDER = [
  "effort",
  "reasoningEffort",
  "thought_level",
  "reasoning_effort",
  "thinkingLevel",
  "thinking_level",
  "thinkingEffort",
  "reasoning",
  "thinking",
] as const;

export const EFFORT_OPTION_IDS: ReadonlySet<string> = /* @__PURE__ */ new Set(
  EFFORT_OPTION_ID_ORDER,
);

export const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;

export const GLM_REGISTRY_AGENT_ID = "glm-acp-agent";

export const AGY_CLI_IMPORT_METHOD_ID = "agy-cli-import";

// Contract limit mirrors for Effect-free cockpit consumers; parity with @hobotnica/contracts
// is enforced by wireConstants.test.ts (contracts cannot import shared without a package cycle).
export const MAX_DELEGATION_GUIDANCE_LENGTH = 1_000;
export const MAX_FAILOVER_CHAIN_LAYERS = 3;
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const MAX_CONCURRENT_DELEGATED_SESSIONS = 64;
export const MAX_WAVE_SEATS = 100;
export const MAX_EACH_WAKE_SEATS = 20;
export const VOICE_DICTIONARY_MAX_ENTRIES = 100;
export const VOICE_DICTIONARY_MAX_ALIASES = 8;
export const VOICE_DICTIONARY_MAX_TERM_LENGTH = 128;

export const DEFAULT_VOICE_SHORTCUT = {
  code: "KeyV",
  key: "v",
  altKey: true,
  ctrlKey: false,
  shiftKey: false,
  metaKey: false,
} as const;
