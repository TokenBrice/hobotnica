import type { ProviderApprovalPushHooks } from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GitManager from "../../git/GitManager.ts";
import * as McpClientInput from "../McpClientInput.ts";
import { forgeFailure, PullRequestForgeError } from "./errors.ts";

export const isPushHooksUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);

const PUSH_HOOKS_DECLINED =
  "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.";
const PUSH_HOOKS_UNCONFIRMED =
  "Hobotnica has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
const PUSH_HOOKS_KEPT_CHANGING =
  "This repository's push hooks kept changing while approval was asked. Nothing was pushed.";
export const PUSH_HOOKS_SKIPPED =
  "The repository's push hooks were not run, because this client cannot ask a person to approve them.";

// Each request is followed by one push, so the last approval is tried too.
const PUSH_HOOKS_MAX_REQUESTS = 3;

/**
 * A request's state: the digest it asks about and which request of its call this is. A client
 * asked by a call's answer sends it back with the reply, so the count goes on where it stopped.
 * A client that sends back another count changes only how often its person is asked.
 */
const pushHooksRequestState = (hooks: GitManager.GitPushHooksUnapprovedError, request: number) =>
  `${pushHooksApprovalKey(hooks).join(" ")} ${request}`;
const pushHooksRequestOf = (state: string) => {
  const match = /^(.+) ([1-9]\d*)$/.exec(state);
  return match === null ? undefined : { digest: match[1]!, request: Number(match[2]) };
};

/**
 * What one approval is given for, and so what a client that remembers approvals remembers it by:
 * the contents of the named files. The request's state carries these whole and its text the
 * start of each, so edited files read differently and are asked about again.
 */
const pushHooksApprovalKey = (hooks: GitManager.GitPushHooksUnapprovedError) => [hooks.digest];

/** The branch and hooks one approval names, for a client that shows them as details. */
const pushHooksNamed = (
  cwd: string,
  hooks: GitManager.GitPushHooksUnapprovedError,
): ProviderApprovalPushHooks => ({
  branch: hooks.branch,
  // Hooks kept in the checkout read as the person knows them, such as `.husky/pre-push`.
  files: hooks.files.map((file) =>
    file.startsWith(cwd) && /^[\\/]/.test(file.slice(cwd.length))
      ? file.slice(cwd.length + 1)
      : file,
  ),
  commands: hooks.commands,
});

/** What the person approves: the push, the hooks named, and the start of the approval's key. */
const pushHooksQuestion = (
  { branch, files, commands: configured }: ProviderApprovalPushHooks,
  hooks: GitManager.GitPushHooksUnapprovedError,
) => {
  const list = (one: string, many: string, items: ReadonlyArray<string>) =>
    items.length === 0
      ? []
      : items.length === 1
        ? [`${one} ${items[0]}`]
        : [`${many} ${items.slice(0, -1).join(", ")} and ${items.at(-1)}`];
  // A command is quoted whole on one line, so it cannot read as part of the question.
  const commands = configured.map(({ name, command }) => `${name} (${JSON.stringify(command)})`);
  const named = [
    ...list("hook file", "hook files", files),
    ...list("configured hook", "configured hooks", commands),
  ].join(" and its ");
  const key = pushHooksApprovalKey(hooks)
    .map((part) => part.slice(0, 8))
    .join(" ");
  return `Push ${branch} and run this repository's ${named} (contents ${key})?`;
};

export type PushHooks = Parameters<
  GitManager.GitManager["Service"]["createPullRequest"]
>[0]["pushHooks"];

/** Creates the pull request once a person approves the hooks its push runs, asking as they change. */
export const createOnceApproved = Effect.fnUntraced(function* (
  cwd: string,
  create: (
    pushHooks: PushHooks,
  ) => Effect.Effect<
    GitManager.GitCreatePullRequestResult,
    PullRequestForgeError | GitManager.GitPushHooksUnapprovedError
  >,
) {
  // A client asked by the last call's answer is back with the reply. It is read before
  // any push: a decline pushes nothing, whatever the hooks are by now.
  const reply = yield* McpClientInput.answered("push-hooks");
  if (reply !== undefined && reply.answer !== "accepted") {
    return yield* new PullRequestForgeError({
      detail: reply.answer === "declined" ? PUSH_HOOKS_DECLINED : PUSH_HOOKS_UNCONFIRMED,
    });
  }
  const approved = reply === undefined ? undefined : pushHooksRequestOf(reply.state);
  let approvedDigest: string | null = approved?.digest ?? null;
  // A hook edited while the person reads the question is asked about again; the limit
  // bounds one that keeps changing.
  for (let requests = approved?.request ?? 0; ; requests++) {
    const outcome: GitManager.GitCreatePullRequestResult | GitManager.GitPushHooksUnapprovedError =
      yield* create({ approvedDigest }).pipe(
        Effect.catchTags({
          GitPushHooksUnapprovedError: (unapproved) => Effect.succeed(unapproved),
        }),
      );
    if (!isPushHooksUnapproved(outcome)) return { created: outcome, hooksSkipped: false };
    if (requests >= PUSH_HOOKS_MAX_REQUESTS) {
      return yield* new PullRequestForgeError({ detail: PUSH_HOOKS_KEPT_CHANGING });
    }
    const pushHooks = pushHooksNamed(cwd, outcome);
    const answer = yield* McpClientInput.askApproval({
      key: "push-hooks",
      state: pushHooksRequestState(outcome, requests + 1),
      message: pushHooksQuestion(pushHooks, outcome),
      pushHooks,
    });
    if (answer === "accepted") {
      approvedDigest = outcome.digest;
      continue;
    }
    if (answer === "unavailable") {
      const created = yield* create("off").pipe(
        Effect.catchTags({ GitPushHooksUnapprovedError: forgeFailure }),
      );
      return { created, hooksSkipped: true };
    }
    return yield* new PullRequestForgeError({
      detail:
        answer === "declined"
          ? PUSH_HOOKS_DECLINED
          : answer === "unconfirmed"
            ? PUSH_HOOKS_UNCONFIRMED
            : // Never read: the question is this call's answer.
              "Waiting for approval.",
    });
  }
});
