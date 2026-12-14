import { splitsSurrogatePair } from "@hobotnica/shared/assistantCitations";
import * as Effect from "effect/Effect";
import {
  PullRequestOperationError,
  type PullRequestCheck,
  type PullRequestRef,
} from "@hobotnica/contracts";

import type { ProviderCheckLog } from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import type { PullRequestService } from "./PullRequestService.ts";
import type { makePullRequestCache } from "./PullRequestCache.ts";
import type { ProjectResolver, SupportedProject } from "./PullRequestProjectResolver.ts";
import type { ToPullRequestError } from "./PullRequestErrors.ts";

type PullRequestCacheApi = Effect.Success<ReturnType<typeof makePullRequestCache>>;

/** Caps the logs that have text at `totalChars` together, keeping each cut log's tail. */
function capLogTails(
  logs: ReadonlyArray<ProviderCheckLog>,
  totalChars: number,
): ReadonlyArray<ProviderCheckLog> {
  const withText = logs.filter(
    (log): log is ProviderCheckLog & { readonly log: string } =>
      log.log !== null && log.log.length > 0,
  );
  if (withText.length === 0) return logs;
  // Smallest first, so a log under its share leaves what it did not need to the longer ones.
  const shares = new Map<ProviderCheckLog, number>();
  let left = totalChars;
  for (const [index, log] of withText.toSorted((a, b) => a.log.length - b.log.length).entries()) {
    const share = Math.floor(left / (withText.length - index));
    shares.set(log, share);
    left -= Math.min(log.log.length, share);
  }
  return logs.map((log) => {
    const share = shares.get(log);
    if (share === undefined || log.log === null || log.log.length <= share) return log;
    const firstBreak = log.log.indexOf("\n");
    const firstLine = firstBreak === -1 ? "" : log.log.slice(0, firstBreak);
    // A step's lines are introduced by its `##[group]` line, which names them: it keeps its room.
    const keepsFirstLine = firstLine.startsWith("##[group]") && firstLine.length + 1 < share;
    const start = log.log.length - (keepsFirstLine ? share - firstLine.length - 1 : share);
    const from = splitsSurrogatePair(log.log, start) ? start + 1 : start;
    let tail = log.log.slice(from);
    const lineBreak = tail.indexOf("\n");
    // A leading partial line goes only when it is the smaller part: a long error line stays.
    if (log.log[from - 1] !== "\n" && lineBreak !== -1 && lineBreak < tail.length / 2)
      tail = tail.slice(lineBreak + 1);
    const cut = `Kept the ${keepsFirstLine ? "first line and the " : ""}last ${tail.length} of ${log.log.length} characters, so the logs of all checks together stay within ${totalChars} characters.`;
    return {
      ...log,
      log: keepsFirstLine ? `${firstLine}\n${tail}` : tail,
      truncated: true,
      detail: log.detail === null ? cut : `${log.detail} ${cut}`,
    };
  });
}

export const makePullRequestChecks = Effect.fn("PullRequestService.makeChecks")(function* (
  deps: Pick<ProjectResolver, "requireProject" | "canonicalRef"> &
    Pick<PullRequestCacheApi, "refScope" | "publishMutation"> & {
      readonly toPullRequestError: ToPullRequestError;
    },
) {
  const { requireProject, canonicalRef, refScope, publishMutation, toPullRequestError } = deps;
  const readCache = yield* PullRequestReadCache.PullRequestReadCache;

  const loadChecks = Effect.fn("PullRequestService.loadChecks")(function* (
    project: SupportedProject,
    input: PullRequestRef,
    operation: string,
  ) {
    const ref = {
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      number: input.number,
    };
    const { checks } = yield* (
      project.api.getChangeRequestChecks === undefined
        ? project.api.getChangeRequest(ref)
        : project.api.getChangeRequestChecks(ref)
    ).pipe(Effect.mapError(toPullRequestError(operation)));
    return checks;
  });
  const checkFailed = (check: PullRequestCheck) =>
    check.status === "failure" || check.status === "cancelled";
  /** No name picks the failed checks; a name matches as a substring, exact matches first. */
  const checksNamed = Effect.fn("PullRequestService.checksNamed")(function* (
    project: SupportedProject,
    input: PullRequestRef & { readonly check?: string },
    operation: string,
  ) {
    const all = yield* loadChecks(project, input, operation);
    const needle = input.check?.trim().toLowerCase();
    if (needle === undefined) return { checks: all.filter(checkFailed), exact: 0 };
    const checks = all
      .filter((check) => check.name.toLowerCase().includes(needle))
      .toSorted(
        (left, right) =>
          Number(right.name.toLowerCase() === needle) - Number(left.name.toLowerCase() === needle),
      );
    if (checks.length === 0)
      return yield* new PullRequestOperationError({
        operation,
        detail: `No check matches ${input.check}. Checks: ${all.map(({ name }) => name).join(", ") || "none"}.`,
      });
    return {
      checks,
      exact: checks.filter((check) => check.name.toLowerCase() === needle).length,
    };
  });

  const DEFAULT_CHECK_LOGS = 5;
  const DEFAULT_FAILED_STEP_TAIL_LINES = 80;
  const DEFAULT_TAIL_LINES = 200;
  const CHECK_LOG_TOTAL_CHARS = 16_000;
  const checkLogs: PullRequestService["Service"]["checkLogs"] = Effect.fn(
    "PullRequestService.checkLogs",
  )(function* (input) {
    const project = yield* requireProject(input);
    const read = project.api.getCheckLogs;
    if (read === undefined) {
      return yield* new PullRequestOperationError({
        operation: "checkLogs",
        detail: "This host cannot read check logs.",
      });
    }
    const { checks } = yield* checksNamed(project, input, "checkLogs");
    if (checks.length === 0) return [];
    // Many failing checks would flood the agent's context; the rest stay a name away.
    const shown = checks.slice(0, DEFAULT_CHECK_LOGS);
    const rest = checks.slice(DEFAULT_CHECK_LOGS);
    // A failed check defaults to its failed step; a passing one has none, so it reads its tail.
    const stepOnly = (check: PullRequestCheck) => input.failedStepOnly ?? checkFailed(check);
    const readLogs = (group: ReadonlyArray<PullRequestCheck>, failedStepOnly: boolean) =>
      group.length === 0
        ? Effect.succeed([])
        : read({
            cwd: project.project.workspaceRoot,
            repository: project.repository,
            host: project.host,
            checks: group.map(({ name, url, checkRunId }) => ({
              name,
              url,
              ...(checkRunId === undefined ? {} : { checkRunId }),
            })),
            tailLines:
              input.tailLines ??
              (failedStepOnly ? DEFAULT_FAILED_STEP_TAIL_LINES : DEFAULT_TAIL_LINES),
            ...(input.filter === undefined ? {} : { filter: input.filter }),
            ...(failedStepOnly ? { failedStepOnly } : {}),
          });
    const [stepLogs, fullLogs] = yield* Effect.all([
      readLogs(shown.filter(stepOnly), true),
      readLogs(
        shown.filter((check) => !stepOnly(check)),
        false,
      ),
    ]).pipe(Effect.mapError(toPullRequestError("checkLogs")));
    // The host answers each group in order; put the answers back in the checks' order.
    const stepAnswers = stepLogs.values();
    const fullAnswers = fullLogs.values();
    const logs = capLogTails(
      shown.flatMap((check) => {
        const answer = (stepOnly(check) ? stepAnswers : fullAnswers).next();
        return answer.done === true ? [] : [answer.value];
      }),
      CHECK_LOG_TOTAL_CHARS,
    );
    return [
      ...logs,
      ...rest.map(({ name, url, checkRunId }) => ({
        name,
        url,
        ...(checkRunId === undefined ? {} : { checkRunId }),
        log: null,
        truncated: false,
        detail: "Not read, to keep the reply short. Ask for this check by name.",
      })),
    ];
  });

  const rerunChecks: PullRequestService["Service"]["rerunChecks"] = Effect.fn(
    "PullRequestService.rerunChecks",
  )(function* (input) {
    const project = yield* requireProject(input);
    const rerun = project.api.rerunChecks;
    if (rerun === undefined) {
      return yield* new PullRequestOperationError({
        operation: "rerunChecks",
        detail: "This host cannot re-run checks.",
      });
    }
    const named = yield* checksNamed(project, input, "rerunChecks");
    if (input.check !== undefined && named.exact === 0 && named.checks.length > 1) {
      return yield* new PullRequestOperationError({
        operation: "rerunChecks",
        detail: `Check name ${input.check} matched multiple checks: ${named.checks.map(({ name }) => name).join(", ")}. Pass an exact check name.`,
      });
    }
    // A name that matches one check exactly re-runs only that one.
    const checks = (named.exact > 0 ? named.checks.slice(0, named.exact) : named.checks).map(
      ({ name, url }) => ({ name, url }),
    );
    if (checks.length === 0) return [];
    const ref = yield* canonicalRef(input);
    // A failure can follow a run that already restarted, so readers refresh either way.
    return yield* rerun({
      cwd: project.project.workspaceRoot,
      repository: project.repository,
      host: project.host,
      checks,
    }).pipe(
      Effect.mapError(toPullRequestError("rerunChecks")),
      Effect.ensuring(
        readCache.invalidate(refScope(ref)).pipe(Effect.andThen(publishMutation(ref))),
      ),
    );
  });

  return { checkLogs, rerunChecks };
});
