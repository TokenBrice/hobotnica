import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  ProjectId,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type PullRequestCapabilities,
  type PullRequestRef,
  type ThreadPullRequestKey,
} from "@hobotnica/contracts";
import type { PullRequestProviderApi } from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";

import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import { makePullRequestCache } from "./PullRequestCache.ts";
import type { SupportedProject } from "./PullRequestProjectResolver.ts";
import { toPullRequestErrorWith } from "./PullRequestErrors.ts";

const TEST_CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: ["merge"],
  deleteBranch: false,
  updateMethods: ["merge"],
  search: false,
  mentions: false,
  referenceSigils: ["#"],
  viewedFiles: "host",
  review: {
    inlineComment: false,
    rangeComment: false,
    reply: false,
    resolve: false,
    verdicts: ["comment"],
  },
  reviewers: { request: false },
  edit: { changeRequest: false, comment: false, maintainerEdits: false },
  stacks: false,
  stackActions: false,
  stackAutoMerge: false,
  labels: false,
  checksAlwaysReport: true,
  withheldFileDiff: false,
};

describe("PullRequestCache forgetChangeRequestReads", () => {
  it.effect(
    "invalidate and refreshAfterTurn clear provider read cache and fetch fresh checks",
    () =>
      Effect.gen(function* () {
        let hostStatus: "pending" | "success" = "pending";
        let freshReadCalls = 0;
        const providerCache = new Map<string, "pending" | "success">();
        const forgottenScopes: Array<
          { readonly repository: string; readonly number?: number } | undefined
        > = [];

        const provider: PullRequestProviderApi = {
          kind: SourceControlProviderKind.make("github"),
          capabilities: TEST_CAPABILITIES,
          getViewer: () => Effect.succeed("octocat"),
          listChangeRequests: () =>
            Effect.succeed({ items: [], truncated: false, continues: false }),
          getChangeRequest: () => Effect.die("unused"),
          getChangeRequestActivity: () => Effect.die("unused"),
          getViewerPermissions: () => Effect.die("unused"),
          getDiff: () => Effect.die("unused"),
          runAction: () => Effect.die("unused"),
          comment: () => Effect.die("unused"),
          submitReview: () => Effect.die("unused"),
          setReviewerRequest: () => Effect.die("unused"),
          respondToThread: () => Effect.die("unused"),
          forgetChangeRequestReads: (scope) =>
            Effect.sync(() => {
              forgottenScopes.push(scope);
              if (scope === undefined) {
                providerCache.clear();
                return;
              }
              const repo = scope.repository.toLowerCase();
              if (scope.number === undefined) {
                for (const key of providerCache.keys()) {
                  if (key.startsWith(`${repo}#`)) providerCache.delete(key);
                }
                return;
              }
              providerCache.delete(`${repo}#${scope.number}`);
            }),
          getChangeRequestChecks: (input) =>
            Effect.sync(() => {
              const key = `${input.repository.toLowerCase()}#${input.number}`;
              const held = providerCache.get(key);
              if (held !== undefined) {
                return {
                  state: "open" as const,
                  checks: [{ name: "ci", status: held, description: null, url: null }],
                  workflowApprovalsRequired: 0,
                };
              }
              freshReadCalls++;
              providerCache.set(key, hostStatus);
              return {
                state: "open" as const,
                checks: [{ name: "ci", status: hostStatus, description: null, url: null }],
                workflowApprovalsRequired: 0,
              };
            }),
        };

        const projectId = ProjectId.make("p1");
        const projectShell: OrchestrationProjectShell = {
          id: projectId,
          title: "web",
          workspaceRoot: "/workspace/web",
          defaultModelSelection: null,
          repositoryIdentity: null,
          scripts: [],
          createdAt: "2026-07-01T00:00:00Z",
          updatedAt: "2026-07-01T00:00:00Z",
        };
        const supportedProject: SupportedProject = {
          cursorKey: "github.com acme/web",
          project: projectShell,
          api: provider,
          kind: SourceControlProviderKind.make("github"),
          repository: "acme/web",
          host: "github.com",
          remote: "github.com/acme/web",
          repositoryKey: null,
        };

        const registryLayer = Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.PullRequestProviderRegistry.of({
            kinds: [SourceControlProviderKind.make("github")],
            get: (kind) => (kind === "github" ? provider : null),
          }),
        );
        const readCacheLayer = Layer.succeed(
          PullRequestReadCache.PullRequestReadCache,
          PullRequestReadCache.PullRequestReadCache.of({
            get: (_key, compute) => compute,
            invalidate: () => Effect.void,
          }),
        );

        const stateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(16);
        const pullRequestRefreshes = yield* SubscriptionRef.make(0);
        const cache = yield* makePullRequestCache({
          requireProject: () => Effect.succeed(supportedProject),
          canonicalRef: <I extends PullRequestRef>(input: I) =>
            Effect.succeed({ ...input, host: "github.com" }),
          toPullRequestError: toPullRequestErrorWith(() => undefined),
          listUncached: () => Effect.die("unused"),
          summaryUncached: () => Effect.die("unused"),
          stackUncached: () => Effect.die("unused"),
          detailUncached: () => Effect.die("unused"),
          activityUncached: () => Effect.die("unused"),
          diffUncached: () => Effect.die("unused"),
          forgetViewers: Effect.void,
          stateChanges,
          pullRequestRefreshes,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(registryLayer, readCacheLayer, SourceControlRateLimit.layer),
          ),
        );

        const ref = { projectId, host: "github.com", repository: "acme/web", number: 7 };
        const initial = yield* cache.checks(ref);
        assert.strictEqual(initial?.checks[0]?.status, "pending");
        assert.strictEqual(freshReadCalls, 1);

        // Host updates checks; PR-scoped invalidate calls forgetChangeRequestReads and fetches fresh.
        hostStatus = "success";
        yield* cache.invalidate({ reference: ref });
        const afterInvalidate = yield* cache.checks(ref);
        assert.strictEqual(afterInvalidate?.checks[0]?.status, "success");
        assert.strictEqual(freshReadCalls, 2);

        // refreshAfterTurn calls forgetChangeRequestReads() with no scope and fetches fresh again.
        hostStatus = "pending";
        yield* cache.refreshAfterTurn(projectId);
        const afterTurn = yield* cache.checks(ref);
        assert.strictEqual(afterTurn?.checks[0]?.status, "pending");
        assert.strictEqual(freshReadCalls, 3);
        assert.deepStrictEqual(forgottenScopes, [{ repository: "acme/web", number: 7 }, undefined]);
      }),
  );
});
