import type { AgentFeedbackMode } from "@hobotnica/contracts";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** Agent feedback reporting is removed in Hobotnica; all modes emit no instruction text. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "",
  auto: "",
} satisfies Record<AgentFeedbackMode, string>;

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

export const PULL_REQUEST_LINKING_INSTRUCTIONS = pullRequestInstructions(false);

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly pullRequestLinking?: boolean;
  readonly forge?: boolean | undefined;
  readonly subagent?: boolean | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?:
    | Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace" | "workspaceContext">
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
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false || runtime.forge === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${runtime.subagent === true ? pullRequestInstructions(true) : PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const issues =
    runtime.pullRequestLinking === false
      ? ""
      : "\n\nIf listed, call link_issue for issues you take on or file. Skip issues you only read.";
  return [linked + feedback + issues, ...(workspace === "" ? [] : [workspace])].join("\n\n");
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
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Formats the first turn summary and any additional workspace folders within one context entry. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace" | "workspaceContext">,
): string {
  const { workspace, workspaceContext } = runtimePolicy;
  const label = (value: string | null) =>
    value === null
      ? "-"
      : JSON.stringify(
          new TextDecoder().decode(textEncoder.encode(folderPath(value)).subarray(0, 48), {
            stream: true,
          }),
        );
  const names = (values: ReadonlyArray<string>) =>
    `[${values.slice(0, 2).map(label).join(",")}]${values.length > 2 ? "+" + (values.length - 2) : ""}`;
  const context =
    workspaceContext === undefined
      ? ""
      : `<workspace_context>projectId=${label(workspaceContext.projectId)} threadId=${label(workspaceContext.threadId)} branch=${label(workspaceContext.branch)} worktree=${workspaceContext.worktree} defaultBranch=${label(workspaceContext.defaultBranch)} verifyGates=${names(workspaceContext.verifyGates)} scripts=${names(workspaceContext.scripts)}</workspace_context>`;
  if (workspace === undefined || workspace.folders.length === 0) return context;
  const cwdPrefix = "- Your working directory: ";
  const head = [
    ...(context === "" ? [] : [context]),
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
  ];
  const tail = ["</workspace_folders>"];
  const omitted = (count: number) => `- Not listed: ${count} more`;
  let budget =
    WORKSPACE_INSTRUCTIONS_MAX_BYTES -
    byteLength([...head, omitted(workspace.folders.length), ...tail].join("\n"));
  if (runtimePolicy.cwd !== null) {
    const cwd = folderPath(runtimePolicy.cwd);
    const bytes = textEncoder.encode(cwd);
    const limit = budget - byteLength(cwdPrefix) - 1;
    const path =
      bytes.length <= limit
        ? cwd
        : `${new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, limit - byteLength("…")), { stream: true })}…`;
    head.push(cwdPrefix + path);
    budget -= byteLength(cwdPrefix + path) + 1;
  }
  const entries = workspace.folders.map(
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
