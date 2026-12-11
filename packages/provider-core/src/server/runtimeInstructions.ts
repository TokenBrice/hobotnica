import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

const PULL_REQUEST_LINKING =
  "Link each PR you create, take over, or push to with link_pull_request (url or urls, every stack layer) as your next call. Report linking failures. Skip PRs only read, reviewed, or named as background. pull_request_create links automatically. Use the pull_request_* tools and ci_logs/ci_rerun when listed.";
const PULL_REQUEST_WATCH =
  'Watch when asked to monitor or babysit, or when requested work still waits on checks or reviews. Push needed updates first, then call watch_pull_request and end your turn. On wake, act or hand back without rewatching. Skip polling. Before handback, call watch_pull_request with action:"unwatch".';
const CHILD_PULL_REQUEST_REPORT =
  "Delegated children leave the last line: PR <full URL>, head <SHA>, checks and reviews <state>.";

const pullRequestInstructions = (subagent: boolean) =>
  `<pull_request_linking>
${PULL_REQUEST_LINKING}
${subagent ? CHILD_PULL_REQUEST_REPORT : PULL_REQUEST_WATCH}
</pull_request_linking>`;

const PULL_REQUEST_LINKING_INSTRUCTIONS = pullRequestInstructions(false);

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly pullRequestLinking?: boolean;
  readonly forge?: boolean | undefined;
  readonly subagent?: boolean | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?:
    | Pick<
        ProviderAdapterV2RuntimePolicy,
        "cwd" | "workspace" | "workspaceContext" | "workspaceAccess"
      >
    | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in Хоботница (Hobotnica) through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it from Hobotnica.</runtime_info>`;
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  if (runtime.runtimePolicy?.workspaceAccess === "read_only") {
    return [
      runtimeInfo,
      ...(runtime.subagent && runtime.forge !== false && runtime.pullRequestLinking !== false
        ? [CHILD_PULL_REQUEST_REPORT]
        : []),
      ...(workspace === "" ? [] : [workspace]),
    ].join("\n\n");
  }
  const linked =
    runtime.pullRequestLinking === false || runtime.forge === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${runtime.subagent === true ? pullRequestInstructions(true) : PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const issues =
    runtime.pullRequestLinking === false
      ? ""
      : "\n\nIf listed, call link_issue for issues you take on or file. Skip issues you only read.";
  return [linked + issues, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 4_000;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function normaliseLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderLabel = (name: string): string => normaliseLabel(name) || "folder";

const setupScriptLine = (name: string) =>
  `A project setup script (${normaliseLabel(name) || "project script"}) is still running in this worktree: wait for it before installing dependencies or building; hobotnica_worktree_status setupActive reports when it has finished.`;

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

// JSON escapes C0 controls; also escape what could end a line or the block, so JSON.parse restores the exact value.
const JSON_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}<>]/gu;
const serializeField = (value: unknown) =>
  JSON.stringify(value).replaceAll(
    JSON_UNSAFE,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

type WorkspaceContext = NonNullable<ProviderAdapterV2RuntimePolicy["workspaceContext"]>;
type WorkspaceContextField = Exclude<keyof WorkspaceContext, "worktree">;

// Admission order when the entry budget is short: identifiers agents act on come first.
const CONTEXT_FIELD_PRIORITY = [
  "threadId",
  "projectId",
  "branch",
  "defaultBranch",
  "scripts",
] as const satisfies ReadonlyArray<WorkspaceContextField>;
const CONTEXT_FIELD_DISPLAY: ReadonlyArray<WorkspaceContextField | "worktree"> = [
  "projectId",
  "threadId",
  "branch",
  "worktree",
  "defaultBranch",
  "scripts",
];
const contextOmission = (keys: ReadonlyArray<string>) =>
  `omitted=${keys.join(",")} (read them with hobotnica_worktree_status)`;

/** Each field is shown whole or named as omitted, so no identifier is ever cut short. */
function workspaceContextLine(context: WorkspaceContext, maxBytes: number): string {
  const open = "<workspace_context>";
  const close = "</workspace_context>";
  const worktree = `worktree=${context.worktree}`;
  const value = (key: WorkspaceContextField) => {
    const field = context[key];
    return field === null ? "-" : serializeField(field);
  };
  const entries = new Map<string, string>([["worktree", worktree]]);
  for (const key of CONTEXT_FIELD_PRIORITY) entries.set(key, `${key}=${value(key)}`);
  const full = `${open}${CONTEXT_FIELD_DISPLAY.flatMap((key) => entries.get(key) ?? []).join(" ")}${close}`;
  if (byteLength(full) <= maxBytes) return full;
  let remaining =
    maxBytes -
    byteLength(open + worktree + close) -
    byteLength(contextOmission(CONTEXT_FIELD_PRIORITY)) -
    1;
  const admitted = new Map<string, string>([["worktree", worktree]]);
  const omitted: Array<string> = [];
  for (const key of CONTEXT_FIELD_PRIORITY) {
    const entry = entries.get(key) ?? "";
    const cost = byteLength(entry) + 1;
    if (cost <= remaining) {
      admitted.set(key, entry);
      remaining -= cost;
    } else {
      omitted.push(key);
    }
  }
  const fields = CONTEXT_FIELD_DISPLAY.flatMap((key) => admitted.get(key) ?? []);
  if (omitted.length > 0) fields.push(contextOmission(omitted));
  return `${open}${fields.join(" ")}${close}`;
}

/** Formats the first turn summary and any additional workspace folders within one context entry. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<
    ProviderAdapterV2RuntimePolicy,
    "cwd" | "workspace" | "workspaceContext" | "workspaceAccess"
  >,
): string {
  const { workspaceContext } = runtimePolicy;
  const folders = runtimePolicy.workspace?.folders ?? [];
  const setupLine =
    workspaceContext?.setupScript === undefined
      ? ""
      : setupScriptLine(workspaceContext.setupScript);
  if (folders.length === 0) {
    if (workspaceContext === undefined) return "";
    const context = workspaceContextLine(
      workspaceContext,
      WORKSPACE_INSTRUCTIONS_MAX_BYTES - (setupLine === "" ? 0 : byteLength(setupLine) + 1),
    );
    return setupLine === "" ? context : `${context}\n${setupLine}`;
  }
  const cwdPrefix = "- Your working directory: ";
  const ellipsis = "…";
  const cwd = runtimePolicy.cwd === null ? null : folderPath(runtimePolicy.cwd);
  const head = [
    "<workspace_folders>",
    runtimePolicy.workspaceAccess === "read_only"
      ? "This project spans several folders. Each Git repository has its own history and branches."
      : "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
  ];
  const tail = ["</workspace_folders>"];
  const omitted = (count: number) => `- Not listed: ${count} more`;
  // Reserve the block's fixed lines and a truncated cwd first, so nothing later can overrun them.
  let budget =
    WORKSPACE_INSTRUCTIONS_MAX_BYTES -
    byteLength([...head, omitted(folders.length), ...tail].join("\n")) -
    (cwd === null ? 0 : byteLength(cwdPrefix + ellipsis) + 1);
  if (workspaceContext !== undefined) {
    if (setupLine !== "") budget -= byteLength(setupLine) + 1;
    const context = workspaceContextLine(workspaceContext, budget - 1);
    head.unshift(context);
    budget -= byteLength(context) + 1;
    if (setupLine !== "") head.splice(1, 0, setupLine);
  }
  if (cwd !== null) {
    const bytes = textEncoder.encode(cwd);
    const path =
      bytes.length <= budget + byteLength(ellipsis)
        ? cwd
        : `${new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, budget), { stream: true })}${ellipsis}`;
    head.push(cwdPrefix + path);
    budget -= byteLength(path) - byteLength(ellipsis);
  }
  const entries = folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [omitted(hidden)] : []), ...tail].join("\n");
}
