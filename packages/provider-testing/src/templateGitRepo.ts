import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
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

let processTemplateRoot: string | undefined;
const isTemplateGitRepoError = Schema.is(TemplateGitRepoError);

const injectedTemplateRoot = (): string | undefined => {
  try {
    const value = inject(GIT_TEMPLATE_ROOT_PROVIDE_KEY);
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Without the global setup root, templates live in a private directory this process removes on exit. */
const ensureProcessTemplateRoot = (): string => {
  if (processTemplateRoot !== undefined && NodeFS.existsSync(processTemplateRoot)) {
    return processTemplateRoot;
  }
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-git-templates-"));
  processTemplateRoot = root;
  process.once("exit", () => {
    try {
      // Cleanup failures during exit must not mask the process's own exit status.
      NodeFS.rmSync(root, { recursive: true, force: true });
    } catch {}
  });
  return root;
};

const templateRoot = (): string => {
  // providerEnv.ts strips the variable from workers, so a value here was set by the test itself.
  const fromGlobalSetup = process.env[GIT_TEMPLATE_ROOT_ENV] ?? injectedTemplateRoot();
  return fromGlobalSetup && NodeFS.existsSync(fromGlobalSetup)
    ? fromGlobalSetup
    : ensureProcessTemplateRoot();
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

const buildTemplate = (root: string, spec: TemplateGitRepoSpec): void => {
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
};

/**
 * Returns the template directory for `spec`, named by content so every worker of a run shares it.
 * Built aside and renamed into place, so a directory under its final name is always complete.
 */
const templatePathFor = (spec: TemplateGitRepoSpec): string => {
  const root = templateRoot();
  const hash = NodeCrypto.hash("sha256", templateKey(spec));
  const templatePath = NodePath.join(root, hash);
  if (NodeFS.existsSync(templatePath)) return templatePath;
  // The random suffix keeps worker threads, which share a pid, apart.
  const building = NodeFS.mkdtempSync(NodePath.join(root, `${hash}.${process.pid}.tmp`));
  try {
    buildTemplate(building, spec);
    NodeFS.renameSync(building, templatePath);
  } catch (cause) {
    try {
      NodeFS.rmSync(building, { recursive: true, force: true });
    } catch {}
    // Another worker published the same template first. Windows reports that as EPERM, not EEXIST.
    if (!isTemplateGitRepoError(cause) && NodeFS.existsSync(templatePath)) return templatePath;
    throw cause;
  }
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

/**
 * Folds every working tree change in a copied template into its initial commit, so files that differ
 * per test need no template of their own.
 */
export const amendTemplateGitRepoCopy = (repo: string): Effect.Effect<void, TemplateGitRepoError> =>
  Effect.try({
    try: () => {
      runGit(repo, ["add", "."]);
      runGit(repo, ["commit", "-q", "--amend", "--no-edit"]);
    },
    catch: (cause) =>
      isTemplateGitRepoError(cause)
        ? cause
        : new TemplateGitRepoError({
            command: "amend template git repository copy",
            detail: detailOf(cause),
          }),
  });
