import type {
  OrchestrationV2Notification,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  ThreadPullRequestWatch,
  ThreadPullRequestKey,
  ThreadId,
} from "@hobotnica/contracts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as DateTime from "effect/DateTime";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 600;

const pendingAgentEnds = new WeakMap<object, Map<string, number>>();
const agentEndKey = (threadId: ThreadId, pr: ThreadPullRequestKey, watch: ThreadPullRequestWatch) =>
  JSON.stringify([threadId, threadPullRequestKeyOf(pr), watch.generation ?? watch.startedAt]);

export function beginAgentPullRequestEnd(
  service: object,
  threadId: ThreadId,
  pr: ThreadPullRequestKey,
  watch: ThreadPullRequestWatch,
): () => void {
  let pending = pendingAgentEnds.get(service);
  if (pending === undefined) {
    pending = new Map();
    pendingAgentEnds.set(service, pending);
  }
  const operations = pending;
  const key = agentEndKey(threadId, pr, watch);
  operations.set(key, (operations.get(key) ?? 0) + 1);
  return () => {
    const remaining = (operations.get(key) ?? 1) - 1;
    if (remaining === 0) operations.delete(key);
    else operations.set(key, remaining);
  };
}

export const hasPendingAgentPullRequestEnd = (
  service: object,
  threadId: ThreadId,
  pr: ThreadPullRequestKey,
  watch: ThreadPullRequestWatch,
) => pendingAgentEnds.get(service)?.has(agentEndKey(threadId, pr, watch)) === true;

export type WatchRemark = PullRequestComment & {
  readonly reviewThreadId?: string;
  readonly line?: number | null;
};

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<WatchRemark> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly next: ThreadPullRequestWatch;
  readonly exhausted: boolean;
}

const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// The identity of one execution of a check, so a same-head rerun is told from the run it replaced.
const checkIdentity = (check: PullRequestCheck): string | undefined =>
  check.observationId ?? check.checkRunId;

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
const approvalKey = (check: PullRequestCheck) => workflowRunOf(check.url) ?? check.name;

function isReviewAcknowledgement(remark: PullRequestComment): boolean {
  const login = remark.author?.login.toLowerCase() ?? "";
  const body = remark.body.slice(0, 1000);
  return (
    (login.replace(/\[bot\]$/, "") === "coderabbitai" &&
      /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?Actions? performed<\/summary>[\s\S]*?(?:Full review|Review) triggered\./iu.test(
        body,
      )) ||
    (remark.kind !== "review-comment" &&
      (remark.author?.isBot === true || login.endsWith("[bot]")) &&
      /^(?:thanks[!. ]+)?(?:i(?:'ll| will) (?:take a look|review (?:this|the (?:pr|changes)))|(?:a |full )?review (?:is )?(?:triggered|queued|in progress)|(?:starting|running) (?:a |the )?review)[!.\s]*$/iu.test(
        body.trim(),
      ))
  );
}

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
    | "checksInProgress"
    | "checksTruncated"
    | "supersededGateIds"
  >,
  remarks: ReadonlyArray<WatchRemark> | null,
  now: number,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  const owedBefore = owedChecks;
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  let approvalAnnounced = headMoved ? false : (watch.approvalAnnounced ?? false);
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  const priorChecksPending = headMoved ? false : watch.checksPending;
  let checksPending: boolean | undefined = headMoved
    ? false
    : (watch.checksPending ?? (watch.checksAwaitedSince != null ? true : undefined));
  let completionOwed = headMoved ? false : (watch.completionOwed ?? false);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const failed = checks.filter(isFailedCheck);
  const awaiting = checks.filter((check) => check.status === "action-required");
  // A map, since a check may be named `__proto__` or `toString`, which a plain object cannot hold.
  const passedCheckIds = new Map<string, string>(
    headMoved ? [] : Object.entries(watch.passedCheckIds ?? {}),
  );
  const failedIdsBefore = new Map<string, string>(
    headMoved ? [] : Object.entries(watch.failedCheckIds ?? {}),
  );
  const knownFailedIds = new Set(failedIdsBefore.values());
  // The identities of the checks failing at the last complete read, by name.
  const failedCheckIds = new Map(failedIdsBefore);
  // A watch saved before `passedCheckIds` knows only the names it was told.
  const legacyAcknowledged = (name: string) =>
    watch.passedChecks.length > 0 ? watch.passedChecks.includes(name) : watch.passed;
  if (!headMoved) {
    // A watch saved before `passedCheckIds` learns the superseded check's identity from the read
    // that hides it, so its return after a failed or partial rerun is not news.
    if (detail.supersededGateIds !== undefined) {
      for (const [name, id] of Object.entries(detail.supersededGateIds)) {
        if (!passedCheckIds.has(name) && legacyAcknowledged(name)) passedCheckIds.set(name, id);
      }
    }
    // It learns each passing required check's identity too, so a later read that hides only one
    // of several is not news for the other.
    if (watch.passed && watch.passedCheckIds === undefined) {
      for (const check of checks) {
        const id = checkIdentity(check);
        if (
          check.required === true &&
          check.status !== "pending" &&
          !isFailedCheck(check) &&
          id !== undefined &&
          !passedCheckIds.has(check.name) &&
          legacyAcknowledged(check.name)
        ) {
          passedCheckIds.set(check.name, id);
        }
      }
    }
  }
  for (const check of failed) passedCheckIds.delete(check.name);
  // A check the host itself moved back to pending is a new execution, unlike one hidden by a rerun.
  for (const check of checks) {
    const id = checkIdentity(check);
    if (check.status === "pending" && id !== undefined && passedCheckIds.get(check.name) === id) {
      passedCheckIds.delete(check.name);
    }
  }
  // An unavailable approval read or a truncated check list cannot establish success or that no
  // checks exist.
  const unread =
    detail.checksTruncated === true || detail.checks.some((check) => check.placeholder === true);
  const suiteInProgress = detail.checksInProgress === true;
  const hasPendingCheck = checks.some((check) => check.status === "pending");
  // A check suite can sit between jobs while every check it created reads complete. A synthetic
  // workflow row is the suite's own summary, not a job the suite waits on.
  const hasRealPendingCheck = checks.some(
    (check) => check.status === "pending" && check.synthetic !== true,
  );
  const hasRealCheck = checks.some((check) => check.synthetic !== true);
  const dagGap = suiteInProgress && !hasRealPendingCheck;
  // A queued workflow's synthetic row says the suite is still going, though no check runs yet.
  const hasSyntheticPending = checks.some(
    (check) => check.status === "pending" && check.synthetic === true,
  );
  const workflowActive = suiteInProgress || hasSyntheticPending;
  const failedBefore = failedChecks;
  // A failure is news by a name the watch never saw fail, or by an identity it never saw fail.
  const newlyFailed = failed.filter((check) => {
    const id = checkIdentity(check);
    if (id !== undefined && knownFailedIds.has(id)) return false;
    if (!failedBefore.includes(check.name)) return true;
    const previousId = failedCheckIds.get(check.name);
    return id !== undefined && previousId !== undefined && previousId !== id;
  });
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // A read that cannot show every check keeps the last answer while nothing failed, since
    // a failure it can see already says the checks are no longer running.
    checksPending =
      suiteInProgress || hasPendingCheck
        ? true
        : unread && failed.length === 0
          ? priorChecksPending
          : false;
    // The baseline hides failures from before the watch, but CI running at the start can fail
    // before the first read.
    if (
      newlyFailed.length > 0 &&
      (!checksBaseline || watch.checksPending === true || completionOwed)
    ) {
      changes.push({ kind: "checks-failed", failed: newlyFailed });
      // An announced baseline failure still owes a recovery wake if the baseline stays deferred.
      if (checksBaseline) completionOwed = true;
    }
    if (!approvalAnnounced && awaiting.length > 0) {
      if (!checksBaseline) changes.push({ kind: "checks-awaiting-approval", checks: awaiting });
      approvalAnnounced = true;
    }
    // A failure the watch knows that a truncated read leaves out may still be running.
    const visibleNames = new Set(checks.map((check) => check.name));
    failedChecks = unread
      ? [
          ...new Set([
            ...failedBefore.filter((name) => !visibleNames.has(name)),
            ...failed.map((check) => check.name),
          ]),
        ]
      : failed.map((check) => check.name);
    // Only a complete read says which failures are gone; an unread one keeps the identities it
    // cannot see, as it keeps their names.
    for (const check of checks) {
      if (!isFailedCheck(check)) failedCheckIds.delete(check.name);
    }
    if (!unread) {
      for (const name of failedCheckIds.keys()) {
        if (!failedChecks.includes(name)) failedCheckIds.delete(name);
      }
    }
    for (const check of failed) {
      const id = checkIdentity(check);
      if (id !== undefined) failedCheckIds.set(check.name, id);
      else failedCheckIds.delete(check.name);
    }
    // Approval reads can omit gated runs. Keep each hold until its jobs finish.
    const awaitingNow = [...new Set(awaiting.map(approvalKey))];
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter(
        (key) =>
          !awaitingNow.includes(key) &&
          (workflowRunOf(key) === key ? !finished.has(key) : nameUnfinished(key)),
      ),
    ];
  } else if (suiteInProgress) {
    // A suite that has created no check run yet is still running checks.
    checksPending = true;
  } else if (!unread) {
    // Nothing runs and the read can be trusted, so the answer is that checks are not pending.
    checksPending = false;
  }
  const required = checks.filter((check) => check.required === true);
  const gate = required.length > 0 ? required : checks;
  const passedNow =
    awaitingApproval.length === 0 &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  const gateNames = gate.map((check) => check.name);
  const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
  const knownPassedIds = new Set(passedCheckIds.values());
  // Required checks can finish between sweeps; detect new names. With no required checks, ignore advisory gate growth.
  // A renamed check is not new while it keeps the identity of the execution already told.
  const gateGrew =
    required.length > 0 &&
    gate.some((check) => {
      if (told.includes(check.name)) return false;
      const id = checkIdentity(check);
      return id === undefined || !knownPassedIds.has(id);
    });
  // A check reporting a new identity on the same head ran again, as after `gh pr ready`. With no
  // required checks that is news only while a rerun is expected, so advisory churn stays quiet.
  // An execution already acknowledged under another display name is no rerun.
  const explicitRerunExpected = watch.checksPending !== false || completionOwed;
  const gateReran =
    (required.length > 0 || explicitRerunExpected) &&
    gate.some((check) => {
      const id = checkIdentity(check);
      const previousId = passedCheckIds.get(check.name);
      return (
        id !== undefined && previousId !== undefined && previousId !== id && !knownPassedIds.has(id)
      );
    });
  const gateHasStaleRequired =
    required.length > 0 &&
    gate.some((check) => {
      const id = checkIdentity(check);
      return id !== undefined && passedCheckIds.get(check.name) === id;
    });
  // The gate the watch was told, every check of it, by the identity it was told at.
  const alreadyToldGate =
    !passed &&
    required.length > 0 &&
    gate.every((check) => {
      const id = checkIdentity(check);
      return id !== undefined && knownPassedIds.has(id);
    });
  // A suite still running beside a required check the watch saw may be yet to start a sibling's
  // job, which still shows the superseded run's result. A gate the watch told waits only on a
  // rerun it can see; one it has not told may be a first run still in progress.
  const partialRerunInProgress =
    suiteInProgress && gateHasStaleRequired && (gateReran || (!passed && !alreadyToldGate));
  const gateUnstable = unread || dagGap || partialRerunInProgress;
  // A gap between jobs or a partly rerun gate says nothing yet about the head's checks, so the
  // gate's answer waits for a read that can be trusted, keeping what was told before.
  if (checks.length > 0 && !(gateUnstable && passedNow)) {
    const requiredNames = new Set(required.map((check) => check.name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news,
    // and a name that leaves the read stays owed: a synthetic workflow row gives way to its jobs.
    const owed = passedNow && passed ? owedChecks.filter((name) => !requiredNames.has(name)) : [];
    const settled =
      !suiteInProgress &&
      !unread &&
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      !hasPendingCheck;
    owedChecks = owed;
    // A read that cannot yet show the whole gate must not erase a completion the watch owes.
    if (!passedNow && !gate.some(isFailedCheck) && watch.passed && owedBefore.length > 0) {
      completionOwed = true;
    }
    if (passedNow && (!passed || gateGrew || gateReran)) {
      // CI running at the start that has since settled green is news. The start rollup can be
      // pending only on optional checks, so a passed gate alone is not.
      const shouldAnnounce = checksBaseline
        ? (watch.checksPending === true || completionOwed) && settled
        : !alreadyToldGate;
      if (shouldAnnounce) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
        if (settled) completionOwed = false;
      } else if (settled && completionOwed) {
        changes.push({ kind: "checks-passed", count: checks.length, required: false });
        completionOwed = false;
      }
      // A gate that reran keeps owing the optional checks it owed that still run or fail, so
      // their recovery is still the completion the watch waits for; one that passed is paid.
      const keptOwed = owed.flatMap((name) => {
        const priorFailedId = failedIdsBefore.get(name);
        const match = checks.find(
          (check) =>
            check.required !== true &&
            (check.status === "pending" || isFailedCheck(check)) &&
            (check.name === name ||
              (priorFailedId !== undefined && checkIdentity(check) === priorFailedId)),
        );
        return match === undefined ? [] : [match.name];
      });
      const pendingOptional = checks
        .filter((check) => check.required !== true && check.status === "pending")
        .map((check) => check.name);
      owedChecks =
        required.length > 0 && (checksBaseline || !alreadyToldGate)
          ? [...new Set([...keptOwed, ...pendingOptional])]
          : [];
      if (owedChecks.length > 0) completionOwed = false;
    } else if (settled && (owed.length > 0 || completionOwed)) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
      completionOwed = false;
    } else if (gate.some(isFailedCheck)) {
      // A failed gate never sends the passed wake. A failure seen while other checks still run, or
      // a failed check that ran again, owes one wake once every check has finished. Only whether
      // the list is empty matters here, and the failed checks are never empty. A failure that
      // only changed its display name did not run again.
      const failedIdsNow = new Set(failed.flatMap((check) => checkIdentity(check) ?? []));
      const rerun = failedBefore.some((name) => {
        if (failedChecks.includes(name)) return false;
        const id = failedIdsBefore.get(name);
        return id === undefined || !failedIdsNow.has(id);
      });
      const running =
        unread ||
        suiteInProgress ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else {
        // Once every check has finished failing, the failure is the news; no later read repeats
        // it as a completion.
        completionOwed = false;
        if (owedBefore.length > 0 || rerun) {
          changes.push({
            kind: "checks-finished",
            passed: checks.filter((check) => check.status === "success").length,
            failing: failed,
          });
        }
      }
    }
    if (passedNow) {
      for (const check of gate) {
        const id = checkIdentity(check);
        if (id !== undefined) passedCheckIds.set(check.name, id);
      }
    } else if (gate.some(isFailedCheck) && required.length > 0) {
      // A failed run hides which required siblings passed or were skipped, so their identities are
      // kept for the read that shows the rerun. A first run still pending records nothing.
      for (const check of gate) {
        if (check.status === "pending" || isFailedCheck(check)) continue;
        const id = checkIdentity(check);
        if (id !== undefined) passedCheckIds.set(check.name, id);
      }
    }
    passed = passedNow;
    passedChecks = passedNow ? gateNames : [];
  }

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks: elsewhere an empty list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ?? null);
  let checksAwaitedSince = hasRealCheck ? null : awaitedBefore;
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && !workflowActive && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (detail.capabilities.checksAlwaysReport === true) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  const actionable = fresh.filter((remark) => !isReviewAcknowledgement(remark));
  if (actionable.length > 0) changes.push({ kind: "remarks", remarks: actionable });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // Like a failed check, a conflict or rebase a push did not resolve is news for the new head.
  const toldConflict = !headMoved && watch.conflicting;
  if (watch.awaitingBaseline !== "all" && detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (watch.awaitingBaseline !== "all" && detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? watch.rebaseRequired;
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    next: {
      startedAt: watch.startedAt,
      ...(watch.generation === undefined ? {} : { generation: watch.generation }),
      headSha,
      failedChecks,
      passed,
      passedChecks,
      owedChecks,
      awaitingApproval,
      approvalAnnounced,
      remarksThrough,
      remarkIds,
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
        }),
      checksAwaitedSince,
      ...(checksPending !== undefined && { checksPending }),
      ...(passedCheckIds.size > 0 && { passedCheckIds: Object.fromEntries(passedCheckIds) }),
      ...(failedCheckIds.size > 0 && { failedCheckIds: Object.fromEntries(failedCheckIds) }),
      ...(completionOwed && { completionOwed: true }),
      ...(watch.until !== undefined && { until: watch.until }),
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

// GitHub renders these, so in a remark's prose they are presentation, not what the reviewer said.
// Lowercase only: `Promise<T>` is a type argument.
const TAG_NAMES =
  "a|abbr|b|blockquote|br|caption|cite|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|ul|var";
// A code span comes first so its tags stay literal; it cannot cross a blank line. A tag stops at
// the next `<`, which keeps unclosed openers from rescanning the rest of the body.
const PROSE_MARKUP = new RegExp(
  "(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t\\r]*\\n)[\\s\\S])*?(?<!`)\\k<ticks>(?!`)" +
    `|<(?<closing>/?)(?<name>${TAG_NAMES})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
  "g",
);

function withoutTags(prose: string): string {
  // An opener glued to an identifier is a type argument (`Vec<code>`); it and its closer stay.
  const kept = new Map<string, number>();
  let text = "";
  let from = 0;
  for (const match of prose.matchAll(PROSE_MARKUP)) {
    const name = match.groups?.name;
    if (name === undefined) continue;
    const held = kept.get(name) ?? 0;
    if (match.groups?.closing === "/") {
      if (held > 0) {
        kept.set(name, held - 1);
        continue;
      }
    } else if (/\w/.test(prose.charAt(match.index - 1))) {
      kept.set(name, held + 1);
      continue;
    }
    text += `${prose.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  return text + prose.slice(from);
}

// Drops HTML tags from Markdown prose. Fenced and indented code blocks pass through untouched.
function withoutMarkup(body: string): string {
  const parts: Array<string> = [];
  let prose: Array<string> = [];
  let fence: string | undefined;
  let afterText = false;
  const code = (line: string) => {
    if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
    prose = [];
    parts.push(line);
    afterText = false;
  };
  for (const line of body.split("\n")) {
    if (fence !== undefined) {
      const closer = line.trim();
      if (closer.length >= fence.length && closer.replaceAll(fence.charAt(0), "") === "") {
        fence = undefined;
      }
      code(line);
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (opener?.[1] !== undefined && !(opener[1].startsWith("`") && opener[2]?.includes("`"))) {
      fence = opener[1];
      code(line);
    } else if (!afterText && /^(?: {4}| {0,3}\t)\s*\S/.test(line)) {
      // Indented code needs a blank line before it; after text the indent is a continuation.
      code(line);
    } else {
      prose.push(line);
      afterText = line.trim() !== "";
    }
  }
  if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
  return parts.join("\n");
}

function snippet(body: string): string {
  const text = withoutMarkup(body.replaceAll(/<!--[\s\S]*?-->/g, " "))
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(SNIPPET_LENGTH - 4);
  const end = last >= 0xd800 && last <= 0xdbff ? SNIPPET_LENGTH - 4 : SNIPPET_LENGTH - 3;
  return `${text.slice(0, end)}...`;
}

function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

const CHECK_DESCRIPTION_LENGTH = 120;

function checkDescription(check: PullRequestCheck): string {
  const text = check.description?.replaceAll(/\s+/g, " ").trim() ?? "";
  if (text.length === 0) return "";
  if (text.length <= CHECK_DESCRIPTION_LENGTH) return `: ${text}`;
  // Same lone-surrogate guard as `snippet`.
  const last = text.charCodeAt(CHECK_DESCRIPTION_LENGTH - 4);
  const end =
    last >= 0xd800 && last <= 0xdbff ? CHECK_DESCRIPTION_LENGTH - 4 : CHECK_DESCRIPTION_LENGTH - 3;
  return `: ${text.slice(0, end).trimEnd()}...`;
}

const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${checkDescription(check)}${check.url ? ` ${check.url}` : ""}`;

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [`- Checks failed${context.commit}:`, ...listed(change.failed, failedCheckLine)];
    case "checks-finished":
      return [
        `- Every check has finished${context.commit}: ${change.passed} passed, ${change.failing.length} still failing:`,
        ...listed(change.failing, failedCheckLine),
      ];
    case "checks-awaiting-approval":
      return [
        `- Checks are waiting for approval or action from a maintainer${context.commit}:`,
        ...listed(change.checks, (check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
      ];
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const where =
            remark.path === null
              ? ""
              : ` on ${remark.path}${remark.line == null ? "" : ":" + remark.line}`;
          const thread =
            remark.reviewThreadId === undefined
              ? ""
              : ` (reviewThreadId: ${remark.reviewThreadId})`;
          const body = snippet(remark.body);
          const said = body.length === 0 ? (remark.reviewState ?? "reviewed") : `"${body}"`;
          return `  - ${remark.author?.login ?? "someone"}${where}${thread}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "merge-queue-removed":
      return [
        `- It was removed from the merge queue without merging${change.reason === null ? "" : `: ${change.reason}`}.`,
      ];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
};

const WATCHING_CLOSING =
  'Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and Hobotnica wakes you on the next change. When you hand the work back to the user, call watch_pull_request(action:"unwatch") first so the thread returns to their inbox.';
const WATCHING_CLOSING_PLURAL =
  'Look into each item and act on it as your task requires. Each PR Hobotnica still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and Hobotnica wakes you on the next change. When you hand the work back to the user, call watch_pull_request(action:"unwatch") for each first so the thread returns to their inbox.';

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
  options?: { readonly singlePullRequest?: boolean; readonly stillWatching?: boolean },
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closing = `\n\n${WATCHING_CLOSING}`;
  const watching =
    options?.stillWatching !== false && wakes.some((wake) => wake.text.endsWith(closing));
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map((wake) =>
        wake.text.endsWith(closing) ? wake.text.slice(0, -closing.length) : wake.text,
      ),
      ...(watching
        ? [options?.singlePullRequest === true ? WATCHING_CLOSING : WATCHING_CLOSING_PLURAL]
        : []),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: outcomes.includes("failed")
        ? "failed"
        : outcomes.every((outcome) => outcome === "completed")
          ? "completed"
          : "updated",
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">;
  readonly headSha?: string | null;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { detail } = input;
  const merged = detail.state === "merged";
  const how = merged
    ? [
        `was merged into ${detail.baseBranch}`,
        detail.mergedBy ? ` by ${detail.mergedBy.login}` : "",
        detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : "",
      ].join("")
    : "was closed without merging";
  return {
    text: [
      `Pull request #${input.number} (${input.url}) ${how}, so Hobotnica stopped watching it.`,
      ...(input.headSha == null ? [] : [`Head: ${input.headSha}.`]),
      ...(merged ? [] : ["If it is reopened, call watch_pull_request to watch it again."]),
    ].join(" "),
    notification: {
      source: { kind: "monitor" },
      outcome: merged ? "completed" : "updated",
      summary: `#${input.number}: ${merged ? "merged" : "closed"}, stopped watching`,
    },
  };
}

export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, exhausted } = input.report;
  const context = {
    baseBranch: input.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha}`,
  };
  const text = [
    `Update on pull request #${input.number} (${input.url}), which Hobotnica is watching for you:`,
    ...(input.headSha === null ? [] : [`Head: ${input.headSha}`]),
    ...changes.flatMap((change) => changeLines(change, context)),
    "",
    exhausted
      ? `Hobotnica stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
  const failed = changes.some(
    (change) =>
      change.kind === "checks-failed" ||
      change.kind === "checks-finished" ||
      change.kind === "conflicting" ||
      change.kind === "needs-rebase" ||
      change.kind === "merge-queue-removed",
  );
  const summary = changes.map((change) => SUMMARY[change.kind]);
  if (exhausted) summary.push("stopped watching");
  return {
    text,
    notification: {
      source: { kind: "monitor" },
      outcome: failed
        ? "failed"
        : changes.every((change) => change.kind === "checks-passed")
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}
