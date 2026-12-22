import {
  type PullRequestCheck,
  ThreadId,
  PullRequestComment,
  ThreadPullRequestWatch,
} from "@hobotnica/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  beginAgentPullRequestEnd,
  combinePullRequestWatchWakes,
  hasPendingAgentPullRequestEnd,
  evaluatePullRequestWatch as evaluate,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number] ? Head : never
) => evaluate(...args, 0);

const STARTED = "2026-10-02T12:00:00.000Z";

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

it("scopes a pending self-merge by thread, repository and watch generation", () => {
  const service = {};
  const thread = ThreadId.make("thread");
  const ref = { host: "github.com", repository: "owner/repo", number: 1 };
  const watched = watch({ generation: "first" });
  const rewatched = watch({ generation: "second" });
  const release = beginAgentPullRequestEnd(service, thread, ref, watched);
  assert.isTrue(hasPendingAgentPullRequestEnd(service, thread, ref, watched));
  assert.isFalse(hasPendingAgentPullRequestEnd(service, thread, ref, rewatched));
  assert.isFalse(
    hasPendingAgentPullRequestEnd(service, thread, { ...ref, repository: "owner/other" }, watched),
  );
  assert.isFalse(hasPendingAgentPullRequestEnd(service, ThreadId.make("other"), ref, watched));
  release();
  assert.isFalse(hasPendingAgentPullRequestEnd(service, thread, ref, watched));
});

const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const capabilities = (checksAlwaysReport: boolean): Detail["capabilities"] => ({
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false },
  checksAlwaysReport,
});

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: capabilities(true),
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const noRemarks: ReadonlyArray<PullRequestComment> = [];

const HEAD = "439731ebde3dfc06c20877ab473f5af86e4158cd";

const identified = (
  name: string,
  status: PullRequestCheck["status"],
  id: string,
  required = true,
): PullRequestCheck => ({ ...check(name, status), observationId: id, required });

// A required check the host hides while a newer workflow run on the same head has yet to
// report it.
const hiddenGate = (name: string): PullRequestCheck => ({
  name,
  status: "pending",
  description: "Waiting for a newer workflow run.",
  url: null,
  required: true,
});

const jobs = (status: PullRequestCheck["status"], count = 17): ReadonlyArray<PullRequestCheck> =>
  Array.from({ length: count }, (_, index) => check(`job ${index + 1}`, status));

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it.each(["pending", "success"] as const)(
    "reports a required rebase once with %s CI",
    (status) => {
      const blocked = detail({
        mergeability: "unknown",
        rebaseRequired: true,
        checks: [check("test", status)],
      });
      const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
      assert.include(
        first.changes.map((change) => change.kind),
        "needs-rebase",
      );
      assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
      const unknown = evaluatePullRequestWatch(
        first.next,
        { ...blocked, rebaseRequired: undefined },
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
      const clean = evaluatePullRequestWatch(
        first.next,
        { ...blocked, rebaseRequired: false },
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
        { kind: "needs-rebase" },
      ]);
      assert.include(
        evaluatePullRequestWatch(
          first.next,
          { ...blocked, headSha: "bbbbbbbbbb" },
          noRemarks,
        ).changes.map((change) => change.kind),
        "needs-rebase",
      );
    },
  );

  it.each([false, true])("baselines already-passed checks (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.next.headSha, green.headSha);
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(baseline.next.passedChecks, ["test"]);
    assert.isFalse(baseline.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const pending = evaluatePullRequestWatch(
      baseline.next,
      detail({ checks: [{ ...check("test", "pending"), required }] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({ checks: [{ ...check("test", "failure"), required }] }),
      noRemarks,
    );
    assert.equal(failed.changes[0]?.kind, "checks-failed");
    const passed = evaluatePullRequestWatch(failed.next, green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
    assert.deepEqual(
      evaluatePullRequestWatch(passed.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required }],
    );
  });

  it.each([false, true])(
    "reports CI that passes during registration once (required: %s)",
    (required) => {
      const green = detail({ checks: [{ ...check("test", "success"), required }] });
      for (const awaitingBaseline of ["all", "checks"] as const) {
        const first = evaluatePullRequestWatch(
          watch({ awaitingBaseline, checksPending: true }),
          green,
          noRemarks,
        );
        assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required }]);
        assert.isFalse(first.next.checksPending);
        assert.deepEqual(evaluatePullRequestWatch(first.next, green, noRemarks).changes, []);
      }
    },
  );

  it("does not announce an unchanged required gate while optional CI still runs", () => {
    const pending = detail({
      checks: [{ ...check("test", "success"), required: true }, check("advisory", "pending")],
    });
    const first = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      pending,
      noRemarks,
    );
    assert.deepEqual(first.changes, []);
    const green = {
      ...pending,
      checks: pending.checks.map((check) => ({ ...check, status: "success" as const })),
    };
    const finished = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, green, noRemarks).changes, []);
  });

  it("baselines existing failures and conflicts, then reports new ones", () => {
    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(baseline.next.failedChecks, ["lint"]);
    assert.isFalse(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.isTrue(baseline.next.rebaseRequired);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, broken, noRemarks).changes, []);

    const failed = evaluatePullRequestWatch(
      baseline.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
    ]);
    const clean = evaluatePullRequestWatch(
      failed.next,
      detail({ rebaseRequired: false }),
      noRemarks,
    );
    assert.deepEqual(clean.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, broken, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "conflicting" },
      { kind: "needs-rebase" },
    ]);
  });

  it("reports failures on the first read only when CI was pending at the start", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      red,
      noRemarks,
    );
    assert.deepEqual(pending.changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pending.next,
        detail({ checks: [check("lint", "failure"), check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );

    // A read the host could not finish keeps the baseline and must keep the seed with it.
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-failed", failed: [check("gated", "failure")] }],
    );
  });

  it("baselines checks already awaiting approval", () => {
    const gated = detail({ checks: [{ ...check("CI", "action-required"), url: run(1) }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), gated, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, gated, noRemarks).changes, []);
  });

  it("reports remarks after the watch started while baselining checks and conflicts", () => {
    const green = detail({
      checks: [check("test", "success")],
      mergeability: "conflicting",
    });
    const comments = [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ];
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, comments);
    assert.deepEqual(baseline.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.isTrue(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.equal(baseline.next.wakes, 1);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, comments).changes, []);
  });

  it("reports a failure once the head SHA appears after a baseline without one", () => {
    const waiting = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ headSha: undefined, checks: [check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(waiting.changes, []);
    const failed = evaluatePullRequestWatch(
      waiting.next,
      detail({ checks: [check("test", "failure")] }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
    ]);
  });

  it("keeps a baseline taken without a head SHA once the SHA appears", () => {
    const green = detail({ checks: [check("test", "success")] });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      { ...green, headSha: undefined },
      noRemarks,
    );
    const known = evaluatePullRequestWatch(baseline.next, green, noRemarks);
    assert.deepEqual(known.changes, []);
    assert.equal(known.next.headSha, green.headSha);
    const unknown = evaluatePullRequestWatch(
      known.next,
      { ...green, headSha: undefined },
      noRemarks,
    );
    assert.equal(unknown.next.headSha, green.headSha);
    assert.deepEqual(
      evaluatePullRequestWatch(unknown.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks)
        .changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
  });

  it.each(["success", "failure"] as const)(
    "reports %s on checks that appear after a first read without any",
    (status) => {
      const empty = evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all" }),
        detail({ checks: [] }),
        noRemarks,
      );
      assert.deepEqual(empty.changes, []);
      assert.isUndefined(empty.next.awaitingBaseline);
      assert.isTrue(empty.next.checksPending);
      assert.deepEqual(
        evaluatePullRequestWatch(empty.next, detail({ checks: [check("test", status)] }), noRemarks)
          .changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: false }]
          : [{ kind: "checks-failed", failed: [check("test", "failure")] }],
      );
    },
  );

  it("keeps the check baseline through a read whose approval lookup failed", () => {
    const bot = check("bot", "success");
    const unavailable = { ...check("Workflow approval status", "pending"), placeholder: true };
    const partial = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [bot, unavailable] }),
      noRemarks,
    );
    assert.deepEqual(partial.changes, []);
    assert.equal(partial.next.awaitingBaseline, "checks");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    for (const checks of [[bot], [bot, approval]]) {
      assert.deepEqual(
        evaluatePullRequestWatch(partial.next, detail({ checks }), noRemarks).changes,
        [],
      );
    }
  });

  it("reports pending advisory checks finishing after a required-check baseline", () => {
    const initial = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      initial,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    const settled = evaluatePullRequestWatch(
      baseline.next,
      {
        ...initial,
        checks: [initial.checks[0]!, check("bot", "success")],
      },
      noRemarks,
    );
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        settled.next,
        {
          ...initial,
          checks: [initial.checks[0]!, check("bot", "success")],
        },
        noRemarks,
      ).changes,
      [],
    );
  });

  it("waits for workflow approval once, through reads that miss it, until the run finishes", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [bot, approval] });
    const first = evaluatePullRequestWatch(watch(), gated, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    // GitHub's approval read can answer empty while the rest of the checks read fine.
    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(missing.next, gated, noRemarks).changes, []);
    const later = { ...check("Preview", "action-required"), url: run(2) };
    assert.deepEqual(
      evaluatePullRequestWatch(missing.next, detail({ checks: [bot, approval, later] }), noRemarks)
        .changes,
      [],
    );
    const unnamed = { ...check("Docs", "action-required"), url: null };
    const named = detail({ checks: [bot, unnamed] });
    const alone = evaluatePullRequestWatch(watch(), named, noRemarks);
    assert.deepEqual(alone.changes, [{ kind: "checks-awaiting-approval", checks: [unnamed] }]);
    const placeholder = { ...unnamed, name: "Workflow approval status", placeholder: true };
    const unlisted = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [bot, placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unlisted.changes, []);
    assert.isFalse(unlisted.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(unlisted.next, named, noRemarks).changes, []);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.changes, []);
    assert.isFalse(dropped.next.passed);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
    assert.deepEqual(evaluatePullRequestWatch(dropped.next, named, noRemarks).changes, []);
    const namedPending = evaluatePullRequestWatch(
      dropped.next,
      detail({
        checks: [
          { ...bot, required: true },
          { ...unnamed, status: "pending" },
        ],
      }),
      noRemarks,
    );
    assert.deepEqual(namedPending.changes, []);
    assert.isFalse(namedPending.next.passed);
    const namedDone = detail({ checks: [bot, { ...unnamed, status: "success" }] });
    const namedFinished = evaluatePullRequestWatch(namedPending.next, namedDone, noRemarks);
    assert.deepEqual(namedFinished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(namedFinished.next.awaitingApproval, []);
    assert.deepEqual(
      evaluatePullRequestWatch(namedFinished.next, namedDone, noRemarks).changes,
      [],
    );
    const pushed = detail({ headSha: "bbbbbbbbbb", checks: [bot] });
    assert.deepEqual(evaluatePullRequestWatch(missing.next, pushed, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);

    // Approved, the run's jobs carry their own names under the run's URL.
    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const required = { ...bot, required: true };
    const running = evaluatePullRequestWatch(
      missing.next,
      detail({ checks: [required, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, []);
    assert.isFalse(running.next.passed);
    assert.deepEqual(running.next.awaitingApproval, [run(1)]);
    const overlap = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [required, job, { ...pending, url: `${run(2)}/job/9` }] }),
      noRemarks,
    );
    assert.deepEqual(overlap.changes, []);
    assert.isFalse(overlap.next.passed);
    assert.deepEqual(overlap.next.awaitingApproval, [run(1)]);
    const unlinked = evaluatePullRequestWatch(
      overlap.next,
      detail({ checks: [required, job, { ...pending, url: null }] }),
      noRemarks,
    );
    assert.deepEqual(unlinked.changes, []);
    assert.isFalse(unlinked.next.passed);
    assert.deepEqual(unlinked.next.awaitingApproval, [run(1)]);
    const advisory = evaluatePullRequestWatch(
      unlinked.next,
      detail({ checks: [required, job, { ...pending, url: "https://ci.example/test" }] }),
      noRemarks,
    );
    assert.deepEqual(advisory.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(advisory.next.awaitingApproval, []);
    const completed = detail({ checks: [required, job, { ...pending, status: "success" }] });
    const finished = evaluatePullRequestWatch(unlinked.next, completed, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(finished.next.awaitingApproval, []);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, completed, noRemarks).changes, []);

    const done = evaluatePullRequestWatch(missing.next, detail({ checks: [bot, job] }), noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("does not pass or fail while the host cannot tell whether workflows await approval", () => {
    const bot = check("bot", "success");
    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const unread = evaluatePullRequestWatch(watch(), detail({ checks: [bot, unknown] }), noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.isFalse(unread.next.passed);
    const read = evaluatePullRequestWatch(unread.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(read.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const blocked = evaluatePullRequestWatch(
      read.next,
      detail({ checks: [{ ...bot, status: "pending" }, unknown] }),
      noRemarks,
    );
    assert.isFalse(blocked.next.passed);
    assert.deepEqual(
      evaluatePullRequestWatch(blocked.next, detail({ checks: [bot] }), noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
  });

  it("reports each failure at once, even while another check never finishes", () => {
    const bot = check("CodeRabbit", "pending");
    const first = detail({ checks: [check("lint", "failure"), check("test", "pending"), bot] });
    const lint = evaluatePullRequestWatch(watch(), first, noRemarks);
    assert.deepEqual(lint.changes, [{ kind: "checks-failed", failed: [check("lint", "failure")] }]);
    assert.deepEqual(evaluatePullRequestWatch(lint.next, first, noRemarks).changes, []);

    const second = detail({ checks: [check("lint", "failure"), check("test", "failure"), bot] });
    const test = evaluatePullRequestWatch(lint.next, second, noRemarks);
    assert.deepEqual(test.changes, [{ kind: "checks-failed", failed: [check("test", "failure")] }]);

    const rerun = evaluatePullRequestWatch(test.next, first, noRemarks);
    assert.equal(evaluatePullRequestWatch(rerun.next, second, noRemarks).changes.length, 1);

    const pushed = detail({ ...second, headSha: "bbbbbbbbbb" });
    assert.equal(evaluatePullRequestWatch(test.next, pushed, noRemarks).changes.length, 1);

    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [approval, check("lint", "failure")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), gated, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "checks-awaiting-approval", checks: [approval] },
    ]);
  });

  it("reports passed once the required checks pass, whatever the others do", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const green = detail({
      checks: [required("test", "success"), required("lint", "success"), check("bot", "pending")],
    });
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);

    const plain = detail({ checks: [check("test", "success"), check("bot", "pending")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), plain, noRemarks).changes, []);
  });

  it("reports passed again when a required check shows up already passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const tests = detail({
      checks: [required("Tests", "success"), check("Smoke Tests", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), tests, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const gated = detail({
      checks: [
        required("Tests", "success"),
        check("Smoke Tests", "success"),
        required("Smoke Tests Gate", "success"),
      ],
    });
    const second = evaluatePullRequestWatch(first.next, gated, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, gated, noRemarks).changes, []);

    const pending = detail({
      checks: [required("Tests", "success"), required("Smoke Tests Gate", "pending")],
    });
    const waiting = evaluatePullRequestWatch(first.next, pending, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(waiting.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  // regression: #23712 required checks woke the agent early and the rest finishing never did
  it("wakes again when the other checks finish after the required ones passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const early = detail({
      checks: [required("test", "success"), check("e2e", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const done = detail({
      checks: [required("test", "success"), check("e2e", "success")],
    });
    const final = evaluatePullRequestWatch(first.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    assert.deepEqual(evaluatePullRequestWatch(final.next, done, noRemarks).changes, []);
    // A later advisory job running and passing is not more news.
    const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
    const churn = evaluatePullRequestWatch(final.next, botPending, noRemarks);
    assert.deepEqual(churn.changes, []);
    const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

    // A pending check that turns required on the next read still finishes with one wake.
    const promoted = detail({
      checks: [required("test", "success"), required("e2e", "success")],
    });
    const gated = evaluatePullRequestWatch(first.next, promoted, noRemarks);
    assert.deepEqual(gated.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(gated.next, promoted, noRemarks).changes, []);

    // Nothing else was pending when the required ones passed, so nothing more is owed.
    const green = evaluatePullRequestWatch(watch(), done, noRemarks);
    assert.deepEqual(green.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(green.next, botDone, noRemarks).changes, []);
  });

  it("reports an owed non-required failure once after the required notice", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const failed = detail({ checks: [required, check("e2e", "failure")] });
    const failure = evaluatePullRequestWatch(first.next, failed, noRemarks);
    assert.deepEqual(failure.changes, [
      { kind: "checks-failed", failed: [check("e2e", "failure")] },
    ]);
    const repeated = evaluatePullRequestWatch(failure.next, failed, noRemarks);
    assert.deepEqual(repeated.changes, []);
    const recovered = detail({ checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(repeated.next, recovered, noRemarks);
    assert.deepEqual(final.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(final.next, recovered, noRemarks).changes, []);
  });

  it("clears old-head owed checks when a new head is pushed", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.next.owedChecks, ["e2e"]);
    const unreadHead = detail({ headSha: "bbbbbbbbbb", checks: [] });
    const unread = evaluatePullRequestWatch(first.next, unreadHead, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(unread.next.owedChecks, []);
    const pushed = detail({ ...unreadHead, checks: [required] });
    const newHead = evaluatePullRequestWatch(unread.next, pushed, noRemarks);
    assert.deepEqual(newHead.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(newHead.next.owedChecks, []);
    const lateResult = detail({ ...pushed, checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(newHead.next, lateResult, noRemarks);
    assert.deepEqual(final.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(final.next, lateResult, noRemarks).changes, []);
  });

  // regression: #30530 a failure told while other checks ran left the agent waiting for them forever
  it.each([true, false])(
    "wakes once when the other checks finish after one failed (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const labels = gated("labels", "failure");
      const running = detail({
        checks: [labels, gated("test", "pending"), gated("docs", "pending")],
      });
      const failure = evaluatePullRequestWatch(watch(), running, noRemarks);
      assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [labels] }]);
      assert.deepEqual(evaluatePullRequestWatch(failure.next, running, noRemarks).changes, []);

      const done = detail({ checks: [labels, gated("test", "success"), gated("docs", "skipped")] });
      const finished = evaluatePullRequestWatch(failure.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-finished", passed: 1, failing: [labels] },
      ]);
      assert.equal(
        pullRequestWatchMessage({
          number: 1,
          url: "https://github.com/o/r/pull/1",
          baseBranch: "main",
          headSha: finished.next.headSha,
          report: finished,
        }).notification.outcome,
        "failed",
      );
      assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

      // A later job running and passing is not more news.
      const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
      const churn = evaluatePullRequestWatch(finished.next, botPending, noRemarks);
      assert.deepEqual(churn.changes, []);
      const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
      assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

      // A watch started after the failure is still owed the news that the rest finished.
      const late = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), running, noRemarks);
      assert.deepEqual(late.changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(late.next, done, noRemarks).changes,
        finished.changes,
      );
    },
  );

  it("says the checks finished only once every check has, a maintainer's approval included", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const lint = required("lint", "failure");
    const unit = required("unit", "success");
    const failure = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint, required("unit", "pending"), check("e2e", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [lint] }]);

    const advisory = detail({ checks: [lint, unit, check("e2e", "pending")] });
    const waiting = evaluatePullRequestWatch(failure.next, advisory, noRemarks);
    assert.deepEqual(waiting.changes, []);

    const approval = { ...check("deploy", "action-required"), url: run(1) };
    const held = detail({ checks: [lint, unit, check("e2e", "success"), approval] });
    const holding = evaluatePullRequestWatch(waiting.next, held, noRemarks);
    assert.deepEqual(holding.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const deployed = { ...approval, status: "success" as const };
    const e2e = check("e2e", "failure");
    const unread = evaluatePullRequestWatch(
      holding.next,
      detail({ checks: [lint, unit, check("e2e", "success"), deployed, unknown] }),
      noRemarks,
    );
    assert.deepEqual(unread.changes, []);

    // A failure that arrives with the last result shares its wake.
    const done = detail({ checks: [lint, unit, e2e, deployed] });
    const finished = evaluatePullRequestWatch(unread.next, done, noRemarks);
    assert.deepEqual(finished.changes, [
      { kind: "checks-failed", failed: [e2e] },
      { kind: "checks-finished", passed: 2, failing: [lint, e2e] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

    // The wake is owed just the same when only an approval the read omits is outstanding.
    const gated = { ...check("deploy", "action-required"), url: run(2) };
    const asked = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [required("lint", "pending"), gated] }),
      noRemarks,
    );
    const omitted = evaluatePullRequestWatch(asked.next, detail({ checks: [lint] }), noRemarks);
    assert.deepEqual(omitted.changes, [{ kind: "checks-failed", failed: [lint] }]);
    const job = { ...check("deploy-job", "success"), url: `${run(2)}/job/1` };
    assert.deepEqual(
      evaluatePullRequestWatch(omitted.next, detail({ checks: [lint, job] }), noRemarks).changes,
      [{ kind: "checks-finished", passed: 1, failing: [lint] }],
    );
  });

  it("wakes when a rerun finishes while another failure still blocks the checks", () => {
    const labels = check("labels", "failure");
    const test = check("test", "failure");
    const both = detail({ checks: [labels, test] });
    // Nothing else ran when these failed, so their own wake is the last word.
    const failed = evaluatePullRequestWatch(watch(), both, noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [labels, test] }]);
    assert.deepEqual(evaluatePullRequestWatch(failed.next, both, noRemarks).changes, []);

    const rerun = evaluatePullRequestWatch(
      failed.next,
      detail({ checks: [labels, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    const recovered = detail({ checks: [labels, check("test", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    // A rerun that starts and ends between two reads is the same news.
    assert.deepEqual(evaluatePullRequestWatch(failed.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    const pushed = detail({ ...recovered, headSha: "bbbbbbbbbb" });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, pushed, noRemarks).changes, [
      { kind: "checks-failed", failed: [labels] },
    ]);
  });

  // regression: #16208 PR watches burned GitHub's rate limit and gave up
  it("does not report passed again for a new passed check where none is required", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const both = detail({ checks: [check("test", "success"), check("lint", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(first.next, both, noRemarks).changes, []);
  });

  it("does not wake a watch saved before passed checks were recorded", () => {
    const green = detail({ checks: [{ ...check("test", "success"), required: true }] });
    const told = watch({ headSha: "aaaaaaaaaa", passed: true });
    const saved = evaluatePullRequestWatch(told, green, noRemarks);
    assert.deepEqual(saved.changes, []);
    assert.deepEqual(saved.next.passedChecks, ["test"]);
  });

  it("keeps remarks for a later pass when the conversation was not read whole", () => {
    const comments = [remark("reviewer", "2026-10-02T12:06:00Z")];
    const partial = evaluatePullRequestWatch(watch(), detail(), null);
    assert.deepEqual(partial.changes, []);
    assert.equal(
      evaluatePullRequestWatch(partial.next, detail(), comments).changes[0]?.kind,
      "remarks",
    );
  });

  it("reports a remark that shows up late with the same time as a reported one", () => {
    const first = remark("reviewer", "2026-10-02T12:06:00Z");
    const late = { ...remark("bot", "2026-10-02T12:06:00Z"), id: "late" };
    const reported = evaluatePullRequestWatch(watch(), detail(), [first]);
    const again = evaluatePullRequestWatch(reported.next, detail(), [first, late]);
    assert.deepEqual(again.changes, [{ kind: "remarks", remarks: [late] }]);
    assert.deepEqual(again.next.remarkIds, [first.id, "late"]);
  });

  it("reports edits after the watermark once and counts them toward the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.equal(report.next.remarksThrough, edited.editedAt);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...edited, id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("wakes once per edit of a remark seen at the watermark, never for the agent's own", () => {
    const seen = remark("ci-bot", "2026-10-10T19:52:40.000Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarksThrough: seen.createdAt,
      remarkIds: [seen.id],
      wakes: 2,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [seen]).changes, []);
    const edited = { ...seen, editedAt: "2026-10-10T20:04:50.000Z" };
    const first = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(first.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.strictEqual(first.next.remarksThrough, edited.editedAt);
    assert.deepEqual(evaluatePullRequestWatch(first.next, detail(), [edited]).changes, []);
    const again = { ...seen, editedAt: "2026-10-10T20:05:50.000Z" };
    const second = evaluatePullRequestWatch(first.next, detail(), [again]);
    assert.deepEqual(second.changes, [{ kind: "remarks", remarks: [again] }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, detail(), [again]).changes, []);
    const own = { ...edited, author: { login: "agent-user", name: null, avatarUrl: null } };
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [own]).changes, []);
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("wakes for the pull request's author when the agent is someone else", () => {
    const contributor = detail({ author: { login: "contributor", name: null, avatarUrl: null } });
    const reply = remark("contributor", "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(watch(), contributor, [reply]).changes, [
      { kind: "remarks", remarks: [reply] },
    ]);
    const noViewer = detail({ viewer: undefined, author: contributor.author });
    assert.deepEqual(evaluatePullRequestWatch(watch(), noViewer, [reply]).changes, []);
  });

  it("reports remarks from others once and never the agent's own", () => {
    const comments = [
      remark("agent-user", "2026-10-02T12:05:00Z", "Fixed in the latest push."),
      remark("macroscope-app[bot]", "2026-10-02T12:06:00Z"),
      remark("reviewer", "2026-10-02T11:00:00Z", "Older than the watch."),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.equal(report.next.remarksThrough, "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("skips CodeRabbit review acknowledgements and wakes once for their outcome edits", () => {
    const current = `<!-- This is an auto-generated reply by CodeRabbit -->
<details>
<summary>✅ Actions performed</summary>

Review triggered.

</details>`;
    // GitHub's GraphQL API names bots without the "[bot]" suffix that its REST API adds.
    for (const [login, acknowledgement] of [
      ["coderabbitai[bot]", codeRabbitReply("Review triggered.")],
      ["coderabbitai[bot]", codeRabbitReply("Full review triggered.")],
      ["coderabbitai[bot]", current],
      ["coderabbitai", current],
    ] as const) {
      const queued = {
        ...remark(login, "2026-10-02T12:06:00Z", acknowledgement),
        kind: "issue-comment" as const,
        path: null,
      };
      const watching = watch({ headSha: "aaaaaaaaaa", wakes: 2 });
      const progress = evaluatePullRequestWatch(watching, detail(), [queued]);
      assert.deepEqual(progress.changes, []);
      assert.equal(progress.next.remarksThrough, queued.createdAt);
      assert.deepEqual(progress.next.remarkIds, [queued.id]);
      assert.equal(progress.next.wakes, 2);
      assert.isFalse(progress.exhausted);
      assert.deepEqual(evaluatePullRequestWatch(progress.next, detail(), [queued]).changes, []);

      const outcome = {
        ...queued,
        body: codeRabbitReply("Review finished."),
        editedAt: "2026-10-02T12:07:00Z",
      };
      const finished = evaluatePullRequestWatch(progress.next, detail(), [outcome]);
      assert.deepEqual(finished.changes, [{ kind: "remarks", remarks: [outcome] }]);
      assert.equal(finished.next.wakes, 3);
      assert.deepEqual(evaluatePullRequestWatch(finished.next, detail(), [outcome]).changes, []);

      const late = remark("reviewer", queued.createdAt);
      const mixed = evaluatePullRequestWatch(watching, detail(), [queued, late]);
      assert.deepEqual(mixed.changes, [{ kind: "remarks", remarks: [late] }]);
      assert.deepEqual(mixed.next.remarkIds, [queued.id, late.id]);
    }
  });

  it("keeps other replies and outcomes actionable beside CodeRabbit review progress", () => {
    const bodies = [
      codeRabbitReply("Full review triggered.", "Actions performed"),
      codeRabbitReply("Unable to review.", "Action not completed"),
      codeRabbitReply("Here is the answer to your question."),
      "Review triggered.",
      codeRabbitReply("Review triggered.").replace(
        "<!-- This is an auto-generated reply by CodeRabbit -->",
        "",
      ),
    ];
    const comments = [
      ...bodies.map((body, index) => ({
        ...remark("coderabbitai[bot]", "2026-10-02T12:06:00Z", body),
        id: `coderabbit-${index}`,
      })),
      remark("other-bot[bot]", "2026-10-02T12:06:00Z", bodies[0]),
      remark("reviewer", "2026-10-02T12:06:00Z", bodies[0]),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: comments.slice(1) }]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("cuts a long remark in the wake message without splitting an emoji", () => {
    const body = `${"x".repeat(596)}🚀 and more`;
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.isTrue(text.isWellFormed());
    assert.include(text, `"${"x".repeat(596)}..."`);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
    [
      "tags in prose and a hidden comment",
      "<!-- state -->\n<details>\n<summary>Why</summary>\n\n<p>Guard this</p>, then <br/>retry.\n</details>",
      "Why Guard this , then retry.",
    ],
    [
      "type arguments",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
    ],
    [
      "code spans and fences",
      "Replace `<div>` with ``<span>``:\n~~~html\n<p>Done</p>\n~~~\r\nor\r\n```html\r\n<b>Done</b>\r\n```",
      "Replace `<div>` with ``<span>``: ~~~html <p>Done</p> ~~~ or ```html <b>Done</b> ```",
    ],
    [
      "indented code",
      "Use this replacement:\n\n    <div>\n      <span>Ready</span>\n    </div>\n\nKeep the <b>wrapper</b>.",
      "Use this replacement: <div> <span>Ready</span> </div> Keep the wrapper .",
    ],
    ["an indented continuation of an HTML block", "<div>\n    <span>Ready</span>\n</div>", "Ready"],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.include(text, `: "${quoted}" `);
  });

  it("reports a conflict once, until the branch is clean again", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "conflicting" }]);
    const { headSha: _unreadHead, ...headUnread } = conflicting;
    const unread = evaluatePullRequestWatch(first.next, headUnread, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(unread.next, conflicting, noRemarks).changes, []);
    const recomputing = evaluatePullRequestWatch(
      first.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(first.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);
    const pushed = { headSha: "bbbbbbbbbb" };
    const recomputed = evaluatePullRequestWatch(
      first.next,
      detail({ ...pushed, mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        recomputed.next,
        detail({ ...pushed, mergeability: "conflicting" }),
        noRemarks,
      ).changes,
      [{ kind: "conflicting" }],
    );
  });

  it("reports each merge queue removal once while the head checks stay green", () => {
    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const removed = (id: string, removedAt: string) =>
      detail({ ...green, mergeQueueRemoval: { id, removedAt, reason: "Merge conflict" } });

    const dropped = removed("first", "2026-10-02T12:10:00Z");
    const first = evaluatePullRequestWatch(watching, dropped, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
    const wake = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: first.next.headSha,
      report: first,
    });
    assert.deepEqual(wake.notification, {
      source: { kind: "monitor" },
      outcome: "failed",
      summary: "#1: removed from merge queue",
    });
    assert.deepEqual(evaluatePullRequestWatch(first.next, dropped, noRemarks).changes, []);
    // A read without queue news keeps the removal already told.
    const quiet = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(quiet.next, dropped, noRemarks).changes, []);

    const again = removed("second", "2026-10-02T12:20:00Z");
    assert.equal(evaluatePullRequestWatch(first.next, again, noRemarks).changes.length, 1);
    const before = removed("before", "2026-10-02T11:00:00Z");
    const baseline = evaluatePullRequestWatch(
      watch({ headSha: watching.headSha, passed: true, passedChecks: watching.passedChecks }),
      before,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    for (const prior of [watching, baseline.next]) {
      const skewed = evaluatePullRequestWatch(
        prior,
        removed("new", "2026-10-02T11:59:58Z"),
        noRemarks,
      );
      assert.deepEqual(skewed.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
      assert.deepEqual(
        evaluatePullRequestWatch(skewed.next, removed("new", "2026-10-02T11:59:58Z"), noRemarks)
          .changes,
        [],
      );
    }
  });

  it("reports a merge queue removal stamped in the second the watch started", () => {
    const watching = watch({ startedAt: "2026-10-02T12:00:00.500Z" });
    const removed = (removedAt: string) =>
      detail({ mergeQueueRemoval: { id: "first", removedAt, reason: "CI failed" } });
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T12:00:00Z"), noRemarks).changes,
      [{ kind: "merge-queue-removed", reason: "CI failed" }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T11:59:59Z"), noRemarks).changes,
      [],
    );
  });

  it("stays quiet when the queue lets go of a pull request by merging it", () => {
    const watching = evaluatePullRequestWatch(watch(), detail(), noRemarks).next;
    const merging = detail({
      mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
    });
    const read = evaluatePullRequestWatch(watching, merging, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.equal(read.next.mergeQueueRemovalId, "landed");
  });

  it("does not spend the comment wake limit on check results", () => {
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    const result = evaluatePullRequestWatch(
      tired,
      detail({ checks: [check("lint", "failure")] }),
      noRemarks,
    );
    assert.isFalse(result.exhausted);
    assert.equal(result.next.wakes, 0);
  });

  it("stops after the wake limit unless the head moves", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    assert.isTrue(evaluatePullRequestWatch(tired, detail(), comments).exhausted);
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), comments);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  const anHourLater = (
    first: ThreadPullRequestWatch,
    read: Detail,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const kinds: Array<ReadonlyArray<string>> = [];
    let current = first;
    for (let minute = 0; minute <= 60; minute += 10) {
      const { changes, next } = evaluate(current, read, noRemarks, minute * 60_000);
      kinds.push(changes.map((change) => change.kind));
      current = next;
    }
    return kinds;
  };

  it("does not tell a watch saved before the no-checks clock that its seen head has none", () => {
    // Such a watch may have seen this head's checks pending, which records nothing.
    const legacy = watch({ headSha: "aaaaaaaaaa" });
    assert.isTrue(anHourLater(legacy, detail({ checks: [] })).every((kinds) => kinds.length === 0));
    const pushed = anHourLater(legacy, detail({ headSha: "bbbbbbbbbb", checks: [] }));
    assert.deepEqual(pushed.flat(), ["no-checks"]);
    const unknown = detail({
      checks: [{ ...check("Workflow approval status", "action-required"), placeholder: true }],
    });
    const fresh = watch({ awaitingBaseline: "all" });
    assert.deepEqual(anHourLater(fresh, unknown).flat(), []);
    const unread = evaluate(fresh, unknown, noRemarks, 0);
    assert.deepEqual(
      evaluate(unread.next, detail({ checks: [] }), noRemarks, 60 * 60_000).changes,
      [{ kind: "no-checks", minutes: 60 }],
    );
  });

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      ["no-checks"],
    );
  });

  it("never reports missing checks on a host where an empty list says nothing", () => {
    const silent = detail({ capabilities: capabilities(false), checks: [] });
    assert.isTrue(anHourLater(watch(), silent).every((kinds) => kinds.length === 0));
  });

  it("counts checks as pending until every one, a review bot's included, has finished", () => {
    const pending = (checks: ReadonlyArray<PullRequestCheck>, from = watch()) =>
      evaluatePullRequestWatch(from, detail({ checks }), noRemarks).next.checksPending;
    const ci = { ...check("test", "success"), required: true };
    assert.isTrue(pending([ci, check("CodeRabbit", "pending")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "success")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "failure")]));
    assert.isFalse(pending([ci, check("deploy", "action-required")]));
    // A failed read keeps the last answer, as does one with only an unreadable approval check.
    assert.isFalse(pending([], watch({ headSha: "aaaaaaaaaa", checksPending: false })));
    const unreadable = { ...check("approvals", "action-required"), placeholder: true };
    assert.isTrue(pending([unreadable], watch({ headSha: "aaaaaaaaaa", checksPending: true })));
  });

  it("waits a while for a new head's checks on every host", () => {
    const pushed = (checksAlwaysReport: boolean) =>
      evaluatePullRequestWatch(
        watch({ headSha: "aaaaaaaaaa", checksPending: false }),
        detail({
          headSha: "bbbbbbbbbb",
          capabilities: capabilities(checksAlwaysReport),
          checks: [],
        }),
        noRemarks,
      ).next.checksPending;
    assert.isTrue(pushed(true));
    assert.isTrue(pushed(false));

    // Once the no-checks window passes, the watch stops waiting for them.
    for (const checksAlwaysReport of [true, false]) {
      let current = watch({ headSha: "aaaaaaaaaa" });
      for (const minute of [0, 20]) {
        current = evaluate(
          current,
          detail({
            headSha: "bbbbbbbbbb",
            capabilities: capabilities(checksAlwaysReport),
            checks: [],
          }),
          noRemarks,
          minute * 60_000,
        ).next;
      }
      assert.isFalse(current.checksPending);
    }

    // A watch with no answer waits on an empty list only while the no-checks clock runs.
    const unanswered = (checksAwaitedSince: string | null) =>
      evaluatePullRequestWatch(
        watch({ headSha: "bbbbbbbbbb", checksAwaitedSince }),
        detail({ headSha: "bbbbbbbbbb", checks: [] }),
        noRemarks,
      ).next.checksPending;
    assert.isFalse(unanswered(null));
    assert.isTrue(unanswered(STARTED));
  });

  // regression: #2553 `gh pr ready` reran the workflow on the same head, and its two-second
  // `PR gate` finished between sweeps, so a re-watch that began while CI ran never woke the thread
  it("wakes once when a same-head rerun's gate finishes between sweeps after a re-watch", () => {
    const draft = detail({
      headSha: HEAD,
      checks: [identified("PR gate", "success", "gate-1"), ...jobs("success")],
    });
    const told = evaluatePullRequestWatch(watch(), draft, noRemarks);
    assert.deepEqual(told.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(told.next.passedCheckIds, { "PR gate": "gate-1" });
    // The watch ended and started again while the host reported checks pending.
    const rewatched = watch({ ...told.next, checksPending: true, completionOwed: true });
    const running = detail({
      headSha: HEAD,
      checks: [hiddenGate("PR gate"), check("secrets", "pending"), check("prepare", "pending")],
      checksInProgress: true,
      supersededGateIds: { "PR gate": "gate-1" },
    });
    const first = evaluatePullRequestWatch(rewatched, running, noRemarks);
    assert.deepEqual(first.changes, []);
    assert.isFalse(first.next.passed);
    assert.isTrue(first.next.checksPending);
    assert.isTrue(first.next.completionOwed);
    assert.deepEqual(first.next.passedCheckIds, { "PR gate": "gate-1" });
    const fanout = detail({
      headSha: HEAD,
      checks: [hiddenGate("PR gate"), ...jobs("pending")],
      checksInProgress: true,
      supersededGateIds: { "PR gate": "gate-1" },
    });
    const rerunning = evaluatePullRequestWatch(first.next, fanout, noRemarks);
    assert.deepEqual(rerunning.changes, []);
    assert.isTrue(rerunning.next.checksPending);
    // The gate ran for two seconds and finished before the next sweep read the head again.
    const finished = detail({
      headSha: HEAD,
      checks: [identified("PR gate", "success", "gate-2"), ...jobs("success")],
    });
    const woke = evaluatePullRequestWatch(rerunning.next, finished, noRemarks);
    assert.deepEqual(woke.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(woke.next.passedCheckIds, { "PR gate": "gate-2" });
    assert.isUndefined(woke.next.completionOwed);
    assert.isFalse(woke.next.checksPending);
    assert.deepEqual(evaluatePullRequestWatch(woke.next, finished, noRemarks).changes, []);
  });

  it("wakes once when a continuous watch's same-head rerun finishes between sweeps", () => {
    const gate = (id: string) => identified("PR gate", "success", id);
    const green = detail({ checks: [gate("gate-1"), check("prepare", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    // Marking ready for review started a new run, read while its gate was still hidden.
    const hidden = detail({
      checks: [hiddenGate("PR gate"), check("prepare", "pending")],
      checksInProgress: true,
      supersededGateIds: { "PR gate": "gate-1" },
    });
    const rerun = evaluatePullRequestWatch(watching, hidden, noRemarks);
    assert.deepEqual(rerun.changes, []);
    assert.isFalse(rerun.next.passed);
    assert.deepEqual(rerun.next.passedCheckIds, { "PR gate": "gate-1" });
    const done = detail({ checks: [gate("gate-2"), check("prepare", "success")] });
    const woke = evaluatePullRequestWatch(rerun.next, done, noRemarks);
    assert.deepEqual(woke.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    // The whole rerun, gate included, can land between two sweeps.
    const unseen = evaluatePullRequestWatch(watching, done, noRemarks);
    assert.deepEqual(unseen.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(unseen.next, done, noRemarks).changes, []);
  });

  // regression: in-place "Re-run all jobs" with two required checks woke on the first one passing
  it.each([false, true])(
    "waits for every rerun required check, then wakes once (optional e2e pending: %s)",
    (e2ePending) => {
      const unit = (id: string, status: PullRequestCheck["status"]) =>
        identified("Unit Tests", status, id);
      const gate = (id: string) => identified("PR gate", "success", id);
      const e2e = (status: PullRequestCheck["status"]) => ({ ...check("e2e", status) });
      const settled = detail({
        checks: [unit("u1", "success"), gate("g1"), e2e("success")],
      });
      const watching = evaluatePullRequestWatch(watch(), settled, noRemarks).next;
      assert.deepEqual(watching.passedCheckIds, { "Unit Tests": "u1", "PR gate": "g1" });
      // Unit Tests#2 started while PR gate still shows the superseded run.
      const pending = e2ePending ? [e2e("pending")] : [];
      const started = detail({
        checks: [unit("u2", "pending"), gate("g1"), ...pending],
        checksInProgress: true,
      });
      const first = evaluatePullRequestWatch(watching, started, noRemarks);
      assert.deepEqual(first.changes, []);
      // Unit Tests#2 passed; PR gate's job has yet to be created, so the suite still runs.
      const halfway = detail({
        checks: [unit("u2", "success"), gate("g1"), ...pending],
        checksInProgress: true,
      });
      const second = evaluatePullRequestWatch(first.next, halfway, noRemarks);
      assert.deepEqual(second.changes, []);
      assert.isFalse(second.next.passed);
      assert.isTrue(second.next.checksPending);
      assert.deepEqual(second.next.passedCheckIds, { "Unit Tests": "u1", "PR gate": "g1" });
      const done = detail({
        checks: [unit("u2", "success"), gate("g2"), e2e("success")],
      });
      const woke = evaluatePullRequestWatch(second.next, done, noRemarks);
      assert.deepEqual(woke.changes, [{ kind: "checks-passed", count: 2, required: true }]);
      assert.deepEqual(woke.next.passedCheckIds, { "Unit Tests": "u2", "PR gate": "g2" });
      assert.deepEqual(evaluatePullRequestWatch(woke.next, done, noRemarks).changes, []);
      // "Re-run failed jobs" ran Unit Tests alone: the suite completing is the news.
      const completed = detail({
        checks: [unit("u2", "success"), gate("g1"), e2e("success")],
      });
      const partial = evaluatePullRequestWatch(second.next, completed, noRemarks);
      assert.deepEqual(partial.changes, [{ kind: "checks-passed", count: 2, required: true }]);
      assert.deepEqual(evaluatePullRequestWatch(partial.next, completed, noRemarks).changes, []);
    },
  );

  it("learns a watch saved before gate identities from a quiet read without waking", () => {
    const legacy = watch({ headSha: "aaaaaaaaaa", passed: true, passedChecks: ["PR gate"] });
    const green = detail({ checks: [identified("PR gate", "success", "g1")] });
    const backfilled = evaluatePullRequestWatch(legacy, green, noRemarks);
    assert.deepEqual(backfilled.changes, []);
    assert.deepEqual(backfilled.next.passedCheckIds, { "PR gate": "g1" });
    const reran = detail({ checks: [identified("PR gate", "success", "g2")] });
    assert.deepEqual(evaluatePullRequestWatch(backfilled.next, reran, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: true },
    ]);
  });

  it.each(["failure", "success"] as const)(
    "never re-announces a gate a watch without identities saw hidden, once the rerun's prepare ends %s",
    (prepare) => {
      const legacy = watch({ headSha: "aaaaaaaaaa", passed: true, passedChecks: ["PR gate"] });
      const hidden = detail({
        checks: [hiddenGate("PR gate"), check("prepare", "pending")],
        checksInProgress: true,
        supersededGateIds: { "PR gate": "g1" },
      });
      const first = evaluatePullRequestWatch(legacy, hidden, noRemarks);
      assert.deepEqual(first.changes, []);
      assert.deepEqual(first.next.passedCheckIds, { "PR gate": "g1" });
      // The rerun stopped before its own gate, so the superseded one is back.
      const restored = detail({
        checks: [identified("PR gate", "success", "g1"), check("prepare", prepare)],
      });
      const second = evaluatePullRequestWatch(first.next, restored, noRemarks);
      assert.deepEqual(
        second.changes.map((change) => change.kind),
        prepare === "failure" ? ["checks-failed"] : [],
      );
      assert.isTrue(second.next.passed);
      assert.deepEqual(evaluatePullRequestWatch(second.next, restored, noRemarks).changes, []);
    },
  );

  it("discharges a re-watch's owed completion wake once, whatever its reads show", () => {
    const gate = (id: string) => identified("PR gate", "success", id);
    const ended = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [gate("g1")] }),
      noRemarks,
    ).next;
    const rewatched = { ...ended, checksPending: true, completionOwed: true };
    // CI finished before the first read, having rerun the gate.
    const reran = evaluatePullRequestWatch(rewatched, detail({ checks: [gate("g2")] }), noRemarks);
    assert.deepEqual(reran.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.isUndefined(reran.next.completionOwed);
    // Only a label job ran, so the gate is the one already told.
    const labelled = detail({ checks: [gate("g1"), check("labeler", "success")] });
    const settled = evaluatePullRequestWatch(rewatched, labelled, noRemarks);
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.isUndefined(settled.next.completionOwed);
    assert.deepEqual(evaluatePullRequestWatch(settled.next, labelled, noRemarks).changes, []);
    // The first read lands in a gap between jobs, so the wake waits for one that can be trusted.
    const gap = detail({
      checks: [gate("g1"), check("prepare", "success")],
      checksInProgress: true,
    });
    const waiting = evaluatePullRequestWatch(rewatched, gap, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.isTrue(waiting.next.completionOwed);
    assert.isTrue(waiting.next.checksPending);
    const finished = evaluatePullRequestWatch(
      waiting.next,
      detail({ checks: [gate("g2"), check("prepare", "success")] }),
      noRemarks,
    );
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const unrerun = evaluatePullRequestWatch(
      waiting.next,
      detail({ checks: [gate("g1"), check("prepare", "success")] }),
      noRemarks,
    );
    assert.deepEqual(unrerun.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    // A fork's workflow found to await approval is news, owed wake or not.
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const forked = evaluatePullRequestWatch(
      rewatched,
      detail({ checks: [gate("g1"), approval] }),
      noRemarks,
    );
    assert.deepEqual(forked.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);
    assert.isTrue(forked.next.completionOwed);
  });

  it("keeps a re-watch's known failures and its no-checks deadline", () => {
    const known = watch({
      headSha: "aaaaaaaaaa",
      passed: true,
      passedChecks: ["PR gate"],
      passedCheckIds: { "PR gate": "g1" },
      failedChecks: ["lint"],
      checksPending: true,
      completionOwed: true,
      checksAwaitedSince: STARTED,
    });
    const failing = detail({
      checks: [identified("PR gate", "success", "g1"), check("lint", "failure")],
    });
    const quiet = evaluatePullRequestWatch(known, failing, noRemarks);
    assert.deepEqual(quiet.changes, []);
    assert.deepEqual(quiet.next.failedChecks, ["lint"]);
    assert.isTrue(quiet.next.completionOwed);
    // The deadline the last watch started still passes, on a read that shows no checks.
    const empty = evaluate(
      known,
      detail({ checks: [] }),
      noRemarks,
      Date.parse(STARTED) + 20 * 60_000,
    );
    assert.deepEqual(empty.changes, [{ kind: "no-checks", minutes: 20 }]);
    assert.isNull(empty.next.checksAwaitedSince);
    assert.isFalse(empty.next.checksPending);
  });

  it("keeps owed checks through a synthetic workflow row giving way to its jobs", () => {
    const required = { ...check("PR gate", "success"), required: true };
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [required, check("Pull Request Checks", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(first.next.owedChecks, ["Pull Request Checks"]);
    const churn = detail({ checks: [required, check("tests (1/10)", "pending")] });
    const waiting = evaluatePullRequestWatch(first.next, churn, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.deepEqual(waiting.next.owedChecks, ["Pull Request Checks"]);
    const done = detail({ checks: [required, check("tests (1/10)", "success")] });
    const finished = evaluatePullRequestWatch(waiting.next, done, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);
  });

  it("does not say the checks finished while a failed gate's suite still runs", () => {
    const lint = { ...check("lint", "failure"), required: true };
    const test = { ...check("test", "pending"), required: true };
    const failed = evaluatePullRequestWatch(watch(), detail({ checks: [lint, test] }), noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [lint] }]);
    assert.deepEqual(failed.next.owedChecks, ["lint"]);
    const green = { ...test, status: "success" as const };
    const gap = detail({ checks: [lint, green], checksInProgress: true });
    const waiting = evaluatePullRequestWatch(failed.next, gap, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.deepEqual(waiting.next.owedChecks, ["lint"]);
    const done = detail({ checks: [lint, green] });
    const finished = evaluatePullRequestWatch(waiting.next, done, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-finished", passed: 1, failing: [lint] }]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);
  });

  it("stays quiet when a masked check returns and wakes when a status context reruns", () => {
    const job = (id: string) => identified("ci/check", "success", id);
    const context = (id: string) => identified("ci/status", "success", id);
    const green = detail({ checks: [job("CR_1"), context("SC_1")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    assert.deepEqual(watching.passedCheckIds, { "ci/check": "CR_1", "ci/status": "SC_1" });
    const hidden = detail({
      checks: [hiddenGate("ci/check"), context("SC_1")],
      checksInProgress: true,
      supersededGateIds: { "ci/check": "CR_1" },
    });
    const masked = evaluatePullRequestWatch(watching, hidden, noRemarks);
    assert.deepEqual(masked.changes, []);
    assert.isFalse(masked.next.passed);
    // The rerun ended without running the job again, so the superseded check is back.
    const restored = evaluatePullRequestWatch(masked.next, green, noRemarks);
    assert.deepEqual(restored.changes, []);
    assert.isTrue(restored.next.passed);
    const reran = evaluatePullRequestWatch(
      restored.next,
      detail({ checks: [job("CR_1"), context("SC_2")] }),
      noRemarks,
    );
    assert.deepEqual(reran.changes, [{ kind: "checks-passed", count: 2, required: true }]);
  });

  it("waits for a complete check list before announcing a rerun", () => {
    const gate = (id: string) => identified("PR gate", "success", id);
    const watching = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [gate("g1")] }),
      noRemarks,
    ).next;
    const truncated = detail({ checks: [gate("g2")], checksTruncated: true });
    const unread = evaluatePullRequestWatch(watching, truncated, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.isTrue(unread.next.passed);
    assert.deepEqual(unread.next.passedCheckIds, { "PR gate": "g1" });
    const complete = detail({ checks: [gate("g2")] });
    assert.deepEqual(evaluatePullRequestWatch(unread.next, complete, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: true },
    ]);
  });

  it("waits out a gap before the first read of a head's checks, and while a suite has none yet", () => {
    const pushed = detail({
      headSha: "bbbbbbbbbb",
      checks: [check("secrets", "success"), check("prepare", "success")],
    });
    const gap = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      { ...pushed, checksInProgress: true },
      noRemarks,
    );
    assert.deepEqual(gap.changes, []);
    // The read still baselined failures and approvals, so only the gate's answer is left owed.
    assert.isUndefined(gap.next.awaitingBaseline);
    assert.isTrue(gap.next.checksPending);
    assert.isFalse(gap.next.passed);
    const done = evaluatePullRequestWatch(gap.next, pushed, noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.isUndefined(done.next.awaitingBaseline);
    // A suite that has created no check run yet is running, so the no-checks clock keeps waiting.
    const fresh = watch({ awaitingBaseline: "all" });
    const first = evaluate(fresh, detail({ checks: [] }), noRemarks, 0);
    const running = evaluate(
      first.next,
      detail({ checks: [], checksInProgress: true }),
      noRemarks,
      20 * 60_000,
    );
    assert.deepEqual(running.changes, []);
    assert.isTrue(running.next.checksPending);
    assert.deepEqual(
      evaluate(running.next, detail({ checks: [] }), noRemarks, 40 * 60_000).changes,
      [{ kind: "no-checks", minutes: 40 }],
    );
  });

  it.each(["pending", "failure"] as const)(
    "wakes when an external check recovers from %s on the same identity",
    (status) => {
      const app = (current: PullRequestCheck["status"]) => identified("app", current, "A1");
      const watching = evaluatePullRequestWatch(
        watch(),
        detail({ checks: [app("success")] }),
        noRemarks,
      ).next;
      const down = evaluatePullRequestWatch(watching, detail({ checks: [app(status)] }), noRemarks);
      assert.deepEqual(
        down.changes,
        status === "failure" ? [{ kind: "checks-failed", failed: [app("failure")] }] : [],
      );
      assert.isFalse(down.next.passed);
      assert.isUndefined(down.next.passedCheckIds);
      const recovered = evaluatePullRequestWatch(
        down.next,
        detail({ checks: [app("success")] }),
        noRemarks,
      );
      assert.deepEqual(recovered.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    },
  );

  // regression: a rerun that hid the gate for one read erased the wake the optional check owed
  it("keeps an owed completion through a masked gate, until every check settles", () => {
    const gate = identified("PR gate", "success", "g1");
    const e2e = (status: PullRequestCheck["status"]) => check("e2e", status);
    const early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [gate, e2e("pending")] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(early.next.owedChecks, ["e2e"]);
    assert.isUndefined(early.next.completionOwed);
    const masked = evaluatePullRequestWatch(
      early.next,
      detail({
        checks: [hiddenGate("PR gate"), e2e("pending")],
        checksInProgress: true,
        supersededGateIds: { "PR gate": "g1" },
      }),
      noRemarks,
    );
    assert.deepEqual(masked.changes, []);
    assert.isFalse(masked.next.passed);
    assert.isTrue(masked.next.completionOwed);
    const done = detail({ checks: [gate, e2e("success")] });
    const restored = evaluatePullRequestWatch(masked.next, done, noRemarks);
    assert.deepEqual(restored.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.isUndefined(restored.next.completionOwed);
    assert.deepEqual(evaluatePullRequestWatch(restored.next, done, noRemarks).changes, []);
    // The gate returns while the optional check still runs, which finishes on the next read.
    const back = evaluatePullRequestWatch(
      masked.next,
      detail({ checks: [gate, e2e("pending")] }),
      noRemarks,
    );
    assert.deepEqual(back.changes, []);
    assert.isTrue(back.next.completionOwed);
    const settled = evaluatePullRequestWatch(back.next, done, noRemarks);
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(settled.next, done, noRemarks).changes, []);
  });

  // regression: "Re-run all jobs" after a failed run announced the one required check that
  // passed before its skipped sibling's job existed, then again once that sibling ran
  it("waits for a skipped required check's rerun after a failed run, and wakes once", () => {
    const unit = (id: string, status: PullRequestCheck["status"]) =>
      identified("Unit Tests", status, id);
    const gate = (id: string, status: PullRequestCheck["status"] = "skipped") =>
      identified("PR gate", status, id);
    const e2e = (status: PullRequestCheck["status"]) => check("e2e", status);
    // The baseline hides the failure but records the skipped sibling's identity.
    const failed = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [unit("u1", "failure"), gate("g1")] }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, []);
    assert.deepEqual(failed.next.failedChecks, ["Unit Tests"]);
    assert.deepEqual(failed.next.passedCheckIds, { "PR gate": "g1" });
    // "Re-run all jobs": Unit Tests#2 passed, the suite is on e2e, and PR gate still shows the
    // skipped run it must rerun.
    const rerunning = detail({
      checks: [unit("u2", "success"), gate("g1"), e2e("pending")],
      checksInProgress: true,
    });
    const first = evaluatePullRequestWatch(failed.next, rerunning, noRemarks);
    const second = evaluatePullRequestWatch(first.next, rerunning, noRemarks);
    assert.deepEqual(first.changes, []);
    assert.deepEqual(second.changes, []);
    assert.isFalse(second.next.passed);
    assert.isTrue(second.next.checksPending);
    const done = detail({
      checks: [unit("u2", "success"), gate("g2", "success"), e2e("success")],
    });
    const woke = evaluatePullRequestWatch(second.next, done, noRemarks);
    assert.deepEqual(woke.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(woke.next.passedCheckIds, { "Unit Tests": "u2", "PR gate": "g2" });
    assert.deepEqual(evaluatePullRequestWatch(woke.next, done, noRemarks).changes, []);
    // A first run's required checks passing while an optional one still runs is news at once.
    const firstRun = evaluatePullRequestWatch(
      watch({ headSha: HEAD, checksPending: true }),
      detail({
        headSha: HEAD,
        checks: [unit("u1", "success"), gate("g1", "success"), e2e("pending")],
        checksInProgress: true,
      }),
      noRemarks,
    );
    assert.deepEqual(firstRun.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(firstRun.next.owedChecks, ["e2e"]);
  });

  // regression: a synthetic workflow row counted as a pending job, so the gap before the gate's
  // job existed announced the one required check already green
  it("waits out the gap a synthetic workflow row leaves before the gate registers", () => {
    const unit = identified("Unit Tests", "success", "u1");
    const workflow = { ...check("CI", "pending"), synthetic: true };
    const first = evaluatePullRequestWatch(
      watch({ headSha: "aaaaaaaaaa" }),
      detail({ checks: [unit, workflow], checksInProgress: true }),
      noRemarks,
    );
    assert.deepEqual(first.changes, []);
    assert.isFalse(first.next.passed);
    assert.isTrue(first.next.checksPending);
    const pending = evaluatePullRequestWatch(
      first.next,
      detail({ checks: [unit, identified("PR gate", "pending", "g1")] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const green = detail({ checks: [unit, identified("PR gate", "success", "g1")] });
    const woke = evaluatePullRequestWatch(pending.next, green, noRemarks);
    assert.deepEqual(woke.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(woke.next, green, noRemarks).changes, []);
  });

  // regression: a truncated read dropped the pending answer and the failure it could not show
  it("keeps a known failure and the pending answer through a truncated read", () => {
    const known = watch({ headSha: "aaaaaaaaaa", failedChecks: ["lint"], checksPending: true });
    const unread = evaluatePullRequestWatch(
      known,
      detail({ checks: [check("test", "success")], checksTruncated: true }),
      noRemarks,
    );
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(unread.next.failedChecks, ["lint"]);
    assert.isTrue(unread.next.checksPending);
    const complete = detail({ checks: [check("test", "success"), check("lint", "failure")] });
    const read = evaluatePullRequestWatch(unread.next, complete, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.deepEqual(read.next.failedChecks, ["lint"]);
  });

  // regression: a watch saved before gate identities learned only the check a read hid, so a
  // rerun that masked one of two required checks took the other's return for news
  it("learns every gate identity a watch saved before them was told, and still hears a new check", () => {
    const legacy = watch({ headSha: "aaaaaaaaaa", passed: true, passedChecks: ["gate", "status"] });
    const masked = detail({
      checks: [hiddenGate("gate"), identified("status", "success", "s1")],
      checksInProgress: true,
      supersededGateIds: { gate: "g1" },
    });
    const first = evaluatePullRequestWatch(legacy, masked, noRemarks);
    assert.deepEqual(first.changes, []);
    assert.deepEqual(first.next.passedCheckIds, { gate: "g1", status: "s1" });
    const restored = detail({
      checks: [identified("gate", "success", "g1"), identified("status", "success", "s1")],
    });
    const second = evaluatePullRequestWatch(first.next, restored, noRemarks);
    assert.deepEqual(second.changes, []);
    assert.isTrue(second.next.passed);
    // A required check the watch was never told is news, whatever it was told of the others.
    const grown = detail({
      checks: [
        identified("gate", "success", "g1"),
        identified("status", "success", "s1"),
        identified("extra", "success", "e1"),
      ],
    });
    const grew = evaluatePullRequestWatch(second.next, grown, noRemarks);
    assert.deepEqual(grew.changes, [{ kind: "checks-passed", count: 3, required: true }]);
    // It is news on the legacy watch's first read too, which knows only the names it was told.
    const firstGrew = evaluatePullRequestWatch(legacy, grown, noRemarks);
    assert.deepEqual(firstGrew.changes, [{ kind: "checks-passed", count: 3, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(firstGrew.next, grown, noRemarks).changes, []);
  });

  // regression: a first watch started while checks ran owed no wake, and `checks-reopen`
  // before its first read left it neither pending nor owed
  it.each(["success", "failure"] as const)(
    "a watch reopened before its first read wakes on a %s read",
    (status) => {
      const read = detail({ checks: [identified("PR gate", status, "g1")] });
      const fresh = watch({ awaitingBaseline: "all", completionOwed: true });
      const first = evaluatePullRequestWatch(fresh, read, noRemarks);
      assert.deepEqual(
        first.changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: true }]
          : [{ kind: "checks-failed", failed: [identified("PR gate", "failure", "g1")] }],
      );
      assert.isUndefined(first.next.completionOwed);
      assert.isUndefined(first.next.awaitingBaseline);
      assert.deepEqual(evaluatePullRequestWatch(first.next, read, noRemarks).changes, []);
    },
  );

  // regression: with no required checks, a re-posted advisory identity woke a settled watch
  it("with no required checks, a rerun wakes only a watch that expects one", () => {
    const build = (id: string) => ({ ...check("build", "success"), observationId: id });
    const told = evaluatePullRequestWatch(watch(), detail({ checks: [build("b1")] }), noRemarks);
    assert.deepEqual(told.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.deepEqual(told.next.passedCheckIds, { build: "b1" });
    // A re-watch with no answer yet, as one started after the checks settled, expects a rerun.
    const rewatched = { ...told.next, checksPending: undefined };
    const reran = evaluatePullRequestWatch(rewatched, detail({ checks: [build("b2")] }), noRemarks);
    assert.deepEqual(reran.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.deepEqual(reran.next.passedCheckIds, { build: "b2" });
    // A settled watch ignores advisory churn, a new name and a re-posted identity alike.
    const quiet = { ...told.next, checksPending: false };
    const churn = evaluatePullRequestWatch(
      quiet,
      detail({ checks: [build("b1"), check("advisory", "success")] }),
      noRemarks,
    );
    assert.deepEqual(churn.changes, []);
    const reposted = evaluatePullRequestWatch(quiet, detail({ checks: [build("b2")] }), noRemarks);
    assert.deepEqual(reposted.changes, []);
    assert.deepEqual(reposted.next.passedCheckIds, { build: "b2" });
  });

  // regression: a queued workflow's synthetic row counted as its job, which cleared the
  // no-checks clock before any job existed
  it("keeps the no-checks clock through a queued workflow's synthetic row", () => {
    const started = Date.parse(STARTED);
    const queued = detail({
      checks: [{ ...check("CI", "pending"), synthetic: true }],
      checksInProgress: true,
    });
    const first = evaluate(watch({ awaitingBaseline: "all" }), queued, noRemarks, started);
    assert.deepEqual(first.changes, []);
    assert.isTrue(first.next.checksPending);
    assert.isNotNull(first.next.checksAwaitedSince);
    // Cancelled before creating a job, the run leaves no check, and the clock runs out.
    const cancelled = evaluate(
      first.next,
      detail({ checks: [] }),
      noRemarks,
      started + 16 * 60_000,
    );
    assert.deepEqual(cancelled.changes, [{ kind: "no-checks", minutes: 16 }]);
    assert.isNull(cancelled.next.checksAwaitedSince);
    assert.isFalse(cancelled.next.checksPending);
  });

  // regression: a baseline kept through a gap between jobs hid a check that came to await
  // approval on the read after it
  it("baselines approvals through a gap, so a later one is news", () => {
    const unit = identified("Unit Tests", "success", "u1");
    const gap = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [unit], checksInProgress: true }),
      noRemarks,
    );
    assert.deepEqual(gap.changes, []);
    assert.isUndefined(gap.next.awaitingBaseline);
    assert.isTrue(gap.next.checksPending);
    const deploy = { ...check("deploy", "action-required"), url: run(1) };
    const held = evaluatePullRequestWatch(gap.next, detail({ checks: [unit, deploy] }), noRemarks);
    assert.deepEqual(held.changes, [{ kind: "checks-awaiting-approval", checks: [deploy] }]);
    assert.deepEqual(
      evaluatePullRequestWatch(held.next, detail({ checks: [unit, deploy] }), noRemarks).changes,
      [],
    );
    const lint = { ...check("lint", "failure"), required: true };
    const failed = evaluatePullRequestWatch(gap.next, detail({ checks: [unit, lint] }), noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [lint] }]);
  });

  // regression: a check named after an object property was never recorded, so it re-woke
  it.each(["__proto__", "toString"])(
    "records a required check named %s without re-waking",
    (name) => {
      const green = detail({ checks: [identified(name, "success", "id-1")] });
      const first = evaluatePullRequestWatch(watch(), green, noRemarks);
      assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
      assert.deepEqual(Object.entries(first.next.passedCheckIds ?? {}), [[name, "id-1"]]);
      const second = evaluatePullRequestWatch(first.next, green, noRemarks);
      assert.deepEqual(second.changes, []);
      assert.deepEqual(Object.entries(second.next.passedCheckIds ?? {}), [[name, "id-1"]]);
    },
  );

  // regression: a renamed required check was taken for a new one while it kept its identity
  it("does not take a renamed required check for a new one while its identity is known", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [identified("test", "success", "run-1")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const renamed = detail({ checks: [identified("CI / test", "success", "run-1")] });
    const second = evaluatePullRequestWatch(first.next, renamed, noRemarks);
    assert.deepEqual(second.changes, []);
    assert.deepEqual(second.next.passedCheckIds, { test: "run-1", "CI / test": "run-1" });
    const back = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [identified("test", "success", "run-1")] }),
      noRemarks,
    );
    assert.deepEqual(back.changes, []);
  });

  // regression: a pending re-watch whose first read masked the gate, then saw the rerun finish a
  // non-gating job only, never got the completion it owed
  it("discharges a pending re-watch's completion once its masked gate returns", () => {
    const rewatched = watch({
      headSha: "aaaaaaaaaa",
      passedCheckIds: { "PR gate": "g1" },
      checksPending: true,
      completionOwed: true,
    });
    const masked = detail({
      checks: [hiddenGate("PR gate"), check("labeler", "pending")],
      checksInProgress: true,
      supersededGateIds: { "PR gate": "g1" },
    });
    const first = evaluatePullRequestWatch(rewatched, masked, noRemarks);
    assert.deepEqual(first.changes, []);
    assert.isFalse(first.next.passed);
    assert.isTrue(first.next.completionOwed);
    // The rerun only ran a non-gating job, so the gate is the one already told.
    const settled = detail({
      checks: [identified("PR gate", "success", "g1"), check("labeler", "success")],
    });
    const second = evaluatePullRequestWatch(first.next, settled, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.isUndefined(second.next.completionOwed);
    assert.deepEqual(evaluatePullRequestWatch(second.next, settled, noRemarks).changes, []);
  });

  // regression: a failure GitHub's rollup reported past the 1,000-check read limit read as a
  // cut-short list of passing checks, so the watch kept waiting and never woke
  it("wakes on a failure the rollup reports beyond the read limit, then again once it clears", () => {
    const running = detail({
      headSha: HEAD,
      checks: jobs("pending", 1_200),
      checksTruncated: true,
      checksInProgress: true,
    });
    const first = evaluatePullRequestWatch(watch(), running, noRemarks);
    assert.deepEqual(first.changes, []);
    assert.isTrue(first.next.checksPending);
    const beyond = {
      name: "Checks beyond read limit",
      status: "failure" as const,
      description: "GitHub reported a failing check beyond the first 1,000 check contexts.",
      url: null,
    };
    const failing = detail({
      headSha: HEAD,
      checks: [...jobs("success", 1_000), beyond],
      checksTruncated: true,
    });
    const failed = evaluatePullRequestWatch(first.next, failing, noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [beyond] }]);
    assert.isFalse(failed.next.checksPending);
    assert.deepEqual(failed.next.failedChecks, [beyond.name]);
    assert.deepEqual(evaluatePullRequestWatch(failed.next, failing, noRemarks).changes, []);
    const cleared = detail({ headSha: HEAD, checks: jobs("success", 1_200) });
    const passed = evaluatePullRequestWatch(failed.next, cleared, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1_200, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, cleared, noRemarks).changes, []);
  });

  // regression: a queued workflow's synthetic row with no suite of its own let the no-checks
  // clock run out at minute 16, though the workflow had yet to create a job
  it("keeps waiting on a queued workflow's synthetic row alone, until the run is cancelled", () => {
    const started = Date.parse(STARTED);
    const queued = detail({ checks: [{ ...check("CI", "pending"), synthetic: true }] });
    const first = evaluate(watch({ awaitingBaseline: "all" }), queued, noRemarks, started);
    assert.deepEqual(first.changes, []);
    assert.isTrue(first.next.checksPending);
    assert.isNotNull(first.next.checksAwaitedSince);
    const waiting = evaluate(first.next, queued, noRemarks, started + 16 * 60_000);
    assert.deepEqual(waiting.changes, []);
    assert.isTrue(waiting.next.checksPending);
    assert.isNotNull(waiting.next.checksAwaitedSince);
    // Cancelled before creating a job, the run leaves no check, and the clock runs out.
    const cancelled = evaluate(
      waiting.next,
      detail({ checks: [] }),
      noRemarks,
      started + 17 * 60_000,
    );
    assert.deepEqual(cancelled.changes, [{ kind: "no-checks", minutes: 17 }]);
    assert.isNull(cancelled.next.checksAwaitedSince);
    assert.isFalse(cancelled.next.checksPending);
  });

  // regression: a required gate's rerun announcement dropped the failed optional check the
  // watch owed, so its recovery never woke the thread
  it("keeps owing a failed optional check through its gate's rerun, until it recovers", () => {
    const gate = (id: string) => identified("g", "success", id);
    const e2e = (status: PullRequestCheck["status"]) => check("e2e", status);
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [gate("g1"), e2e("pending")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(first.next.owedChecks, ["e2e"]);
    const failed = evaluatePullRequestWatch(
      first.next,
      detail({ checks: [gate("g1"), e2e("failure")] }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [e2e("failure")] }]);
    assert.deepEqual(failed.next.owedChecks, ["e2e"]);
    const reran = evaluatePullRequestWatch(
      failed.next,
      detail({ checks: [gate("g2"), e2e("failure")] }),
      noRemarks,
    );
    assert.deepEqual(reran.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(reran.next.owedChecks, ["e2e"]);
    const recovered = detail({ checks: [gate("g2"), e2e("success")] });
    const settled = evaluatePullRequestWatch(reran.next, recovered, noRemarks);
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(settled.next.owedChecks, []);
    assert.deepEqual(evaluatePullRequestWatch(settled.next, recovered, noRemarks).changes, []);
  });

  // regression: an unread read after a reopen answered that checks were not pending, so the
  // complete read's rerun was advisory churn to a watch that expected none
  it("keeps a reopened watch's answer open through an unread read, so the rerun still wakes", () => {
    const build = (id: string) => ({ ...check("build", "success"), observationId: id });
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const told = evaluatePullRequestWatch(
      watch({ headSha: HEAD }),
      detail({ headSha: HEAD, checks: [build("B1")] }),
      noRemarks,
    );
    assert.deepEqual(told.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.isFalse(told.next.checksPending);
    // Marked ready for review before the next read, so the answer is gone and a rerun is due.
    const reopened = { ...told.next, checksPending: undefined };
    const unread = evaluatePullRequestWatch(
      reopened,
      detail({ headSha: HEAD, checks: [build("B2"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unread.changes, []);
    assert.isUndefined(unread.next.checksPending);
    const complete = detail({ headSha: HEAD, checks: [build("B2")] });
    assert.deepEqual(evaluatePullRequestWatch(unread.next, complete, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);
  });

  // regression: a rerun's execution acknowledged under one display name was announced again
  // once the check was renamed back, since that name still held the superseded identity
  it("announces a rerun once, whatever display name its execution later takes", () => {
    const build = (name: string, id: string) => identified(name, "success", id);
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [build("build", "B1")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const renamed = evaluatePullRequestWatch(
      first.next,
      detail({ checks: [build("CI / build", "B1")] }),
      noRemarks,
    );
    assert.deepEqual(renamed.changes, []);
    const reran = evaluatePullRequestWatch(
      renamed.next,
      detail({ checks: [build("CI / build", "B2")] }),
      noRemarks,
    );
    assert.deepEqual(reran.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const back = detail({ checks: [build("build", "B2")] });
    assert.deepEqual(evaluatePullRequestWatch(reran.next, back, noRemarks).changes, []);
    assert.deepEqual(evaluatePullRequestWatch(reran.next, back, noRemarks).next.passedCheckIds, {
      build: "B2",
      "CI / build": "B2",
    });
  });

  // regression: a fast rerun that failed again under a new identity was taken for the failure
  // the watch already knew, by name
  it("wakes on a rerun that fails again under a new identity", () => {
    const build = (id: string) => identified("build", "failure", id);
    const first = evaluatePullRequestWatch(
      watch({ headSha: HEAD, checksPending: true }),
      detail({ headSha: HEAD, checks: [build("B1")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-failed", failed: [build("B1")] }]);
    assert.deepEqual(first.next.failedCheckIds, { build: "B1" });
    const again = evaluatePullRequestWatch(
      first.next,
      detail({ headSha: HEAD, checks: [build("B2")] }),
      noRemarks,
    );
    assert.deepEqual(again.changes, [{ kind: "checks-failed", failed: [build("B2")] }]);
    assert.deepEqual(again.next.failedCheckIds, { build: "B2" });
    const same = detail({ headSha: HEAD, checks: [build("B2")] });
    assert.deepEqual(evaluatePullRequestWatch(again.next, same, noRemarks).changes, []);
  });

  // regression: a failing check whose display name moved between workflows was woken twice,
  // though the execution was the one the watch already knew
  it("stays quiet when a known failure is renamed across workflows", () => {
    const failing = (name: string) => identified(name, "failure", "B1");
    const first = evaluatePullRequestWatch(
      watch({ headSha: HEAD, checksPending: true }),
      detail({ headSha: HEAD, checks: [failing("CI / build")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-failed", failed: [failing("CI / build")] }]);
    assert.deepEqual(first.next.failedCheckIds, { "CI / build": "B1" });
    const renamed = evaluatePullRequestWatch(
      first.next,
      detail({ headSha: HEAD, checks: [failing("build")] }),
      noRemarks,
    );
    assert.deepEqual(renamed.changes, []);
    assert.deepEqual(renamed.next.failedCheckIds, { build: "B1" });
    assert.deepEqual(renamed.next.failedChecks, ["build"]);
  });

  it("wakes on recovery after a fresh watch announces a truncated failure beyond the read limit", () => {
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({
        headSha: HEAD,
        checks: [check("job 1", "success")],
        checksTruncated: true,
        checksInProgress: true,
      }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    assert.isTrue(pending.next.checksPending);
    assert.equal(pending.next.awaitingBaseline, "checks");

    const beyond = {
      name: "Checks beyond read limit",
      status: "failure" as const,
      description: "GitHub reported a failing check beyond the first 1,000 check contexts.",
      url: null,
    };
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({
        headSha: HEAD,
        checks: [beyond, check("job 1", "success")],
        checksTruncated: true,
      }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [beyond] }]);
    assert.isFalse(failed.next.checksPending);
    assert.isTrue(failed.next.completionOwed);

    const recovered = evaluatePullRequestWatch(
      failed.next,
      detail({ headSha: HEAD, checks: [check("job 1", "success")] }),
      noRemarks,
    );
    assert.deepEqual(recovered.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.isUndefined(recovered.next.completionOwed);
  });

  it("keeps an owed optional failure across a display-name change during a required rerun", () => {
    const gate = (id: string) => ({
      ...check("PR gate", "success"),
      required: true,
      observationId: id,
    });
    const first = evaluatePullRequestWatch(
      watch(),
      detail({
        headSha: HEAD,
        checks: [gate("G1"), { ...check("e2e", "pending"), observationId: "E1" }],
      }),
      noRemarks,
    );
    assert.deepEqual(first.next.owedChecks, ["e2e"]);

    const e2eFailed = evaluatePullRequestWatch(
      first.next,
      detail({
        headSha: HEAD,
        checks: [gate("G1"), { ...check("e2e", "failure"), observationId: "E1" }],
      }),
      noRemarks,
    );
    assert.deepEqual(e2eFailed.next.owedChecks, ["e2e"]);
    assert.deepEqual(e2eFailed.next.failedCheckIds, { e2e: "E1" });

    // Gate reruns while the owed failure shifts display name from `e2e` to `CI / e2e`.
    const gateReran = evaluatePullRequestWatch(
      e2eFailed.next,
      detail({
        headSha: HEAD,
        checks: [gate("G2"), { ...check("CI / e2e", "failure"), observationId: "E1" }],
      }),
      noRemarks,
    );
    assert.deepEqual(gateReran.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(gateReran.next.owedChecks, ["CI / e2e"]);

    const recovered = evaluatePullRequestWatch(
      gateReran.next,
      detail({
        headSha: HEAD,
        checks: [gate("G2"), { ...check("CI / e2e", "success"), observationId: "E2" }],
      }),
      noRemarks,
    );
    assert.deepEqual(recovered.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("does not repeat checks-passed when a masked required check returns under a new display name", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({
        headSha: HEAD,
        checks: [{ ...check("test", "success"), required: true, observationId: "T1" }],
      }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const masked = evaluatePullRequestWatch(
      first.next,
      detail({
        headSha: HEAD,
        checks: [{ ...check("test", "pending"), required: true, url: null }],
        checksInProgress: true,
        supersededGateIds: { test: "T1" },
      }),
      noRemarks,
    );
    assert.deepEqual(masked.changes, []);
    assert.isFalse(masked.next.passed);

    const restoredRenamed = evaluatePullRequestWatch(
      masked.next,
      detail({
        headSha: HEAD,
        checks: [{ ...check("CI / test", "success"), required: true, observationId: "T1" }],
      }),
      noRemarks,
    );
    assert.deepEqual(restoredRenamed.changes, []);
    assert.isTrue(restoredRenamed.next.passed);
  });
});

describe("pullRequestWatchEndMessage", () => {
  const url = "https://git.cafe/pingdotgg/t3code/pull/7";
  const end = (overrides: Partial<Parameters<typeof pullRequestWatchEndMessage>[0]["detail"]>) =>
    pullRequestWatchEndMessage({
      number: 7,
      url,
      detail: { state: "merged", baseBranch: "main", ...overrides },
    });
  const mergeCommitSha = "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9";

  it("says how the pull request ended, with the merge commit and merger the host reports", () => {
    const merged = end({
      mergeCommitSha,
      mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
    });
    assert.equal(
      merged.text,
      `Pull request #7 (${url}) was merged into main by juliusmarminge as 3b2f958, so Hobotnica stopped watching it.`,
    );
    assert.deepEqual(merged.notification, {
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "#7: merged, stopped watching",
    });
    // GitCafe reports a merge made on GitHub without who made it.
    assert.equal(
      end({ mergeCommitSha }).text,
      `Pull request #7 (${url}) was merged into main as 3b2f958, so Hobotnica stopped watching it.`,
    );

    const closed = end({ state: "closed" });
    assert.equal(
      closed.text,
      `Pull request #7 (${url}) was closed without merging, so Hobotnica stopped watching it. If it is reopened, call watch_pull_request to watch it again.`,
    );
    assert.equal(closed.notification.summary, "#7: closed, stopped watching");
  });
});

describe("combinePullRequestWatchWakes", () => {
  const url = "https://github.com/acme/repo/pull/7";
  const makeUpdate = (kind: "checks-passed" | "conflicting") =>
    pullRequestWatchMessage({
      number: 7,
      url,
      baseBranch: "main",
      headSha: "abc1234",
      report: {
        changes: [
          kind === "checks-passed"
            ? { kind: "checks-passed", count: 1, required: true }
            : { kind: "conflicting" },
        ],
        next: watch(),
        exhausted: false,
      },
    });

  it("keeps singular closing for one PR and omits it when the watch ended", () => {
    const first = makeUpdate("checks-passed");
    const second = makeUpdate("conflicting");
    const samePr = combinePullRequestWatchWakes([first, second], {
      singlePullRequest: true,
      stillWatching: true,
    });
    assert.include(samePr.text, "This PR stays linked and watched");
    assert.notInclude(samePr.text, "Each PR Hobotnica still watches");
    assert.equal(samePr.notification.summary, "#7: checks passed; #7: merge conflict");
    assert.equal(samePr.notification.outcome, "failed");

    const ended = pullRequestWatchEndMessage({
      number: 7,
      url,
      detail: { state: "merged", baseBranch: "main" },
    });
    const combinedEnded = combinePullRequestWatchWakes([first, ended], {
      singlePullRequest: true,
      stillWatching: false,
    });
    assert.notInclude(combinedEnded.text, "This PR stays linked and watched");
    assert.notInclude(combinedEnded.text, "Each PR Hobotnica still watches");
    assert.include(combinedEnded.text, "so Hobotnica stopped watching it.");
  });
});
