import { KnownWorkflowRuns } from "./gitHubConditionalChecks.ts";
import * as Effect from "effect/Effect";
import { GraphQLClient } from "effect/graphql";
import * as Schema from "effect/Schema";
import {
  decodeWorkflowRunsJson,
  decodeUnfinishedWorkflowRunsJson,
  toPullRequestHeads,
  type GitHubWorkflowRunPage,
  type GitHubPullRequestHead,
  type GitHubWorkflowRunApproval,
} from "./gitHubPullRequestJson.ts";
import {
  gitHubActionsJobId,
  tailLogLines,
  type ProviderCheckReference,
} from "@hobotnica/source-control-core/server/PullRequestProvider";

import {
  GitHubWorkflowApprovalRefusedError,
  type GitHubPullRequestApiError,
  type GitHubPullRequestReadError,
} from "./gitHubPullRequestApiErrors.ts";
import type { GitHubPullRequestApi } from "./GitHubPullRequestApi.ts";
import type { ApiContext } from "./gitHubPullRequestApiContext.ts";
import { parseRepositorySelector } from "./gitHubJsonHelpers.ts";

const CHECK_LOG_MAX_BYTES = 1024 * 1024;
const NOT_A_JOB = "This check is not a GitHub Actions job, so GitHub cannot re-run it.";
const decodeActionsJob = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ run_id: Schema.Number })),
);
const decodeRunJobs = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      total_count: Schema.Number,
      jobs: Schema.Array(
        Schema.Struct({ id: Schema.Number, conclusion: Schema.NullOr(Schema.String) }),
      ),
    }),
  ),
);
const decodeCheckRun = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      output: Schema.optional(
        Schema.Struct({
          title: Schema.optional(Schema.NullOr(Schema.String)),
          summary: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);
const decodeCheckRunAnnotations = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        annotation_level: Schema.optional(Schema.NullOr(Schema.String)),
        path: Schema.optionalKey(Schema.String),
        start_line: Schema.optionalKey(Schema.Int),
        message: Schema.String,
      }),
    ),
  ),
);
function failedGitHubLogSteps(text: string): string {
  const failed: Array<string> = [];
  let lines: Array<string> = [];
  let hasError = false;
  for (const line of text.split("\n")) {
    if (/##\[group\](?:Run |Run$)/u.test(line)) {
      if (hasError) failed.push(lines.join("\n"));
      lines = [];
      hasError = false;
    }
    lines.push(line);
    hasError ||= /##\[error\]|Process completed with exit code [1-9]/iu.test(line);
  }
  if (hasError) failed.push(lines.join("\n"));
  return failed.join("\n");
}

// Actions writes the time before each line of a job log; tools colour or link their output.
const LOG_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z /u;
const ANSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/gu;
// GitHubRest decodes with ignoreBOM, so the download keeps the BOM GitHub writes first.
function readableJobLog(text: string): string {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return body
    .replace(ANSI_SEQUENCE, "")
    .split("\n")
    .map((line) => line.replace(LOG_STAMP, ""))
    .join("\n");
}

const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
const ONE_JOB_AT_A_TIME =
  "GitHub re-runs one job of a run at a time. Re-run this one after the other finishes.";

interface LocatedCheckJob {
  readonly check: ProviderCheckReference;
  readonly jobId: string | null;
  readonly runId: number | null;
  readonly detail: string | null;
}

export function makeCheckRuns(context: ApiContext) {
  const { api, client, graphql, readError, readPages, restRead, revalidatedRestRead } = context;
  const workflowApprovalLimit = 1_000;
  const workflowApprovalReadError = (cwd: string, cause: unknown) =>
    readError(cwd, "listWorkflowRunsRequiringApproval", cause);

  const listHeadsByBranch = Effect.fn("GitHubPullRequestApi.listHeadsByBranch")(function* (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly host: string;
    readonly headBranch: string;
  }) {
    const { owner, name } = parseRepositorySelector(input.repository);
    const countHeads = (pages: ReadonlyArray<{ readonly heads: ReadonlyArray<unknown> }>) =>
      pages.reduce((total, page) => total + page.heads.length, 0);
    const target = {
      ...input,
      operation: "listWorkflowRunsRequiringApproval",
      allowReserve: true,
    };
    const { pages, truncated } = yield* readPages(
      GraphQLClient.pages(client.PullRequestHeads, {
        variables: { owner, name, head: input.headBranch },
        connection: (result) => {
          const page = toPullRequestHeads(result);
          return {
            ...page,
            pageInfo: { hasNextPage: page.nextCursor !== null, endCursor: page.nextCursor },
          };
        },
      }),
      {
        ...target,
        hasNextPage: (page) => page.nextCursor !== null,
        until: (pages) => countHeads(pages) > workflowApprovalLimit,
      },
    ).pipe(graphql(target));
    return { heads: pages.flatMap((page) => page.heads), truncated };
  });

  const listActionRequiredRuns = Effect.fn("GitHubPullRequestApi.listActionRequiredRuns")(
    function* (input: {
      readonly cwd: string;
      readonly repository: string;
      readonly host: string;
      readonly headSha: string;
      readonly headBranch: string;
    }) {
      const known = yield* KnownWorkflowRuns;
      if (known !== null && known.headSha === input.headSha) {
        return known.runs.flatMap((run) =>
          // Maintainer-gated runs can report completed/action_required.
          (run.conclusion === "action_required" || run.status === "action_required") &&
          run.head_branch === input.headBranch
            ? [
                {
                  pullRequestNumbers: run.pull_requests?.map((pr) => pr.number) ?? [],
                  id: run.id,
                  name: run.name?.trim() || `Workflow run ${run.id}`,
                  url: run.html_url?.trim() || null,
                },
              ]
            : [],
        );
      }
      const { owner, name } = parseRepositorySelector(input.repository);
      const runs: GitHubWorkflowRunApproval[] = [];
      for (let page = 1; runs.length <= workflowApprovalLimit; page++) {
        const read: GitHubWorkflowRunPage = yield* restRead({
          cwd: input.cwd,
          host: input.host,
          operation: "listWorkflowRunsRequiringApproval",
          path: `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&branch=${encodeURIComponent(input.headBranch)}&event=pull_request&status=action_required&per_page=100&page=${page}`,
          decode: decodeWorkflowRunsJson,
        }).pipe(Effect.mapError((error) => workflowApprovalReadError(input.cwd, error)));
        runs.push(...read.runs);
        if (read.rawCount < 100) break;
      }
      return runs;
    },
  );

  const listWorkflowRunsRequiringApproval: GitHubPullRequestApi["Service"]["listWorkflowRunsRequiringApproval"] =
    (input) =>
      Effect.all(
        [
          listHeadsByBranch(input).pipe(
            Effect.flatMap(
              ({
                heads,
                truncated,
              }): Effect.Effect<
                GitHubPullRequestHead,
                GitHubPullRequestReadError | GitHubWorkflowApprovalRefusedError
              > => {
                const exactHeads = heads.filter(
                  (pullRequest) =>
                    pullRequest.headSha === input.headSha &&
                    pullRequest.isCrossRepository === input.isCrossRepository &&
                    pullRequest.headRepositoryOwner?.toLowerCase() ===
                      input.headRepositoryOwner.toLowerCase(),
                );
                if (truncated || heads.length > workflowApprovalLimit) {
                  return Effect.fail(
                    new GitHubWorkflowApprovalRefusedError({
                      cwd: input.cwd,
                      number: input.number,
                      reason: "head-list-truncated",
                      observedCount: heads.length,
                      limit: workflowApprovalLimit,
                    }),
                  );
                }
                if (exactHeads.length !== 1 || exactHeads[0]?.number !== input.number) {
                  return Effect.fail(
                    new GitHubWorkflowApprovalRefusedError({
                      cwd: input.cwd,
                      number: input.number,
                      reason: "head-not-unique",
                      observedCount: exactHeads.length,
                      limit: workflowApprovalLimit,
                    }),
                  );
                }
                return Effect.succeed(exactHeads[0]);
              },
            ),
          ),
          listActionRequiredRuns(input).pipe(
            Effect.filterOrFail(
              (runs) => !(runs.length > workflowApprovalLimit),
              (runs) =>
                new GitHubWorkflowApprovalRefusedError({
                  cwd: input.cwd,
                  number: input.number,
                  reason: "run-list-truncated",
                  observedCount: runs.length,
                  limit: workflowApprovalLimit,
                }),
            ),
          ),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.flatMap(([, runs]) =>
          !input.isCrossRepository && runs.some((run) => run.pullRequestNumbers.length === 0)
            ? Effect.fail(
                workflowApprovalReadError(
                  input.cwd,
                  new Error("GitHub omitted workflow run pull-request associations."),
                ),
              )
            : Effect.succeed(
                runs.filter((run) =>
                  run.pullRequestNumbers.length === 0
                    ? input.isCrossRepository
                    : run.pullRequestNumbers.includes(input.number),
                ),
              ),
        ),
      );

  return {
    listWorkflowRunsRequiringApproval,
    listUnfinishedWorkflowRuns: Effect.fn("GitHubPullRequestApi.listUnfinishedWorkflowRuns")(
      function* (input) {
        const { owner, name } = parseRepositorySelector(input.repository);
        const operation = "listUnfinishedWorkflowRuns";
        const runs: GitHubWorkflowRunApproval[] = [];
        const seen = new Set<number>();
        let total: number | undefined;
        // GitHub caps filtered Actions searches at 1,000 results. Count raw rows before filtering.
        for (let page = 1; page <= 10; page++) {
          const read = yield* revalidatedRestRead({
            cwd: input.cwd,
            host: input.host,
            operation,
            path: `repos/${owner}/${name}/actions/runs?head_sha=${encodeURIComponent(input.headSha)}&per_page=100${page === 1 ? "" : `&page=${page}`}`,
            decode: decodeUnfinishedWorkflowRunsJson,
          });
          if (page === 1) total = read.totalCount;
          if (read.totalCount !== total || (total ?? 0) > 1_000 || read.rawCount > 100) break;
          const before = seen.size;
          for (const id of read.ids) seen.add(id);
          if (seen.size !== before + read.rawCount) break;
          runs.push(...read.runs);
          if (total !== undefined ? seen.size === total : read.rawCount < 100) return runs;
          if (read.rawCount !== 100) break;
        }
        return yield* readError(
          input.cwd,
          operation,
          new Error("Incomplete GitHub workflow run list."),
        );
      },
    ),
    readCheckLogs: Effect.fn("GitHubPullRequestApi.readCheckLogs")(function* (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const readCheckRun = <A, E>(path: string, decode: (body: string) => Effect.Effect<A, E>) =>
        api
          .rest({ host: input.host, operation: "readCheckRun", path })
          .pipe(Effect.flatMap((response) => decode(response.body)));
      const needle = input.filter?.toLowerCase();
      return yield* Effect.forEach(
        input.checks,
        (check) =>
          Effect.gen(function* () {
            const { name: checkName, url } = check;
            const identity = { name: checkName, url };
            const jobId = gitHubActionsJobId(url);
            const id = check.checkRunId ?? jobId;
            const annotations =
              id === null || !/^\d+$/.test(id)
                ? []
                : yield* api
                    .rest({
                      host: input.host,
                      operation: "readCheckAnnotations",
                      path: `repos/${owner}/${name}/check-runs/${id}/annotations?per_page=20`,
                      maxResponseBytes: 128 * 1024,
                      timeout: "5 seconds",
                    })
                    .pipe(
                      Effect.flatMap(({ body }) => decodeCheckRunAnnotations(body)),
                      Effect.map((values) =>
                        values.slice(0, 20).map((annotation) => ({
                          path: annotation.path?.slice(0, 1024) ?? null,
                          line: annotation.start_line ?? null,
                          level: annotation.annotation_level ?? null,
                          message: Array.from(annotation.message).slice(0, 600).join(""),
                        })),
                      ),
                      Effect.orElseSucceed(() => []),
                    );
            if (jobId === null)
              return {
                ...identity,
                annotations,
                log: null,
                truncated: false,
                detail: "This check is not a GitHub Actions job, so GitHub holds no log for it.",
              };
            return yield* api
              .rest({
                host: input.host,
                operation: "readCheckLog",
                path: `repos/${owner}/${name}/actions/jobs/${jobId}/logs`,
                maxResponseBytes: CHECK_LOG_MAX_BYTES,
                timeout: "60 seconds",
                logDownloadDeadline: "45 seconds",
              })
              .pipe(
                Effect.map((response) => {
                  const whole = readableJobLog(response.body);
                  const failedSteps =
                    input.failedStepOnly === true ? failedGitHubLogSteps(whole) : null;
                  const fellBack =
                    failedSteps !== null && failedSteps.trim() === "" && whole.trim() !== "";
                  const text = fellBack ? whole : (failedSteps ?? whole);
                  const filtered =
                    needle === undefined
                      ? text
                      : text
                          .split("\n")
                          .filter((line) => line.toLowerCase().includes(needle))
                          .join("\n");
                  const tail = tailLogLines(filtered, input.tailLines);
                  const downloadMessage =
                    response.logTruncation === "deadline"
                      ? "The download deadline elapsed; this is the latest output received."
                      : response.truncated
                        ? "Earlier log output exceeded the download buffer."
                        : null;
                  return {
                    ...identity,
                    annotations,
                    log: tail.log,
                    truncated: tail.truncated || response.truncated,
                    detail:
                      fellBack && downloadMessage !== null
                        ? `${downloadMessage} No step reports a failure, so this is the job's whole log.`
                        : fellBack
                          ? "No step reports a failure, so this is the job's whole log."
                          : downloadMessage,
                  };
                }),
                Effect.catchTags({
                  GitHubApiNotFoundError: (error) => missingLog(jobId, error.message),
                  GitHubApiResponseError: (error) => missingLog(jobId, error.message),
                }),
              );
            function missingLog(jobId: string, fallback: string) {
              return readCheckRun(
                `repos/${owner}/${name}/check-runs/${jobId}`,
                decodeCheckRun,
              ).pipe(
                Effect.map((run) =>
                  [
                    `GitHub returned no log for this job${run.conclusion ? `; it concluded ${run.conclusion}` : ""}.`,
                    run.output?.title,
                    run.output?.summary,
                    ...annotations.map(
                      (annotation) =>
                        `${annotation.level ? annotation.level + ": " : ""}${annotation.message}`,
                    ),
                  ]
                    .filter((line) => typeof line === "string" && line.trim() !== "")
                    .join("\n"),
                ),
                Effect.orElseSucceed(() => fallback),
                Effect.map((detail) => ({
                  ...identity,
                  annotations,
                  log: null,
                  truncated: false,
                  detail,
                })),
              );
            }
          }),
        { concurrency: 4 },
      );
    }),

    rerunChecks: Effect.fn("GitHubPullRequestApi.rerunChecks")(function* (input) {
      const { owner, name } = parseRepositorySelector(input.repository);
      const root = `repos/${owner}/${name}/actions`;
      const located = yield* Effect.forEach(
        input.checks,
        (check): Effect.Effect<LocatedCheckJob, GitHubPullRequestApiError> => {
          const jobId = gitHubActionsJobId(check.url);
          if (jobId === null)
            return Effect.succeed({ check, jobId, runId: null, detail: NOT_A_JOB });
          return api
            .rest({ host: input.host, operation: "readCheckJob", path: `${root}/jobs/${jobId}` })
            .pipe(
              Effect.flatMap((response) => decodeActionsJob(response.body)),
              Effect.map((job) => ({ check, jobId, runId: job.run_id, detail: null })),
              Effect.catchTags({
                GitHubApiNotFoundError: (error) =>
                  Effect.succeed({ check, jobId, runId: null, detail: error.message }),
                GitHubApiResponseError: (error) =>
                  Effect.succeed({ check, jobId, runId: null, detail: error.message }),
                SchemaError: () => Effect.succeed({ check, jobId, runId: null, detail: NOT_A_JOB }),
              }),
            );
        },
        { concurrency: 4 },
      );
      // GitHub refuses a second job re-run while the run re-runs, so a run's jobs go together.
      const byRun = new Map<number, Array<LocatedCheckJob>>();
      for (const entry of located) {
        if (entry.runId === null) continue;
        byRun.set(entry.runId, [...(byRun.get(entry.runId) ?? []), entry]);
      }
      const post = (path: string) =>
        api.rest({ host: input.host, operation: "rerunChecks", method: "POST", path }).pipe(
          Effect.as<string | null>(null),
          Effect.catchTags({
            GitHubApiNotFoundError: (error) => Effect.succeed(error.message),
            GitHubApiResponseError: (error) => Effect.succeed(error.message),
          }),
        );
      const failedJobsOf = (runId: number) =>
        api
          .rest({
            host: input.host,
            operation: "readRunJobs",
            path: `${root}/runs/${runId}/jobs?filter=latest&per_page=100`,
          })
          .pipe(
            Effect.flatMap((response) => decodeRunJobs(response.body)),
            // Jobs past the first page are unseen, so such a run counts as unknown.
            Effect.map(({ total_count, jobs }) =>
              total_count > jobs.length
                ? new Set<string>()
                : new Set(
                    jobs
                      .filter((job) => FAILED_CONCLUSIONS.has(job.conclusion ?? ""))
                      .map((job) => String(job.id)),
                  ),
            ),
            Effect.catchTags({
              GitHubApiNotFoundError: () => Effect.succeed(new Set<string>()),
              GitHubApiResponseError: () => Effect.succeed(new Set<string>()),
              SchemaError: () => Effect.succeed(new Set<string>()),
            }),
          );
      const outcomes = new Map<string | null, string | null>();
      yield* Effect.forEach(
        byRun,
        ([runId, jobs]) =>
          Effect.gen(function* () {
            const [first, ...rest] = jobs;
            if (first === undefined) return;
            if (rest.length > 0) {
              // Re-running a run's failed jobs fits only when they are exactly the selection.
              const failed = yield* failedJobsOf(runId);
              if (failed.size === jobs.length && jobs.every((job) => failed.has(job.jobId ?? ""))) {
                const detail = yield* post(`${root}/runs/${runId}/rerun-failed-jobs`);
                for (const job of jobs) outcomes.set(job.jobId, detail);
                return;
              }
            }
            outcomes.set(first.jobId, yield* post(`${root}/jobs/${first.jobId}/rerun`));
            for (const job of rest) outcomes.set(job.jobId, ONE_JOB_AT_A_TIME);
          }),
        { concurrency: 2, discard: true },
      );
      return located.map(({ check, jobId, runId, detail }) => {
        const outcome = runId === null ? detail : (outcomes.get(jobId) ?? null);
        return { name: check.name, rerun: runId !== null && outcome === null, detail: outcome };
      });
    }),
  } satisfies Partial<GitHubPullRequestApi["Service"]>;
}
