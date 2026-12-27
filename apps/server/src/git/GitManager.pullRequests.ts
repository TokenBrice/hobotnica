import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  type ChangeRequest,
  type GitCommandError,
  GitManagerError,
  GitManagerServiceError,
  type ProjectId,
  type ThreadId,
} from "@hobotnica/contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@hobotnica/shared/projectSettings";
import type * as SourceControlProvider from "@hobotnica/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import { UNKNOWN_SOURCE_CONTROL_CLIENT } from "@hobotnica/source-control-core/shared/definition";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { BranchHeadContext } from "./GitManager.prMatching.ts";
import type { GitManagerOps, GitManagerSession } from "./GitManager.session.ts";
import type { GitCreatePullRequestResult, GitManager } from "./GitManager.ts";
import { createdPullRequestKey } from "./linkCreatedPullRequest.ts";
import { extractBranchNameFromRemoteRef } from "./remoteRefs.ts";

/** A push would run hooks nobody approved as they are now. Nothing was pushed. */
export class GitPushHooksUnapprovedError extends Schema.TaggedError<GitPushHooksUnapprovedError>()(
  "GitPushHooksUnapprovedError",
  {
    branch: Schema.String,
    files: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
    digest: Schema.String,
  },
) {
  override get message(): string {
    return `Pushing ${this.branch} would run repository hooks that were not approved.`;
  }
}

/** The branch reached the remote, so a retry must not read this as a failed push. */
export class GitPullRequestNotOpenedError extends Schema.TaggedError<GitPullRequestNotOpenedError>()(
  "GitPullRequestNotOpenedError",
  {
    cwd: Schema.String,
    branch: Schema.String,
    push: Schema.Literals(["pushed", "already_pushed", "not_needed"]),
    pushedTo: Schema.optional(Schema.String),
    cause: GitManagerServiceError,
  },
) {
  override get message(): string {
    const pushed =
      this.push === "pushed"
        ? `Pushed ${this.branch}${this.pushedTo === undefined ? "" : ` to ${this.pushedTo}`}`
        : this.push === "not_needed"
          ? `${this.branch} needed no push`
          : `${this.branch} was already pushed`;
    return `${pushed}, but could not open the pull request.`;
  }
}

const isPushHooksUnapproved = Schema.is(GitVcsDriver.PushHooksUnapprovedError);

export function makePullRequests({ ctx, ops }: GitManagerSession) {
  const {
    sourceControlProvider,
    serverSettingsService,
    threads,
    projects,
    gitCore,
    path,
    tempDir,
    randomUUIDv4,
    fileSystem,
    pullRequests,
  } = ctx;

  const createdHead = (
    created: Pick<ChangeRequest, "number" | "url" | "headSha"> | void,
    observed: Pick<ChangeRequest, "number" | "url" | "headSha"> | null,
  ) => {
    const matching = created === undefined || observed?.number === created.number ? observed : null;
    const identity = created ?? matching;
    return identity
      ? {
          url: identity.url,
          number: identity.number,
          headSha: matching?.headSha ?? identity.headSha ?? null,
        }
      : {};
  };
  const changeRequestTermsFor = Effect.fn("GitManager.changeRequestTermsFor")(function* (
    cwd: string,
  ) {
    return yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => sourceControlDefinitions.get(provider.kind).changeRequest),
      Effect.orElseSucceed(() => UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest),
    );
  });
  const projectSettingsFor = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
  }) {
    const settings = yield* serverSettingsService.getSettings;
    if (!hasProjectSettingsOverrides(settings))
      return { settings, projectId: null as ProjectId | null };
    const threadProjectId =
      input.threadId === undefined
        ? null
        : yield* threads.getThreadShell(input.threadId).pipe(
            Effect.map((thread) => thread?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          );
    const projectId =
      threadProjectId ??
      input.projectId ??
      (yield* projects.findActiveByWorkspaceRoot(input.cwd).pipe(
        Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
        Effect.orElseSucceed(() => null),
      ));
    return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
  });
  // Hands the base T3 recorded for a branch to the host, whose own tools may keep it elsewhere.
  // Best-effort: nothing T3 does reads it back from there.
  const shareBranchBase = Effect.fn("GitManager.shareBranchBase")(function* (
    cwd: string,
    branch: string,
  ) {
    const baseBranch = yield* gitCore
      .readBranchBase(cwd, branch)
      .pipe(Effect.orElseSucceed(() => null));
    if (baseBranch === null) return;
    const provider = yield* sourceControlProvider(cwd).pipe(Effect.orElseSucceed(() => null));
    yield* provider?.recordBranchBase?.({ cwd, branch, baseBranch }) ?? Effect.void;
  });
  // Publishing a branch that tracks its base records that base first, even when the push then
  // fails, so the host hears of it after every successful push rather than the first attempt.
  const pushCurrentBranch = Effect.fn("GitManager.pushCurrentBranch")(function* (
    cwd: string,
    branch: string | null,
    expectedBranch?: string,
  ) {
    const result = yield* gitCore.pushCurrentBranch(cwd, branch, { expectedBranch });
    if (result.status === "pushed" && result.branch) {
      yield* shareBranchBase(cwd, result.branch);
    }
    return result;
  });
  /**
   * Before a push's first side effect: a caller that needs approval learns which hooks to ask
   * about. The driver reads them again as it starts the push, so this is only the early answer.
   */
  const requireApprovedPushHooks = Effect.fn("GitManager.requireApprovedPushHooks")(function* (
    cwd: string,
    branch: string,
  ) {
    const policy = yield* GitVcsDriver.RepositoryHooks;
    if (policy._tag !== "approved-push") return;
    const hooks = yield* gitCore.pushHooks(cwd).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "createPullRequest",
            cwd,
            detail: "Could not read the repository's push hooks. Nothing was pushed.",
            cause,
          }),
      ),
    );
    if (hooks !== null && hooks.digest !== policy.digest) {
      return yield* new GitPushHooksUnapprovedError({ branch, ...hooks });
    }
  });
  /** The driver's refusal to start a push whose hooks changed, as the caller's cue to ask again. */
  const pushHooksUnapproved = (branch: string, cause: GitCommandError) =>
    isPushHooksUnapproved(cause.cause)
      ? new GitPushHooksUnapprovedError({
          branch,
          files: cause.cause.files,
          commands: cause.cause.commands,
          digest: cause.cause.digest,
        })
      : undefined;
  const createPrNeedsPush = Effect.fn("GitManager.createPrNeedsPush")(function* (
    cwd: string,
    status: {
      readonly branch: string | null;
      readonly hasUpstream: boolean;
      readonly aheadCount: number;
    },
  ) {
    if (!status.branch) return false;
    if (!status.hasUpstream || status.aheadCount > 0) return true;
    // A current upstream says nothing about a separate push remote, which may lack HEAD.
    const target = yield* gitCore
      .resolvePushTarget(cwd, { branch: status.branch, hasUpstream: true })
      .pipe(Effect.orElseSucceed(() => null));
    return target?.viaPushRemote === true;
  });
  const readWorktreeCreationSettings = serverSettingsService.getSettings.pipe(
    Effect.map((settings) => ({
      worktreesDirectory: settings.worktreesDirectory,
    })),
    Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
  );
  const createWorktree: GitManager["Service"]["createWorktree"] = Effect.fn(
    "GitManager.createWorktree",
  )(function* (input, options) {
    const submodules =
      options?.submodules !== undefined
        ? options.submodules
        : yield* projectSettingsFor(input).pipe(
            Effect.map(({ settings }) => settings.worktreeSubmodules),
            Effect.orElseSucceed(() => null),
          );
    const result = yield* gitCore.createWorktree(input, {
      ...(yield* readWorktreeCreationSettings),
      ...options,
      submodules,
    });
    if (input.newRefName && input.baseRefName) {
      yield* shareBranchBase(input.cwd, input.newRefName);
    }
    return result;
  });

  const resolvePrBase = Effect.fn("resolvePrBase")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
  ) {
    const configuredRef = yield* gitCore.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`);
    if (configuredRef?.startsWith("refs/heads/") || configuredRef?.startsWith("refs/remotes/")) {
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configuredRef);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredRef };
    }

    const configured = yield* gitCore.readBranchBase(cwd, branch);
    if (configured) {
      const localRef = configured.startsWith("refs/") ? configured : `refs/heads/${configured}`;
      const localBranch = yield* gitCore.resolveBranchName(cwd, localRef);
      if (localBranch) {
        const shadowsRemote =
          configured.includes("/") &&
          !configured.startsWith("refs/") &&
          (yield* gitCore.resolveBranchName(cwd, `refs/remotes/${configured}`)) !== null;
        return {
          baseBranch: localBranch,
          baseRef: configured.startsWith("refs/") || shadowsRemote ? localRef : localBranch,
        };
      }
      if (configured.includes("/") && !configured.startsWith("refs/")) {
        const remoteRef = `refs/remotes/${configured}`;
        const remoteBranch = yield* gitCore.resolveBranchName(cwd, remoteRef);
        if (remoteBranch) return { baseBranch: remoteBranch, baseRef: remoteRef };
      }
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configured);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredBranch };
    }

    if (upstreamRef && !headContext.isCrossRepository) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return { baseBranch: upstreamBranch, baseRef: upstreamBranch };
      }
    }

    const defaultFromProvider = yield* sourceControlProvider(cwd).pipe(
      Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromProvider) {
      return { baseBranch: defaultFromProvider, baseRef: defaultFromProvider };
    }

    const defaultFromRemote = yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromRemote) {
      return { baseBranch: defaultFromRemote, baseRef: defaultFromRemote };
    }

    return { baseBranch: "main", baseRef: "main" };
  });

  const ensurePrHeadIsNotBase = Effect.fn("ensurePrHeadIsNotBase")(function* (
    cwd: string,
    status: { branch: string; upstreamRef: string | null; hasUpstream: boolean },
    changeRequestLabel: string,
    requestedBase: string | undefined,
  ) {
    const target = yield* gitCore.resolvePushTarget(cwd, status);
    if (!target) return;
    const headContext = yield* ops.resolveBranchHeadContext(cwd, {
      branch: status.branch,
      upstreamRef: `${target.remoteName}/${target.branchName}`,
      remoteName: target.remoteName,
    });
    if (headContext.isCrossRepository) return;
    const { baseBranch } = yield* resolvePrBase(
      cwd,
      status.branch,
      status.upstreamRef,
      headContext,
    );
    if (baseBranch !== target.branchName && requestedBase !== target.branchName) return;
    if (yield* ops.findOpenPr(cwd, headContext, undefined, requestedBase ?? baseBranch)) return;
    return yield* new GitManagerError({
      operation: "createPullRequest",
      cwd,
      detail: `${target.branchName} is the base branch. Check out a feature branch to create ${changeRequestLabel}.`,
    });
  });

  /** The worktree found for a named head can change branch before each read of its status. */
  const requireHeadBranch = Effect.fn("GitManager.requireHeadBranch")(function* (
    input: { readonly cwd: string; readonly headBranch?: string | undefined },
    branch: string | null,
  ) {
    if (input.headBranch === undefined || input.headBranch === branch) return;
    return yield* new GitManagerError({
      operation: "createPullRequest",
      cwd: input.cwd,
      detail: `${input.headBranch} is no longer checked out at ${input.cwd}. No pull request was opened. Try again.`,
    });
  });

  const openPrFromBranch = Effect.fn("openPrFromBranch")(function* <E>(
    cwd: string,
    fallbackBranch: string | null,
    pushRemoteRef: { readonly remoteName: string; readonly upstreamRef: string } | undefined,
    requestedBase: string | undefined,
    draft: boolean,
    content: (input: {
      readonly provider: SourceControlProvider.SourceControlProvider["Service"];
      readonly baseBranch: string;
      readonly baseRef: string;
      readonly headBranch: string;
    }) => Effect.Effect<{ readonly title: string; readonly body: string }, E>,
    expectedBranch?: string,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    // The caller just refreshed the upstream or pushed the branch.
    const details = yield* gitCore.statusDetailsRemote(cwd, {
      refreshUpstream: false,
      includeAheadOfDefault: false,
      requireUpstreamDivergence: true,
    });
    yield* requireHeadBranch({ cwd, headBranch: expectedBranch }, details.branch);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "createPullRequest",
        cwd,
        detail: "Cannot create a pull request from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitManagerError({
        operation: "createPullRequest",
        cwd,
        detail: "Current branch has not been pushed. Push before creating a PR.",
      });
    }

    // A configured push remote receives the commits while the branch keeps
    // tracking its upstream, so the PR head is the push remote's branch.
    const headContext = yield* ops.resolveBranchHeadContext(
      cwd,
      pushRemoteRef ? { branch, ...pushRemoteRef } : { branch, upstreamRef: details.upstreamRef },
    );

    const findExisting = (ownerHeadSelector?: string) =>
      ops.findOpenPr(cwd, headContext, ownerHeadSelector, requestedBase).pipe(
        Effect.map((existing) =>
          existing === null
            ? null
            : {
                status: "opened_existing" as const,
                url: existing.url,
                number: existing.number,
                headSha: existing.headSha ?? null,
                baseBranch: existing.baseRefName,
                headBranch: existing.headRefName,
                title: existing.title,
              },
        ),
      );
    // A separate push remote can leave the upstream behind. Without an explicit base,
    // an open PR into any base counts, even if the host would accept a second PR.
    const hasUnpushedCommits = !pushRemoteRef && details.aheadCount > 0;
    const createFirst =
      requestedBase !== undefined &&
      !hasUnpushedCommits &&
      provider.isDuplicateChangeRequestError !== undefined;
    if (!createFirst) {
      const existing = yield* findExisting();
      if (existing) return existing;
    }
    if (hasUnpushedCommits) {
      return yield* new GitManagerError({
        operation: "createPullRequest",
        cwd,
        detail: `The branch has ${details.aheadCount} unpushed commit${details.aheadCount === 1 ? "" : "s"}. Push before opening the PR.`,
      });
    }
    const { baseBranch, baseRef } =
      requestedBase === undefined
        ? yield* resolvePrBase(cwd, branch, details.upstreamRef, headContext)
        : { baseBranch: requestedBase, baseRef: requestedBase };
    const generated = yield* content({
      provider,
      baseBranch,
      baseRef,
      headBranch: headContext.headBranch,
    });
    const bodyFile = path.join(
      tempDir,
      `hobotnica-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "createPullRequest",
            cwd,
            detail: "Failed to write pull request body temp file.",
            cause,
          }),
      ),
    );
    const response = yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        ...(provider.kind === "gitlab" &&
        headContext.isCrossRepository &&
        headContext.headRepositoryNameWithOwner
          ? {
              source: {
                repository: headContext.headRepositoryNameWithOwner,
                refName: headContext.headBranch,
              },
            }
          : {}),
        title: generated.title,
        bodyFile,
        ...(draft ? { draft: true } : {}),
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)), Effect.result);
    if (Result.isFailure(response)) {
      if (createFirst && provider.isDuplicateChangeRequestError?.(response.failure)) {
        // Forks with the same head name can fill the host's entire first page.
        const existing = yield* findExisting(
          headContext.headRepositoryOwnerLogin
            ? `${headContext.headRepositoryOwnerLogin}:${headContext.headBranch}`
            : undefined,
        ).pipe(Effect.orElseSucceed(() => null));
        if (existing) return existing;
      }
      return yield* response.failure;
    }
    const creation = response.success;

    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created =
      creation && "baseRefName" in creation && creation.headSha
        ? creation
        : yield* ops.findOpenPr(cwd, headContext, undefined, baseBranch).pipe(
            Effect.catch((error) =>
              Effect.logWarning("GitManager.runPrStep lookup after create failed", {
                provider: provider.kind,
                errorTag: error._tag,
              }).pipe(Effect.as(null)),
            ),
          );
    return {
      status: "created" as const,
      ...createdHead(creation, created),
      baseBranch: created?.baseRefName ?? baseBranch,
      headBranch: created?.headRefName ?? headContext.headBranch,
      title: created?.title ?? generated.title,
    };
  });

  // No supported host opens private change requests, so the request is refused before any push.
  const refusePrivatePullRequest = Effect.fn("GitManager.refusePrivatePullRequest")(function* (
    cwd: string,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const definition = sourceControlDefinitions.get(provider.kind);
    return yield* new GitManagerError({
      operation: "createPullRequest",
      cwd,
      detail: `${definition.label} has no private ${definition.changeRequest.plural}. Nothing was pushed. Leave out private to open a public one.`,
    });
  });

  const pushAndOpenPullRequest = Effect.fn("GitManager.pushAndOpenPullRequest")(function* (
    input: Parameters<GitManager["Service"]["createPullRequest"]>[0],
  ) {
    const status = yield* gitCore.statusDetailsRemote(input.cwd, {
      includeAheadOfDefault: false,
      requireUpstreamDivergence: true,
    });
    yield* requireHeadBranch(input, status.branch);
    const needsPush = yield* createPrNeedsPush(input.cwd, status);
    if (needsPush && status.branch) {
      yield* ensurePrHeadIsNotBase(
        input.cwd,
        { ...status, branch: status.branch },
        (yield* changeRequestTermsFor(input.cwd)).shortLabelWithArticle,
        input.baseBranch,
      );
      yield* requireApprovedPushHooks(input.cwd, status.branch);
    }
    const push = needsPush
      ? yield* pushCurrentBranch(input.cwd, status.branch, input.headBranch).pipe(
          Effect.mapError(
            (cause) =>
              pushHooksUnapproved(status.branch ?? "HEAD", cause) ??
              new GitManagerError({
                operation: "createPullRequest",
                cwd: input.cwd,
                detail: `Could not push ${status.branch}: ${cause.detail}${cause.reason === undefined ? "" : ` (${cause.reason})`}`,
                cause,
              }),
          ),
        )
      : null;
    const result = yield* Effect.gen(function* () {
      // Publishing records the upstream, which the PR step needs to find the head branch.
      if (!status.hasUpstream && push?.status === "pushed" && push.setUpstream === false) {
        return yield* new GitManagerError({
          operation: "createPullRequest",
          cwd: input.cwd,
          detail: `Pushed ${status.branch} to ${push.upstreamBranch}, but could not record it as the branch's upstream. Set the upstream, then try again.`,
        });
      }
      return yield* openPrFromBranch(
        input.cwd,
        null,
        push && "pushRemote" in push && push.pushRemote && push.upstreamBranch
          ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
          : undefined,
        input.baseBranch,
        input.draft === true,
        () => Effect.succeed({ title: input.title, body: input.body }),
        input.headBranch,
      );
    }).pipe(
      Effect.mapError((cause) => {
        if (!status.branch || (push === null && !status.hasUpstream)) return cause;
        return new GitPullRequestNotOpenedError({
          cwd: input.cwd,
          branch: push?.status === "pushed" && push.branch ? push.branch : status.branch,
          push:
            push?.status === "pushed" ? "pushed" : push === null ? "not_needed" : "already_pushed",
          pushedTo: push?.status === "pushed" ? push.upstreamBranch : undefined,
          cause,
        });
      }),
      // A push changes the ahead count, and a new PR changes the branch's PR lookup, so
      // both leave cached status stale whatever the PR step does next.
      Effect.onExit((exit) =>
        push?.status === "pushed" || (Exit.isSuccess(exit) && exit.value.status === "created")
          ? ops.invalidateStatus(input.cwd)
          : Effect.void,
      ),
    );
    return result;
  });

  const worktreeOfBranch = Effect.fn("GitManager.worktreeOfBranch")(function* (
    cwd: string,
    branch: string,
  ) {
    const fail = (detail: string) =>
      new GitManagerError({ operation: "createPullRequest", cwd, detail });
    const refName = `refs/heads/${branch}`;
    const listed = yield* gitCore.execute({
      operation: "GitManager.worktreeOfBranch",
      cwd,
      args: ["for-each-ref", "--format=%(refname)%00%(worktreepath)%00", refName],
    });
    // The pattern also matches refs under `<branch>/`, and a path may hold a newline.
    const fields = listed.stdout.split("\0").map((field) => field.replace(/^\n/, ""));
    const index = fields.findIndex((field, at) => at % 2 === 0 && field === refName);
    if (index === -1) {
      return yield* fail(`This repository has no local branch ${branch}. Nothing was pushed.`);
    }
    const worktree = fields[index + 1] ?? "";
    if (worktree === "") {
      return yield* fail(
        `${branch} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
      );
    }
    // Git keeps the path of a worktree that was moved by hand, and anything may be there now.
    const commonDir = Effect.fn("GitManager.worktreeOfBranch.commonDir")(
      function* (checkout: string) {
        const result = yield* gitCore.execute({
          operation: "GitManager.worktreeOfBranch.commonDir",
          cwd: checkout,
          args: ["rev-parse", "--git-common-dir"],
        });
        // Without --path-format, which Git before 2.31 lacks: absolute, or from the physical
        // `checkout`, so a symlinked subdirectory resolves `..` the way Git did.
        return yield* fileSystem.realPath(
          path.resolve(yield* fileSystem.realPath(checkout), result.stdout.replace(/\n$/, "")),
        );
      },
      Effect.orElseSucceed(() => null),
    );
    const own = yield* commonDir(cwd);
    if (own === null || own !== (yield* commonDir(worktree))) {
      return yield* fail(
        `${worktree}, where Git lists ${branch}, is not a worktree of this repository now. Nothing was pushed. Run git worktree repair or prune, then try again.`,
      );
    }
    return worktree;
  });

  const createPullRequest: GitManager["Service"]["createPullRequest"] = Effect.fn(
    "GitManager.createPullRequest",
  )(
    function* (request) {
      const input =
        request.headBranch === undefined
          ? request
          : { ...request, cwd: yield* worktreeOfBranch(request.cwd, request.headBranch) };
      const opening =
        input.private === true
          ? refusePrivatePullRequest(input.cwd)
          : pushAndOpenPullRequest(input);
      const result = yield* input.pushHooks === undefined
        ? opening
        : opening.pipe(
            Effect.provideService(
              GitVcsDriver.RepositoryHooks,
              input.pushHooks === "off"
                ? { _tag: "none" }
                : { _tag: "approved-push", digest: input.pushHooks.approvedDigest },
            ),
          );
      if (input.draft !== true) return result;
      const notDrafted = yield* draftOpened(input, result);
      return notDrafted === undefined ? result : { ...result, notDrafted };
    },
    Effect.provideService(SourceControlRateLimit.Interactive, true),
  );

  const draftOpened = Effect.fn("GitManager.draftOpened")(
    function* (
      input: { readonly cwd: string; readonly projectId: ProjectId },
      result: GitCreatePullRequestResult,
    ) {
      if (
        result.status === "created" &&
        (yield* sourceControlProvider(input.cwd)).createsDraftChangeRequests === true
      )
        return undefined;
      const project = yield* projects.getShell(input.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const key = createdPullRequestKey({ pr: result }, project?.repositoryIdentity);
      if (key === null) return "The host does not list it yet.";
      const ref = { projectId: input.projectId, ...key };
      const isDraft =
        result.status === "opened_existing" &&
        (yield* pullRequests.summary({ ...ref, allowStale: false })).isDraft;
      if (!isDraft) yield* pullRequests.runAction({ ...ref, action: "draft" });
      return undefined;
    },
    (effect) => effect.pipe(Effect.catch((cause) => Effect.succeed(cause.message))),
  );

  const checkedOutPullRequestKey = (branch: string) => `branch.${branch}.t3-pull-request`;

  const checkedOutPullRequest: GitManager["Service"]["checkedOutPullRequest"] = Effect.fn(
    "checkedOutPullRequest",
  )(function* ({ cwd, branch, url }) {
    const checkedOutUrl = yield* gitCore
      .readConfigValue(cwd, checkedOutPullRequestKey(branch))
      .pipe(Effect.orElseSucceed(() => null));
    return checkedOutUrl === url;
  });
  return { createWorktree, createPullRequest, checkedOutPullRequest } satisfies Pick<
    GitManagerOps,
    "createWorktree" | "createPullRequest" | "checkedOutPullRequest"
  >;
}
