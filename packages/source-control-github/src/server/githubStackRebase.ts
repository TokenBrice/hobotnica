import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import {
  GitHubRepositorySelectorError,
  parseValidatedGitHubRepository,
} from "./gitHubJsonHelpers.ts";
import * as SourceControlHost from "@hobotnica/source-control-core/server/SourceControlHost";

export interface CascadeLayer {
  readonly number: number;
  readonly headBranch: string;
  readonly headSha: string;
}

export class GitHubStackRebaseConflictError extends Schema.TaggedError<GitHubStackRebaseConflictError>()(
  "GitHubStackRebaseConflictError",
  { number: Schema.Int, completed: Schema.Int },
) {
  override get message(): string {
    return `PR #${this.number} conflicts with the layer below it. ${this.completed} layers were rebased; resolve #${this.number} with \`gh stack rebase\` and push.`;
  }
}

export class GitHubStackRebaseGitError extends Schema.TaggedError<GitHubStackRebaseGitError>()(
  "GitHubStackRebaseGitError",
  { step: Schema.String, number: Schema.Int, completed: Schema.Int, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Stack rebase stopped at PR #${this.number} while ${this.step}. ${this.completed} layers were rebased.`;
  }
}

function remoteUrl(host: string, owner: string, name: string): string {
  return `https://${host.trim().toLowerCase()}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
}

const ISOLATED_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "init.templateDir=",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
] as const;

export const cascadeRebaseStack = Effect.fn("cascadeRebaseStack")(function* (input: {
  readonly host: string;
  readonly repository: string;
  readonly base: string;
  readonly layers: ReadonlyArray<CascadeLayer>;
  /** Last head of the merged layer directly below the bottom open layer. */
  readonly mergedHeadSha?: string;
  readonly remote?: string;
}) {
  const parsedRepo = parseValidatedGitHubRepository(input.repository);
  if (parsedRepo === null) {
    return yield* new GitHubRepositorySelectorError({
      cwd: "",
      operation: "cascadeRebaseStack",
    });
  }
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const { process } = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;
  // A push takes one credential up front, so it must be one that reaches the repository.
  const { token } = yield* appAccess.credentialFor(
    input.host,
    `${parsedRepo.owner}/${parsedRepo.name}`,
  );
  const first = input.layers[0];
  if (first === undefined) return 0;
  const directory = yield* fileSystem
    .makeTempDirectoryScoped({ prefix: "hobotnica-stack-rebase-" })
    .pipe(
      Effect.mapError(
        (cause) =>
          new GitHubStackRebaseGitError({
            step: "preparing",
            number: first.number,
            completed: 0,
            cause,
          }),
      ),
    );
  // Keep the token strictly on network commands, isolated from global config and hooks.
  const remote = input.remote ?? remoteUrl(input.host, parsedRepo.owner, parsedRepo.name);
  const authorization = `AUTHORIZATION: basic ${Base64.encode(`x-access-token:${Redacted.value(token)}`)}`;
  const localEnv: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Hobotnica",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "noreply@hobotnica.local",
  };
  const networkEnv: NodeJS.ProcessEnv = {
    ...localEnv,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_2: `http.${remote}.extraheader`,
    GIT_CONFIG_VALUE_2: authorization,
  };
  const runGit = (env: NodeJS.ProcessEnv, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    process.run({
      operation: "cascadeRebaseStack",
      command: "git",
      args: [...ISOLATED_GIT_ARGS, ...args],
      cwd: directory,
      env,
      timeoutMs: 120_000,
      ...(allowNonZeroExit ? { allowNonZeroExit: true } : {}),
    });
  const gitLocal = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    runGit(localEnv, args, allowNonZeroExit);
  const gitNetwork = (args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    runGit(networkEnv, args, allowNonZeroExit);
  const failed = (step: string, number: number, completed: number) => (cause: unknown) =>
    new GitHubStackRebaseGitError({ step, number, completed, cause });

  yield* gitLocal(["init", "--quiet"]).pipe(Effect.mapError(failed("preparing", first.number, 0)));
  yield* gitLocal(["remote", "add", "--", "origin", remote]).pipe(
    Effect.mapError(failed("preparing", first.number, 0)),
  );
  yield* gitNetwork([
    "fetch",
    "--quiet",
    "--no-tags",
    "--",
    "origin",
    `+refs/heads/${input.base}:refs/remotes/origin/${input.base}`,
    ...input.layers.map(
      (layer) => `+refs/heads/${layer.headBranch}:refs/remotes/origin/${layer.headBranch}`,
    ),
  ]).pipe(Effect.mapError(failed("fetching", first.number, 0)));

  let parentOld = `refs/remotes/origin/${input.base}`;
  let parentNew = `refs/remotes/origin/${input.base}`;
  // A squash or rebase merge leaves the merged layer's commits outside the base's history.
  const mergedParent =
    input.mergedHeadSha !== undefined &&
    (yield* gitLocal(
      ["merge-base", "--is-ancestor", "--", input.mergedHeadSha, first.headSha],
      true,
    ).pipe(Effect.mapError(failed("reading the fork point", first.number, 0)))).exitCode === 0
      ? input.mergedHeadSha
      : undefined;
  for (const [index, layer] of input.layers.entries()) {
    // Exclude old parents: the merged layer or fork point for the bottom, the reviewed head above.
    const upstream =
      index === 0
        ? (mergedParent ??
          (yield* gitLocal(["merge-base", "--", parentOld, layer.headSha]).pipe(
            Effect.mapError(failed("reading the fork point", layer.number, index)),
          )).stdout.trim())
        : parentOld;
    yield* gitLocal([
      "checkout",
      "--quiet",
      "--detach",
      "--end-of-options",
      layer.headSha,
      "--",
    ]).pipe(Effect.mapError(failed("checking out", layer.number, index)));
    const rebase = yield* gitLocal(
      ["rebase", "--quiet", "--onto", parentNew, "--", upstream],
      true,
    ).pipe(Effect.mapError(failed("rebasing", layer.number, index)));
    if (rebase.exitCode !== 0) {
      const unmerged = yield* gitLocal(["ls-files", "-u"], true).pipe(
        Effect.mapError(failed("rebasing", layer.number, index)),
      );
      yield* gitLocal(["rebase", "--abort"], true).pipe(Effect.ignore);
      if (unmerged.exitCode === 0 && unmerged.stdout.trim().length > 0) {
        return yield* new GitHubStackRebaseConflictError({
          number: layer.number,
          completed: index,
        });
      }
      return yield* new GitHubStackRebaseGitError({
        step: "rebasing",
        number: layer.number,
        completed: index,
        cause: new Error(rebase.stderr.trim() || `git rebase exited with code ${rebase.exitCode}`),
      });
    }
    const rebased = (yield* gitLocal(["rev-parse", "--verify", "--end-of-options", "HEAD"]).pipe(
      Effect.mapError(failed("rebasing", layer.number, index)),
    )).stdout.trim();
    if (rebased !== layer.headSha) {
      yield* gitNetwork([
        "push",
        "--quiet",
        `--force-with-lease=refs/heads/${layer.headBranch}:${layer.headSha}`,
        "--",
        "origin",
        `${rebased}:refs/heads/${layer.headBranch}`,
      ]).pipe(Effect.mapError(failed("pushing", layer.number, index)));
    }
    parentOld = layer.headSha;
    parentNew = rebased;
  }
  return input.layers.length;
}, Effect.scoped);
