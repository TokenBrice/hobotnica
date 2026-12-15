import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { unsetInheritedGitRepositoryEnv } from "@hobotnica/shared/testing/gitRepositoryEnv";
import { inject } from "vite-plus/test";
import {
  GIT_TEMPLATE_ROOT_ENV,
  GIT_TEMPLATE_ROOT_PROVIDE_KEY,
} from "./globalSetupTemplateGitRepo.ts";

const NO_BACKGROUND_MAINTENANCE = ["-c", "maintenance.auto=false", "-c", "gc.auto=0"];
const DEFAULT_BRANCH = "main";
const DEFAULT_USER_NAME = "Hobotnica Test";
const DEFAULT_USER_EMAIL = "hobotnica-test@example.com";
const DEFAULT_COMMIT_MESSAGE = "initial";

export interface TemplateGitRepoSpec {
  /** Files committed in the template's single initial commit, keyed by repo-relative path. */
  readonly files: Readonly<Record<string, string>>;
  /** Branch checked out by the initial commit. */
  readonly branch?: string;
  readonly userName?: string;
  readonly userEmail?: string;
  readonly commitMessage?: string;
}

export class TemplateGitRepoError extends Schema.TaggedError<TemplateGitRepoError>()(
  "TemplateGitRepoError",
  {
    command: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.command} failed: ${this.detail}`;
  }
}

const templates = new Map<string, string>();
let exitHookInstalled = false;
const isTemplateGitRepoError = Schema.is(TemplateGitRepoError);

const injectedTemplateRoot = (): string | undefined => {
  try {
    const value = inject(GIT_TEMPLATE_ROOT_PROVIDE_KEY);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

const templateBaseDir = (): { readonly dir: string; readonly ownedByGlobalSetup: boolean } => {
  const fromGlobalSetup = injectedTemplateRoot() ?? process.env[GIT_TEMPLATE_ROOT_ENV];
  if (fromGlobalSetup && NodeFS.existsSync(fromGlobalSetup)) {
    return { dir: fromGlobalSetup, ownedByGlobalSetup: true };
  }
  return { dir: NodeOS.tmpdir(), ownedByGlobalSetup: false };
};

const installExitHook = () => {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const templatePath of templates.values()) {
      try {
        // Cleanup failures during exit must not mask the process's own exit status.
        NodeFS.rmSync(templatePath, { recursive: true, force: true });
      } catch {}
    }
    templates.clear();
  });
};

const gitEnvironment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  ...unsetInheritedGitRepositoryEnv(process.env, HostProcess.Platform.defaultValue()),
});

const runGit = (cwd: string, args: ReadonlyArray<string>): void => {
  const result = NodeChildProcess.spawnSync("git", [...NO_BACKGROUND_MAINTENANCE, ...args], {
    cwd,
    env: gitEnvironment(),
    encoding: "utf8",
  });
  if (result.error !== undefined) {
    throw new TemplateGitRepoError({
      command: `git ${args.join(" ")}`,
      detail: result.error.message,
    });
  }
  if (result.status !== 0) {
    throw new TemplateGitRepoError({
      command: `git ${args.join(" ")}`,
      detail: result.stderr?.trim() || `exit ${result.status ?? "unknown"}`,
    });
  }
};

const templateKey = (spec: TemplateGitRepoSpec): string =>
  JSON.stringify({
    branch: spec.branch ?? DEFAULT_BRANCH,
    userName: spec.userName ?? DEFAULT_USER_NAME,
    userEmail: spec.userEmail ?? DEFAULT_USER_EMAIL,
    commitMessage: spec.commitMessage ?? DEFAULT_COMMIT_MESSAGE,
    files: Object.entries(spec.files).toSorted(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  });

const buildTemplate = (spec: TemplateGitRepoSpec): string => {
  const { dir, ownedByGlobalSetup } = templateBaseDir();
  if (!ownedByGlobalSetup) installExitHook();
  const root = NodeFS.mkdtempSync(NodePath.join(dir, "hobotnica-git-template-"));
  try {
    runGit(root, ["init", "-q", "-b", spec.branch ?? DEFAULT_BRANCH]);
    runGit(root, ["config", "user.name", spec.userName ?? DEFAULT_USER_NAME]);
    runGit(root, ["config", "user.email", spec.userEmail ?? DEFAULT_USER_EMAIL]);
    runGit(root, ["config", "maintenance.auto", "false"]);
    runGit(root, ["config", "gc.auto", "0"]);
    for (const [relativePath, contents] of Object.entries(spec.files)) {
      const filePath = NodePath.join(root, relativePath);
      NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
      NodeFS.writeFileSync(filePath, contents);
    }
    runGit(root, ["add", "."]);
    runGit(root, ["commit", "-q", "-m", spec.commitMessage ?? DEFAULT_COMMIT_MESSAGE]);
    return root;
  } catch (cause) {
    try {
      NodeFS.rmSync(root, { recursive: true, force: true });
    } catch {}
    throw cause;
  }
};

const templatePathFor = (spec: TemplateGitRepoSpec): string => {
  const key = templateKey(spec);
  const existing = templates.get(key);
  if (existing !== undefined && NodeFS.existsSync(existing)) return existing;
  const templatePath = buildTemplate(spec);
  templates.set(key, templatePath);
  return templatePath;
};

const detailOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Copies a cached template Git repository into `destination` with a recursive copy, never a shared
 * clone or alternates, so tests that run gc, prune, or delete objects stay independent. Copy before
 * adding worktrees: worktree metadata embeds absolute paths.
 */
export const copyTemplateGitRepo = (
  destination: string,
  spec: TemplateGitRepoSpec,
): Effect.Effect<void, TemplateGitRepoError> =>
  Effect.try({
    try: () => {
      const templatePath = templatePathFor(spec);
      try {
        NodeFS.cpSync(templatePath, destination, { recursive: true });
      } catch (cause) {
        throw new TemplateGitRepoError({
          command: `copy ${templatePath} to ${destination}`,
          detail: detailOf(cause),
        });
      }
    },
    catch: (cause) =>
      isTemplateGitRepoError(cause)
        ? cause
        : new TemplateGitRepoError({
            command: "copy template git repository",
            detail: detailOf(cause),
          }),
  });
