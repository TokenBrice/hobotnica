import { SourceControlProviderKind } from "@hobotnica/contracts";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  OrchestrationProjectShell,
  ProjectId,
  PullRequestReviewCapabilities,
  PullRequestReviewerCapabilities,
} from "@hobotnica/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@hobotnica/contracts/settings";
import type { ServerSettings } from "@hobotnica/contracts";
import * as ServerSettingsService from "../serverSettings.ts";
import { PullRequestOperationError } from "@hobotnica/contracts";

import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { SourceControlProvider } from "@hobotnica/source-control-core/server/SourceControlProvider";
import { isSshRemoteUrl } from "@hobotnica/shared/sourceControl";
import * as SourceControlRateLimit from "@hobotnica/source-control-core/server/SourceControlRateLimit";
import { fakePullRequestProvider } from "@hobotnica/source-control-testing/fakeSourceControlDriver";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderCheckLog,
  type PullRequestProviderApi,
} from "@hobotnica/source-control-core/server/PullRequestProvider";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import { resolveTarget } from "./pullRequestTarget.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

function project(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly remoteUrl?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? (input.provider === "gitlab" ? "gitlab.com" : "github.com");
  return {
    id: input.id as ProjectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: `${host}/${input.repository}`,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: input.remoteUrl ?? `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function changeRequest(number: number, updatedAt: string): ProviderChangeRequest {
  return {
    number,
    title: `Change request ${number}`,
    url: `https://host/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    reviewRequestLogins: [],
    labels: [],
  };
}

function hostedChangeRequest(body: string, additions = 1) {
  return {
    ...changeRequest(1, "2026-07-02T00:00:00Z"),
    body,
    additions,
    changedFiles: 2,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewerPermissions: {
      actions: ["merge"] as const,
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"] as const,
      requestReviewers: true,
    },
  };
}

it.effect("reads maintainer edits and changes them through the update command", () =>
  Effect.gen(function* () {
    let enabled = true;
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getChangeRequest: () =>
        Effect.succeed({ ...hostedChangeRequest("Body"), maintainerCanModify: enabled }),
      updateChangeRequest: (input) =>
        Effect.sync(() => {
          assert.strictEqual(input.title, undefined);
          assert.strictEqual(input.body, undefined);
          enabled = input.maintainerCanModify!;
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        {
          ...provider,
          capabilities: {
            ...provider.capabilities,
            edit: { changeRequest: true, comment: true, maintainerEdits: true },
          },
        },
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, true);
    yield* service.update({ ...ref, maintainerCanModify: false });
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, false);
  }),
);

it.effect(
  "carries a host's running suites, truncated check list, and superseded gates in detail",
  () =>
    Effect.gen(function* () {
      const hiddenGate = {
        name: "PR gate",
        status: "pending" as const,
        description: "Waiting for a newer workflow run.",
        url: null,
        required: true,
      };
      let running: Pick<
        ProviderChangeRequestDetail,
        "checks" | "checksInProgress" | "checksTruncated" | "supersededGateIds"
      > = {
        checks: [hiddenGate],
        checksInProgress: true,
        checksTruncated: true,
        supersededGateIds: { "PR gate": "CR_old" },
      };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("Body"), ...running }),
          }),
        ],
      });
      const ref = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        allowStale: false,
      };
      const rerun = yield* service.detail(ref, { bypassCache: true });
      assert.deepStrictEqual(rerun.checks, [hiddenGate]);
      assert.strictEqual(rerun.checksInProgress, true);
      assert.strictEqual(rerun.checksTruncated, true);
      assert.deepStrictEqual(rerun.supersededGateIds, { "PR gate": "CR_old" });
      // A host that reports none of them leaves all three out.
      running = { checks: [] };
      const quiet = yield* service.detail(ref, { bypassCache: true });
      assert.deepStrictEqual(quiet.checks, []);
      assert.isUndefined(quiet.checksInProgress);
      assert.isUndefined(quiet.checksTruncated);
      assert.isUndefined(quiet.supersededGateIds);
    }),
);

it.effect("refuses maintainer edits on a host without the capability", () =>
  Effect.gen(function* () {
    let writes = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateChangeRequest: () =>
            Effect.sync(() => {
              writes += 1;
            }),
        }),
      ],
    });
    const result = yield* service
      .update({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        maintainerCanModify: false,
      })
      .pipe(Effect.flip);
    assert.strictEqual(result._tag, "PullRequestOperationError");
    assert.strictEqual(writes, 0);
  }),
);

function unusable(provider: SourceControlProviderKind, reason: "missing-tool" | "unauthenticated") {
  return new PullRequestProviderError({
    provider,
    operation: "getViewer",
    reason,
    detail: `${provider} is not usable.`,
  });
}

const requestFailed = new PullRequestProviderError({
  provider: SourceControlProviderKind.make("github"),
  operation: "listChangeRequests",
  reason: "failed",
  detail: "HTTP 404",
});

const FULL_REVIEW: PullRequestReviewCapabilities = {
  inlineComment: true,
  reply: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
};

const FULL_REVIEWERS: PullRequestReviewerCapabilities = { request: true };

// Like Azure DevOps, whose repository names repeat across organizations and projects.
const keyedByCanonicalKey = {
  repositoryKey: ({ canonicalKey }: { readonly canonicalKey: string }) => canonicalKey,
};

/** A host whose SSH remotes name an alias, so discovery says which server serves them. */
const sshAliasHost = {
  resolveRemoteWebHost: ({ cwd, context, resolveContext }) =>
    isSshRemoteUrl(context.remoteUrl)
      ? resolveContext({
          cwd,
          context: {
            ...context,
            provider: { kind: SourceControlProviderKind.make("unknown"), name: "", baseUrl: "" },
          },
        }).pipe(
          Effect.map((resolved) =>
            resolved === null || resolved.provider.kind === "unknown"
              ? null
              : new URL(resolved.provider.baseUrl).host,
          ),
        )
      : Effect.succeed(null),
} as SourceControlProvider["Service"];

function makeService(input: {
  readonly settings?: ServerSettings;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly providers: ReadonlyArray<PullRequestProviderApi>;
  readonly resolveHandle?: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolveHandle"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly onProjectRead?: () => void;
}) {
  // Build in the test scope; per-call Effect.provide would close the marks database on service acquisition.
  return Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed(input.settings ?? DEFAULT_SERVER_SETTINGS),
        }),
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders(input.providers),
        ),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
          resolveHandle:
            input.resolveHandle ?? (() => Effect.die("Unexpected provider refinement")),
          get: (kind) =>
            Effect.succeed(
              kind === "forgejo" ? sshAliasHost : ({} as SourceControlProvider["Service"]),
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          listShells: (options) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              return input.projects.filter(
                (project) => options?.projectIds?.includes(project.id) ?? true,
              );
            }),
          getShell: (projectId) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              return Option.fromNullishOr(input.projects.find((p) => p.id === projectId));
            }),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: input.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
        }),
        SourceControlRateLimit.layer,
        Layer.effect(PullRequestReadCache.PullRequestReadCache, PullRequestReadCache.make).pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(layerNodePlatform),
        ),
      ),
    ),
    (context) => Effect.provideContext(PullRequestService.make, context),
  );
}

it.effect("lists GitHub Enterprise PRs for a stored unknown repository after host discovery", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "enterprise",
          workspaceRoot: "/repo",
          repository: "team/project",
          provider: SourceControlProviderKind.make("unknown"),
          host: "code.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host, repository }) => {
            assert.strictEqual(host, "code.example.test");
            assert.strictEqual(repository, "team/project");
            return Effect.succeed({
              items: [changeRequest(42, "2026-07-05T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
      resolveHandle: ({ context }) => {
        assert.ok(context);
        return Effect.succeed({
          context: {
            ...context,
            provider: {
              ...context.provider,
              kind: SourceControlProviderKind.make("github"),
              name: "GitHub Self-Hosted",
            },
          },
          provider: undefined as never,
        });
      },
    });
    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      result.entries.map(({ host, number }) => [host, number]),
      [["code.example.test", 42]],
    );
    // Agents get the forge tools only where the host is one T3 reads.
    assert.isTrue(yield* service.servesProject("p1" as ProjectId));
    assert.isFalse(yield* service.servesProject("p2" as ProjectId));
    // ...and those tools build PR URLs through the same refined forge.
    const target = yield* resolveTarget(
      { repository: "team/project", number: 42 },
      yield* service.addressedProject("p1" as ProjectId),
    );
    assert.strictEqual(target.url, "https://code.example.test/team/project/pull/42");
  }),
);

it.effect("derives a legacy repository host after refining its provider", () =>
  Effect.gen(function* () {
    const current = project({
      id: "p1",
      title: "legacy self-hosted",
      workspaceRoot: "/gitlab",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const identity = current.repositoryIdentity!;
    const legacy = {
      ...current,
      repositoryIdentity: {
        locator: identity.locator,
        provider: identity.provider,
        displayName: identity.displayName,
      },
    } as unknown as OrchestrationProjectShell;
    const service = yield* makeService({
      projects: [legacy],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ context }) =>
        Effect.succeed({
          context: {
            ...context!,
            provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
          },
          provider: undefined as never,
        }),
    });

    const result = yield* service.list({ state: "open", host: "gitlab" });

    assert.strictEqual(result.providers[0]?.host, "gitlab");
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("tries another checkout when provider refinement remains unknown", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const selfHosted = project({
      id: "p1",
      title: "self-hosted",
      workspaceRoot: "/gone",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const service = yield* makeService({
      projects: [selfHosted, { ...selfHosted, id: "p2" as ProjectId, workspaceRoot: "/healthy" }],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ cwd, context }) => {
        asked.push(cwd);
        return cwd === "/gone"
          ? Effect.succeed({ context: context!, provider: undefined as never })
          : Effect.succeed({
              context: {
                ...context!,
                provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
              },
              provider: undefined as never,
            });
      },
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, ["/gone", "/healthy"]);
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("reads nothing from a host with no implementation, but reports it", () =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "notes", workspaceRoot: "/b" }),
        project({
          id: "p3",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            listed.push(input.repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(listed, ["pingdotgg/t3code"]);
    assert.strictEqual(result.entries[0]?.provider, "github");
    assert.deepStrictEqual(
      result.providers.map((summary) => ({
        kind: summary.kind,
        configured: summary.configured,
        projectCount: summary.projectCount,
      })),
      [
        { kind: SourceControlProviderKind.make("github"), configured: true, projectCount: 1 },
        { kind: SourceControlProviderKind.make("gitlab"), configured: false, projectCount: 1 },
      ],
    );
  }),
);

it.effect("reads nothing from a host its provider does not serve, but reports it", () =>
  Effect.gen(function* () {
    const reached = new Set<string>();
    const bitbucket = (id: string, host: string) =>
      project({
        id,
        title: host,
        workspaceRoot: `/${id}`,
        repository: "proj/repo",
        provider: SourceControlProviderKind.make("bitbucket"),
        host,
      });
    const service = yield* makeService({
      projects: [bitbucket("p1", "bitbucket.org"), bitbucket("p2", "bitbucket.example.com")],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
          servesHost: (host) => host === "bitbucket.org",
          getViewer: ({ host }) => {
            reached.add(host ?? "");
            return Effect.succeed("bilal");
          },
          listChangeRequests: ({ host }) => {
            reached.add(host);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual([...reached], ["bitbucket.org"]);
    assert.deepStrictEqual(
      result.providers.map(({ host, configured, detail }) => ({ host, configured, detail })),
      [
        { host: "bitbucket.org", configured: true, detail: null },
        {
          host: "bitbucket.example.com",
          configured: false,
          detail: "This host cannot be browsed here yet.",
        },
      ],
    );
  }),
);

it.effect("says where each repository carries on, and from nothing it has run out of", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: repository === "pingdotgg/t3code",
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|1",
    });
  }),
);

it.effect("uses a provider's raw cursor advance when it consumed malformed rows", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(7, "2026-07-02T00:00:00Z")],
              truncated: true,
              cursorAdvance: 4,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "dev.azure.com dev.azure.com/acme/web": "2026-07-02T00:00:00Z|4|7",
    });
  }),
);

it.effect(
  "continues a timestamp-paged host's listings through tied timestamps and terminates",
  () =>
    Effect.gen(function* () {
      const boundary = "2026-10-12T00:00:00.000Z";
      const older = "2026-10-11T00:00:00.000Z";
      const rows = [1, 2, 3, 4, 5].map((number) =>
        changeRequest(number, number <= 3 ? boundary : older),
      );
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/w",
            repository: "acme/web",
            provider: "bitbucket",
            host: "bitbucket.org",
          }),
        ],
        providers: [
          // Pages the way Bitbucket does: inclusively by update time, excluding rows already sent.
          fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
            listChangeRequests: ({ cursor, limit }) =>
              Effect.sync(() => {
                const seen = new Set(cursor?.seenAt ?? []);
                const matching = rows.filter(
                  (row) =>
                    (cursor === undefined || row.updatedAt <= cursor.updatedBefore) &&
                    !seen.has(row.number),
                );
                return {
                  items: matching.slice(0, limit),
                  truncated: matching.length > limit,
                  continues: true,
                };
              }),
          }),
        ],
      });
      let page = yield* service.list({ state: "open", limit: 2 });
      assert.deepStrictEqual(
        page.entries.map((entry) => entry.number),
        [1, 2],
      );
      for (const expected of [[3, 4], [5]]) {
        assert.isTrue(page.truncated);
        assert.isNotEmpty(page.nextCursors);
        page = yield* service.list({ state: "open", limit: 2, cursors: page.nextCursors });
        assert.deepStrictEqual(
          page.entries.map((entry) => entry.number),
          expected,
        );
      }
      assert.isFalse(page.truncated);
      assert.deepStrictEqual(page.nextCursors, {});
    }),
);

it.effect("keeps a row already sent at the boundary instant from arriving twice", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
                changeRequest(9, "2026-07-01T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|7" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [8, 9],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-01T00:00:00Z|3|9",
    });
  }),
);

it.effect("keeps the earlier exclusions when a slice ends on the instant it began on", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|6" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [7, 8],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|3|6,7,8",
    });
  }),
);

it.effect("calls a transient viewer failure a failed operation, not a signed-out CLI", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("reports an unusable host over a merely failing one", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          unavailableRequirement: {
            missing: "Install glab.",
            unauthenticated: "Run glab auth login.",
          },
          getViewer: () =>
            Effect.fail(unusable(SourceControlProviderKind.make("gitlab"), "missing-tool")),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    if (error._tag === "PullRequestUnavailableError") {
      assert.strictEqual(error.requirement, "Install glab.");
    }
    assert.strictEqual(error.message, "Install glab.");
  }),
);

it.effect("names the refused credential instead of the generic sign-in requirement", () =>
  Effect.gen(function* () {
    const github = SourceControlProviderKind.make("github");
    const listWith = (failure: { readonly accessHint?: string }) =>
      makeService({
        projects: [
          project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(github, {
            unavailableRequirement: {
              missing: "Install gh.",
              unauthenticated: "Run gh auth login.",
            },
            getViewer: () =>
              Effect.fail(
                new PullRequestProviderError({
                  provider: github,
                  operation: "getViewer",
                  reason: "unauthenticated",
                  detail: "HTTP 401",
                  ...failure,
                }),
              ),
          }),
        ],
      }).pipe(
        Effect.flatMap((service) => service.list({ state: "open" })),
        Effect.flip,
      );

    const accessHint = "GitHub refused the token saved in Settings for github.com.";
    const refused = yield* listWith({ accessHint });
    assert.strictEqual(refused.message, accessHint);
    assert.strictEqual(
      refused._tag === "PullRequestUnavailableError" ? refused.requirement : null,
      accessHint,
    );
    assert.strictEqual(refused.listResult?.providers[0]?.detail, accessHint);
    assert.strictEqual((yield* listWith({})).message, "Run gh auth login.");
  }),
);

it.effect("tells two hosts of one kind apart in the switcher and the filter", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "on github.com", workspaceRoot: "/a", repository: "ping/one" }),
        project({
          id: "p2",
          title: "on the enterprise install",
          workspaceRoot: "/b",
          repository: "ping/two",
          host: "ghe.example.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host }) =>
            Effect.succeed({
              items: host === "ghe.example.com" ? [changeRequest(2, "2026-07-05T00:00:00Z")] : [],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const all = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      all.providers.map((summary) => [summary.host, summary.kind, summary.projectCount]),
      [
        ["github.com", "github", 1],
        ["ghe.example.com", "github", 1],
      ],
    );

    const scoped = yield* service.list({ state: "open", host: "ghe.example.com" });
    assert.deepStrictEqual(
      scoped.entries.map((entry) => [entry.host, entry.number]),
      [["ghe.example.com", 2]],
    );
  }),
);

it.effect("retains an unavailable host's summary when it is the only queried host", () =>
  Effect.gen(function* () {
    for (const reason of ["missing-tool", "unauthenticated"] as const) {
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getViewer: () =>
              Effect.fail(unusable(SourceControlProviderKind.make("github"), reason)),
          }),
        ],
      });

      for (const filter of [{}, { host: "github.com" }]) {
        const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PullRequestUnavailableError");
        assert.strictEqual(
          error._tag === "PullRequestUnavailableError" ? error.reason : null,
          reason === "missing-tool" ? "cli-missing" : "cli-unauthenticated",
        );
        assert.isDefined(error.listResult);
        const result = error.listResult!;
        assert.deepStrictEqual(result.entries, []);
        assert.deepStrictEqual(result.viewers, {});
        assert.deepStrictEqual(
          result.providers.map(({ host, configured, projectIds }) => ({
            host,
            configured,
            projectIds: projectIds?.map(String),
          })),
          [{ host: "github.com", configured: false, projectIds: undefined }],
        );
        assert.strictEqual(result.providers[0]?.detail?.includes("github"), true);
        assert.deepStrictEqual(
          result.errors.map(({ projectId }) => projectId),
          ["p1"],
        );
      }
    }
  }),
);

it.effect("retains a Bitbucket host summary when the provider rejects saved credentials", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
      getViewer: () =>
        Effect.fail(
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("bitbucket"),
            operation: "getViewer",
            reason: "failed",
            detail: "HTTP 403",
          }),
        ),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "bitbucket",
          title: "Widget",
          workspaceRoot: "/widget",
          repository: "acme/widget",
          provider: "bitbucket",
          host: "bitbucket.org",
        }),
      ],
      providers: [provider],
    });
    for (const filter of [{}, { host: "bitbucket.org" }]) {
      const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.isDefined(error.listResult);
      const result = error.listResult!;
      assert.deepStrictEqual(
        result.providers.map(({ host, configured, projectIds }) => ({
          host,
          configured,
          projectIds: projectIds?.map(String),
        })),
        [{ host: "bitbucket.org", configured: false, projectIds: undefined }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["bitbucket"],
      );
    }
  }),
);

it.effect("reads a repository once when several worktrees share it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "t3code worktree",
          workspaceRoot: "/b",
          repository: "PingDotGG/T3Code",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => {
            calls += 1;
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(calls, 1);
    assert.strictEqual(result.entries.length, 1);
    assert.isUndefined(result.providers[0]?.projectIds);
  }),
);

it.effect("keeps healthy repositories when one of them cannot be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "broken", workspaceRoot: "/b", repository: "pingdotgg/broken" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) =>
            input.repository === "pingdotgg/broken"
              ? Effect.fail(requestFailed)
              : Effect.succeed({
                  items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: true,
                }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(
      result.errors.map((error) => error.projectTitle),
      ["broken"],
    );
  }),
);

it.effect("tries another workspace on the same host for the viewer", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "broken", workspaceRoot: "/broken", repository: "acme/one" }),
        project({ id: "p2", title: "healthy", workspaceRoot: "/healthy", repository: "acme/two" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) =>
            input.cwd === "/healthy"
              ? Effect.succeed("bilal")
              : Effect.fail(unusable(SourceControlProviderKind.make("github"), "missing-tool")),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.strictEqual(result.viewers["github.com"], "bilal");
  }),
);

it.effect("refuses an action the host never claimed it could run", () =>
  Effect.gen(function* () {
    let ran = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close"],
            mergeMethods: ["merge"],
            search: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          runAction: () => {
            ran = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "reopen",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(ran);
  }),
);

it.effect(
  "asks to remove agent credits on merge only from a host that rewrites merge messages",
  () =>
    Effect.gen(function* () {
      const asked: Array<boolean | undefined> = [];
      const runAction: PullRequestProviderApi["runAction"] = (input) =>
        Effect.sync(() => {
          asked.push(input.removeAgentCreditsOnMerge);
        });
      for (const rewrites of [true, false]) {
        const service = yield* makeService({
          settings: { ...DEFAULT_SERVER_SETTINGS, removeAgentCreditsOnMerge: true },
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          ],
          providers: [
            fakePullRequestProvider(SourceControlProviderKind.make("github"), {
              runAction,
              getChangeRequestSummary: () =>
                Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
              ...(rewrites ? { mergeMessageRewrite: (message: string) => message } : {}),
            }),
          ],
        });
        yield* service.runAction({
          projectId: "p1" as ProjectId,
          repository: "acme/web",
          number: 1,
          action: "merge",
        });
      }
      assert.deepStrictEqual(asked, [true, undefined]);
    }),
);

it.effect(
  "reads logs of the failing checks, or of the one named, and names the checks it lacks",
  () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = [];
      const reran: Array<ReadonlyArray<string>> = [];
      let failing = 0;
      const check = (name: string, status: "success" | "failure" | "cancelled") => ({
        name,
        status,
        description: null,
        url: `https://github.com/acme/web/runs/${name.length}`,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open",
                checks: [
                  check("Lint", "success"),
                  check("Test", "failure"),
                  check("E2E", "cancelled"),
                  ...Array.from({ length: failing }, (_, index) =>
                    check(`Shard ${index}`, "failure"),
                  ),
                ],
              }),
            rerunChecks: (input) =>
              Effect.sync(() => {
                reran.push(input.checks.map((entry) => entry.name));
                return [];
              }),
            getCheckLogs: (input) =>
              Effect.sync(() => {
                asked.push(input.checks.map((entry) => entry.name));
                return input.checks.map((entry) => ({
                  ...entry,
                  log: "boom",
                  truncated: false,
                  detail: null,
                }));
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.checkLogs({ ...reference, tailLines: 50 });
      yield* service.checkLogs({ ...reference, check: "lIn", tailLines: 50 });
      // ci_rerun matches names as ci_logs does, refuses ambiguous substrings, and an exact name re-runs only that check.
      yield* service.rerunChecks({ ...reference, check: "lIn" });
      const ambiguous = yield* Effect.flip(service.rerunChecks({ ...reference, check: "t" }));
      assert.include(ambiguous.message, "Lint, Test");
      yield* service.rerunChecks({ ...reference, check: "test" });
      const refused = yield* Effect.flip(service.rerunChecks({ ...reference, check: "Deploy" }));
      assert.include(refused.message, "No check matches Deploy");
      assert.deepStrictEqual(reran, [["Lint"], ["Test"]]);
      const missing = yield* Effect.flip(
        service.checkLogs({ ...reference, check: "Deploy", tailLines: 50 }),
      );
      assert.deepStrictEqual(asked, [["Test", "E2E"], ["Lint"]]);
      assert.include(missing.message, "Lint, Test, E2E");

      failing = 6;
      asked.length = 0;
      const many = yield* service.checkLogs({ ...reference, tailLines: 50 });
      // The host is asked for five; the other three come back unread, by name.
      assert.lengthOf(asked[0] ?? [], 5);
      assert.deepStrictEqual(
        many.map((log) => [log.name, log.log]),
        [
          ["Test", "boom"],
          ["E2E", "boom"],
          ["Shard 0", "boom"],
          ["Shard 1", "boom"],
          ["Shard 2", "boom"],
          ["Shard 3", null],
          ["Shard 4", null],
          ["Shard 5", null],
        ],
      );
      assert.include(many.at(-1)?.detail ?? "", "Ask for this check by name");
    }),
);

it.effect("defaults the ci_logs mode and caps the returned log text", () =>
  Effect.gen(function* () {
    const seen: Array<{ readonly failedStepOnly?: boolean; readonly tailLines: number }> = [];
    const returned: Array<string> = [];
    const check = (name: string, status: "success" | "failure" | "cancelled") => ({
      name,
      status,
      description: null,
      url: `https://github.com/acme/web/runs/${name.length}`,
    });
    let checks = [check("Test", "failure"), check("E2E", "cancelled"), check("Lint", "success")];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestChecks: () => Effect.succeed({ state: "open", checks }),
          getCheckLogs: (input) =>
            Effect.sync(() => {
              seen.push({
                ...(input.failedStepOnly === undefined
                  ? {}
                  : { failedStepOnly: input.failedStepOnly }),
                tailLines: input.tailLines,
              });
              return input.checks.map((entry, index) => ({
                ...entry,
                log: returned[index] ?? "boom",
                truncated: false,
                detail: null,
              }));
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    yield* service.checkLogs({ ...reference });
    // Naming a failed check keeps the failed-step default; a passing one reads its tail.
    yield* service.checkLogs({ ...reference, check: "test" });
    yield* service.checkLogs({ ...reference, check: "lint" });
    yield* service.checkLogs({ ...reference, failedStepOnly: false });
    yield* service.checkLogs({ ...reference, check: "test", failedStepOnly: true });
    yield* service.checkLogs({ ...reference, tailLines: 40 });
    assert.deepStrictEqual(seen, [
      { failedStepOnly: true, tailLines: 80 },
      { failedStepOnly: true, tailLines: 80 },
      { tailLines: 200 },
      { tailLines: 200 },
      { failedStepOnly: true, tailLines: 80 },
      { failedStepOnly: true, tailLines: 40 },
    ]);

    // A name matching a failed and a passing check reads each its own way, in the checks' order.
    seen.length = 0;
    checks = [check("Lint", "success"), check("Test", "failure")];
    const both = yield* service.checkLogs({ ...reference, check: "t" });
    assert.deepStrictEqual(seen, [{ failedStepOnly: true, tailLines: 80 }, { tailLines: 200 }]);
    assert.deepStrictEqual(
      both.map(({ name }) => name),
      ["Lint", "Test"],
    );

    seen.length = 0;
    returned.length = 0;
    checks = Array.from({ length: 5 }, (_, index) => check(`Shard ${index}`, "failure"));
    for (let index = 0; index < 5; index++) returned.push("x".repeat(10_000));
    const five = yield* service.checkLogs({ ...reference, tailLines: 2000 });
    assert.deepStrictEqual(
      five.map((log) => [log.log?.length, log.truncated]),
      Array.from({ length: 5 }, () => [3200, true]),
    );

    returned.length = 0;
    checks = [check("Short", "failure"), check("Long", "failure")];
    returned.push("a".repeat(4_000), "b".repeat(20_000));
    const mixed = yield* service.checkLogs({ ...reference, tailLines: 2000 });
    assert.deepStrictEqual(
      mixed.map((log) => [log.log?.length, log.truncated]),
      [
        [4000, false],
        [12000, true],
      ],
    );
  }),
);

it.effect("gives a short log's unused share to the longer ones and says how each was cut", () =>
  Effect.gen(function* () {
    const returned: Array<string> = [];
    const details: Array<string | null> = [];
    const check = (name: string) => ({
      name,
      status: "failure" as const,
      description: null,
      url: `https://github.com/acme/web/runs/${name.length}`,
    });
    let checks: Array<ReturnType<typeof check>> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestChecks: () => Effect.succeed({ state: "open", checks }),
          getCheckLogs: (input) =>
            Effect.sync(() =>
              input.checks.map((entry, index) => ({
                ...entry,
                log: returned[index] ?? "boom",
                truncated: false,
                detail: details[index] ?? null,
              })),
            ),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const read = (logs: ReadonlyArray<string>, ownDetails: ReadonlyArray<string> = []) => {
      checks = logs.map((_, index) => check(`Check ${index}`));
      returned.splice(0, returned.length, ...logs);
      details.splice(0, details.length, ...ownDetails);
      return service.checkLogs(reference);
    };
    const shape = (rows: ReadonlyArray<ProviderCheckLog>) =>
      rows.map((row) => [row.log, row.truncated, row.detail] as const);
    const cap = "so the logs of all checks together stay within 16000 characters";

    const flowing = yield* read([
      "x".repeat(20),
      "y".repeat(20),
      "z".repeat(20),
      "w".repeat(20),
      "l".repeat(20_000),
    ]);
    assert.deepStrictEqual(
      flowing.map((log) => [log.log?.length, log.truncated]),
      [
        [20, false],
        [20, false],
        [20, false],
        [20, false],
        [15920, true],
      ],
    );
    assert.deepStrictEqual(
      flowing.map((log) => log.detail),
      [null, null, null, null, `Kept the last 15920 of 20000 characters, ${cap}.`],
    );

    const under = [`##[group]Run build\n${"a".repeat(7_900)}\n😀 done`, "b".repeat(7_990)];
    assert.deepStrictEqual(
      shape(yield* read(under)),
      under.map((log) => [log, false, null] as const),
    );

    const body = Array.from({ length: 250 }, (_, index) => `line ${index}`.padEnd(100, "."));
    assert.deepStrictEqual(shape(yield* read([body.join("\n")])), [
      [body.slice(92).join("\n"), true, `Kept the last 15957 of 25249 characters, ${cap}.`],
    ]);
    const keptStep = ["##[group]Run test", ...body.slice(92)].join("\n");
    const stepped = yield* read([["##[group]Run test", ...body].join("\n")]);
    assert.deepStrictEqual(shape(stepped), [
      [keptStep, true, `Kept the first line and the last 15957 of 25267 characters, ${cap}.`],
    ]);
    assert.lengthOf(keptStep, 15_975);

    assert.deepStrictEqual(shape(yield* read([`##[group]Run test\n${"z".repeat(20_000)}`])), [
      [
        `##[group]Run test\n${"z".repeat(15_982)}`,
        true,
        `Kept the first line and the last 15982 of 20018 characters, ${cap}.`,
      ],
    ]);

    assert.deepStrictEqual(shape(yield* read([`${"a".repeat(3_999)}😀${"b".repeat(15_999)}`])), [
      ["b".repeat(15_999), true, `Kept the last 15999 of 20000 characters, ${cap}.`],
    ]);

    assert.deepStrictEqual(
      shape(
        yield* read(["y".repeat(20_000)], ["Earlier log output exceeded the download buffer."]),
      ),
      [
        [
          "y".repeat(16_000),
          true,
          `Earlier log output exceeded the download buffer. Kept the last 16000 of 20000 characters, ${cap}.`,
        ],
      ],
    );

    // A cut that lands inside a long error line keeps that line's tail instead of dropping it.
    const step = "##[group]Run vitest";
    const longLine = [
      step,
      "setup ok",
      "e".repeat(19_000),
      "##[error]Process completed with exit code 1.",
    ].join("\n");
    const keptTail = longLine.slice(longLine.length - (16_000 - step.length - 1));
    assert.isTrue(keptTail.startsWith("eee"));
    assert.deepStrictEqual(shape(yield* read([longLine])), [
      [
        `${step}\n${keptTail}`,
        true,
        `Kept the first line and the last ${keptTail.length} of ${longLine.length} characters, ${cap}.`,
      ],
    ]);
    const errorLines = Array.from({ length: 5 }, () => `${"f".repeat(4_000)}\nexit 1`);
    assert.deepStrictEqual(
      (yield* read(errorLines)).map((log) => log.log?.length),
      [3_200, 3_200, 3_200, 3_200, 3_200],
    );
  }),
);

it.effect.each([false, true])(
  "re-reads checks after a rerun instead of serving the failed ones (rerun fails: %s)",
  (failAfterRerun) =>
    Effect.gen(function* () {
      let rerun = false;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open" as const,
                checks: [
                  {
                    name: "Test",
                    status: rerun ? ("pending" as const) : ("failure" as const),
                    description: null,
                    url: null,
                  },
                ],
              }),
            // A failure can come after one run already restarted.
            rerunChecks: (input) =>
              Effect.suspend(() => {
                rerun = true;
                return failAfterRerun
                  ? Effect.fail(requestFailed)
                  : Effect.succeed(
                      input.checks.map((check) => ({ ...check, rerun: true, detail: null })),
                    );
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "failure");
      yield* service.rerunChecks(reference).pipe(Effect.ignore);
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "pending");
    }),
);

it.effect.each([
  { source: "the permission read", withPermissions: true },
  { source: "a read of the change request", withPermissions: false },
])(
  "refuses a merge or review whose head moved past expectedHeadSha and pins the host, from $source",
  ({ withPermissions }) =>
    Effect.gen(function* () {
      const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
      const pinned: Array<string | undefined> = [];
      const reviewed: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            // The other read of the head dies as unused.
            ...(withPermissions
              ? {
                  getViewerPermissions: () =>
                    Effect.succeed({
                      actions: ["merge"],
                      comment: true,
                      resolve: true,
                      verdicts: ["approve"],
                      requestReviewers: true,
                      headSha: head,
                    }),
                }
              : {
                  getChangeRequest: () =>
                    Effect.succeed({ ...hostedChangeRequest("Body"), headSha: head }),
                }),
            getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
            runAction: (input) => Effect.sync(() => void pinned.push(input.expectedHeadSha)),
            submitReview: (input) => Effect.sync(() => void reviewed.push(input.expectedHeadSha)),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const approval = { ...reference, verdict: "approve" as const, body: "", comments: [] };
      const unseen = yield* Effect.flip(
        service.submitReview({ ...approval, expectedHeadSha: "0a1b2c4" }),
      );
      assert.include(unseen.message, head);
      yield* service.submitReview({ ...approval, expectedHeadSha: "0a1b2c3d4" });
      assert.deepStrictEqual(reviewed, [head]);
      const refused = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c4" }),
      );
      assert.include(refused.message, head);
      const tooShort = yield* Effect.flip(
        service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c" }),
      );
      assert.include(tooShort.message, head);
      yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: head });
      yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: "0A1B2C3D4" });
      assert.deepStrictEqual(pinned, [head, head]);
    }),
);

it.effect("publishes a merge for immediate settlement only after host confirmation", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    let state: "open" | "merged" = "open";
    let confirmationFails = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            confirmationFails
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getChangeRequestSummary",
                    reason: "failed",
                    detail: "HTTP 504",
                  }),
                )
              : Effect.succeed({ ...changeRequest(1, mergedAt), state, mergedAt }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );

    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const queuedRefresh = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    confirmationFails = true;
    yield* service.runAction({ ...reference, action: "merge" });
    assert.isAbove(
      Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)),
      queuedRefresh,
    );
    confirmationFails = false;
    state = "merged";
    // The event carries the host's merge time, not the moment the confirmation ran.
    yield* TestClock.setTime(Date.parse(mergedAt) + 60_000);
    yield* service.runAction({
      ...reference,
      repository: " ACME/WEB ",
      action: "merge",
      mergeMethod: "merge",
    });

    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect("returns the host's merged reply as a summary and trusts it without another read", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    const merged = {
      number: 1,
      title: "Change request 1",
      url: "https://host/pull/1",
      headBranch: "feat/1",
      baseBranch: "main",
      state: "merged" as const,
      isDraft: false,
      updatedAt: mergedAt,
      mergedAt,
      headSha: "abc123",
      autoMergeEnabled: false,
    };
    let summaryReads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          runAction: () => Effect.succeed(merged),
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              summaryReads++;
              return { ...changeRequest(1, mergedAt), state: "merged" as const, mergedAt };
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const observedAt = Date.parse("2026-09-03T02:00:01.000Z");
    yield* TestClock.setTime(observedAt);

    // Clients that did not ask decode the success as void, so they must get nothing back.
    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const result = yield* service.runAction({
      ...reference,
      action: "merge",
      replyWithSummary: true,
    });

    assert.deepStrictEqual(result, {
      ...merged,
      provider: SourceControlProviderKind.make("github"),
      projectId: reference.projectId,
      repository: reference.repository,
      observedAt,
    });
    assert.strictEqual(summaryReads, 0);
    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect.each(["merge", "stack merge", "enable-auto-merge"] as const)(
  "returns the confirmed state for %s without a provider summary",
  (scenario) =>
    Effect.gen(function* () {
      const mergedAt = "2026-09-03T02:00:00.000Z";
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const action = scenario === "stack merge" ? "merge" : scenario;
      const stack =
        scenario === "stack merge"
          ? { stackNumber: 2, expectedStackHeads: [{ number: 1, headSha: "abc123" }] }
          : {};
      let state: "open" | "merged" = "open";
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              diff: true,
              comment: true,
              actions: [action],
              mergeMethods: ["merge"],
              search: true,
              review: FULL_REVIEW,
              reviewers: FULL_REVIEWERS,
              stackActions: true,
            },
            getViewerPermissions: () =>
              Effect.succeed({
                actions: [action],
                comment: true,
                resolve: true,
                verdicts: ["comment"],
                requestReviewers: false,
              }),
            runAction: () => Effect.undefined,
            getChangeRequestSummary: () =>
              Effect.sync(() => ({
                ...changeRequest(1, mergedAt),
                state,
                mergedAt: state === "merged" ? mergedAt : null,
              })),
          }),
        ],
      });
      const input = { ...reference, ...stack, action, replyWithSummary: true } as const;
      assert.isUndefined(yield* service.runAction(input));
      const merges = yield* service.subscribeMerges;
      const observed = yield* Stream.runHead(merges).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      state = "merged";
      assert.equal((yield* service.runAction(input))?.state, "merged");
      assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observed)), {
        ...reference,
        mergedAt,
      });
    }),
);

it.effect("refreshes every reader before a queued merge confirmation finishes", () =>
  Effect.gen(function* () {
    const confirmationStarted = yield* Deferred.make<void>();
    const confirm = yield* Deferred.make<void>();
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(confirmationStarted, undefined);
              yield* Deferred.await(confirm);
              return changeRequest(1, "2026-09-16T00:00:00.000Z");
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const readers = yield* Effect.forEach([0, 1], () =>
      Stream.runHead(service.subscribeRefreshes).pipe(Effect.forkChild({ startImmediately: true })),
    );
    const action = yield* service
      .runAction({ ...reference, action: "merge" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(confirmationStarted);
    const revisions = yield* Effect.forEach(readers, (reader) =>
      Fiber.join(reader).pipe(Effect.map(Option.getOrThrow)),
    );
    assert.isAbove(revisions[0]!, 0);
    assert.strictEqual(revisions[0], revisions[1]);
    assert.isUndefined(action.pollUnsafe());
    yield* Deferred.succeed(confirm, undefined);
    yield* Fiber.join(action);
    assert.isUndefined(observedMerge.pollUnsafe());
  }),
);

it.effect("runs branch deletion only when the host and viewer support it, never for a stack", () =>
  Effect.gen(function* () {
    let actions = 0;
    let supported = false;
    let allowed = true;
    const base = fakePullRequestProvider(SourceControlProviderKind.make("github"));
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        {
          ...base,
          capabilities: {
            ...base.capabilities,
            actions: ["delete-branch"],
            stackActions: true,
            get deleteBranch() {
              return supported;
            },
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: allowed ? ["delete-branch"] : [],
              comment: true,
              resolve: true,
              verdicts: [],
              requestReviewers: false,
            }),
          runAction: (input) =>
            Effect.sync(() => {
              assert.strictEqual(input.action, "delete-branch");
              actions++;
            }),
        },
      ],
    });
    const input = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch" as const,
    };
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    supported = true;
    assert.strictEqual(
      (yield* Effect.flip(
        service.runAction({
          ...input,
          stackNumber: 2,
          expectedStackHeads: [{ number: 1, headSha: "abc123" }],
        }),
      ))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = false;
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = true;
    yield* service.runAction(input);
    assert.strictEqual(actions, 1);
  }),
);

it.effect("checks and deletes a branch inside one verified credential", () =>
  Effect.gen(function* () {
    let pinned = false;
    const calls: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider("github").capabilities,
            actions: ["delete-branch"],
            deleteBranch: true,
          },
          withVerifiedCredential: (_, use) =>
            Effect.suspend(() => {
              pinned = true;
              return use({ accountId: "101", viewer: "bilal", credentialFingerprint: "a" });
            }).pipe(Effect.ensuring(Effect.sync(() => (pinned = false)))),
          getViewerPermissions: () =>
            Effect.sync(() => {
              calls.push(`permissions pinned=${pinned}`);
              return {
                actions: ["delete-branch"],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              };
            }),
          runAction: (input) =>
            Effect.sync(() => {
              calls.push(`${input.action} pinned=${pinned}`);
            }),
        }),
      ],
    });
    yield* service.runAction({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch",
    });
    assert.deepStrictEqual(calls, ["permissions pinned=true", "delete-branch pinned=true"]);
  }),
);

it.effect("refuses an action this viewer may not take, and says what access it takes", () =>
  Effect.gen(function* () {
    let ran: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ran = input.action;
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to merge.");
    assert.strictEqual(ran, null);

    yield* service.runAction({ ...reference, action: "close" });
    assert.strictEqual(ran, "close");
  }),
);

it.effect("gates arming a merge for later exactly as it gates merging now", () =>
  Effect.gen(function* () {
    let ranWith: { readonly action: string; readonly mergeMethod?: string } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "enable-auto-merge", "disable-auto-merge"],
            mergeMethods: ["merge", "squash"],
            search: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ranWith = {
              action: input.action,
              ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
            };
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const refused = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "squash" }),
    );
    assert.strictEqual(refused._tag, "PullRequestOperationError");
    assert.include(refused.message, "the repository has to allow it");
    assert.strictEqual(ranWith, null);

    const wrongStrategy = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "rebase" }),
    );
    assert.strictEqual(wrongStrategy._tag, "PullRequestOperationError");
    assert.strictEqual(ranWith, null);
  }),
);

it.effect("keeps two hosts of one provider kind as two accounts", () =>
  Effect.gen(function* () {
    const viewerFor: Record<string, string> = { "/cloud": "bilal", "/enterprise": "b.hassan" };
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        project({
          id: "p2",
          title: "enterprise",
          workspaceRoot: "/enterprise",
          repository: "acme/web",
          host: "github.acme.dev",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) => Effect.succeed(viewerFor[input.cwd] ?? "unknown"),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.deepStrictEqual(result.viewers, {
      "github.com": "bilal",
      "github.acme.dev": "b.hassan",
    });
    assert.deepStrictEqual(result.entries.map((entry) => entry.host).toSorted(), [
      "github.acme.dev",
      "github.com",
    ]);
  }),
);

it.effect("says when to retry a host whose viewer lookup is rate-limited", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "on github.com", workspaceRoot: "/a", repository: "ping/one" }),
        project({
          id: "p2",
          title: "on the enterprise install",
          workspaceRoot: "/b",
          repository: "ping/two",
          host: "ghe.example.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: ({ host }) =>
            host === "ghe.example.com"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getViewer",
                    reason: "rate-limited",
                    detail: "HTTP 429",
                    retryAt: 120_000,
                  }),
                )
              : Effect.succeed("octocat"),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(
      result.errors.map(({ projectId, message }) => [projectId, message]),
      [
        [
          "p2",
          "Reads of ping/two are paused due to a rate limit. Retry at 1970-01-01T00:02:00.000Z.",
        ],
      ],
    );
  }),
);

it.effect("stops new reads only for shared rate limits and leaves manual actions available", () =>
  Effect.gen(function* () {
    let listCalls = 0;
    let actionCalls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
            }).pipe(
              Effect.andThen(() =>
                Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "listChangeRequests",
                    reason: "rate-limited",
                    rateLimitResource: listCalls === 1 ? "graphql" : undefined,
                    detail: "GitHub API rate limit exceeded.",
                  }),
                ),
              ),
            ),
          runAction: () =>
            Effect.sync(() => {
              actionCalls += 1;
            }),
        }),
      ],
    });

    const scoped = yield* service.list({ state: "closed", involvement: "all" });
    const first = yield* service.list({ state: "open", involvement: "all" });
    const paused = yield* service.list({ state: "open", involvement: "authored" });
    yield* service.runAction({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "close",
    });

    assert.lengthOf(scoped.errors, 1);
    assert.strictEqual(listCalls, 2);
    assert.strictEqual(actionCalls, 1);
    assert.lengthOf(first.errors, 1);
    assert.deepStrictEqual(
      paused.errors.map((error) => error.message),
      ["Reads of acme/web are paused due to a rate limit. Retry at 1970-01-01T00:00:30.000Z."],
    );
  }),
);

it.effect(
  "opening a pull request during a rate-limit pause still reads its detail and activity",
  () =>
    Effect.gen(function* () {
      let detailReads = 0;
      let activityReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: ({ number }) =>
              Effect.suspend(() => {
                detailReads += 1;
                return number === 1
                  ? Effect.fail(
                      new PullRequestProviderError({
                        provider: SourceControlProviderKind.make("github"),
                        operation: "getChangeRequest",
                        reason: "rate-limited",
                        detail: "GitHub API rate limit exceeded.",
                      }),
                    )
                  : Effect.succeed({ ...hostedChangeRequest("Body"), number });
              }),
            getChangeRequestActivity: () =>
              Effect.sync(() => {
                activityReads += 1;
                return {
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                };
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 };

      yield* Effect.result(service.detail({ ...reference, number: 1 }));
      const background = yield* Effect.result(service.detail(reference));
      const opened = yield* Effect.result(
        service
          .detail(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );
      const timeline = yield* Effect.result(
        service
          .activity(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );

      expect(background).toMatchObject({ _tag: "Failure" });
      expect({ opened, timeline }).toMatchObject({
        opened: { _tag: "Success", success: { number: 2 } },
        timeline: { _tag: "Success", success: { commentCount: 0 } },
      });
      assert.strictEqual(detailReads, 2);
      assert.strictEqual(activityReads, 1);
    }),
);

it.effect("refuses a repository that does not belong to the requested project", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });

    const error = yield* service
      .diff({ projectId: "p1" as ProjectId, repository: "attacker/repo", number: 1 })
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("routes explicit Forgejo HTTP authorities through SSH checkouts after refinement", () =>
  Effect.gen(function* () {
    for (const provider of ["forgejo", "unknown"] as const) {
      const seen: string[] = [];
      const viewers: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "ssh",
            title: "ssh",
            workspaceRoot: "/ssh",
            repository: "team/repo",
            provider,
            host: "ssh.code.example",
            remoteUrl: "git@ssh.code.example:team/repo.git",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
            getViewer: (input) => {
              viewers.push(input.host);
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed("bilal");
            },
            listChangeRequests: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ items: [], truncated: false, continues: true });
            },
            getChangeRequest: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ ...hostedChangeRequest("Forgejo detail"), number: 42 });
            },
            getChangeRequestSummary: (input) =>
              Effect.sync(() => {
                seen.push(input.host);
                return changeRequest(42, "2026-07-02T00:00:00Z");
              }),
          }),
        ],
        resolveHandle: ({ context }) => {
          if (context?.requestedHost === undefined) {
            return Effect.succeed({ context: context!, provider: undefined as never });
          }
          assert.strictEqual(context.requestedHost, "code.example:3000");
          return Effect.succeed({
            context: {
              ...context,
              provider: {
                kind: SourceControlProviderKind.make("forgejo"),
                name: "Forgejo",
                baseUrl: "http://code.example:3000",
              },
            },
            provider: undefined as never,
          });
        },
      });
      yield* service.summary(
        {
          projectId: "ssh" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      );
      assert.deepStrictEqual(seen, ["code.example:3000"]);
      const listed = yield* service.list({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        state: "open",
      });
      assert.strictEqual(listed.viewers["code.example:3000"], "bilal");
      const detail = yield* service.detail({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        repository: "team/repo",
        number: 42,
      });
      assert.strictEqual(detail.body, "Forgejo detail");
      assert.deepStrictEqual(viewers, ["code.example:3000"]);
    }
  }),
);

it.effect("names an SSH remote's web host from a later checkout when the first cannot", () =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const service = yield* makeService({
      projects: ["/first", "/second"].map((workspaceRoot, index) =>
        project({
          id: `p${index}`,
          title: `checkout ${index}`,
          workspaceRoot,
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "ssh.code.example",
          remoteUrl: "git@ssh.code.example:team/repo.git",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
          listChangeRequests: (input) => {
            hosts.push(input.host);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
      resolveHandle: ({ cwd, context }) =>
        Effect.succeed({
          context:
            cwd === "/first"
              ? context!
              : {
                  ...context!,
                  provider: {
                    kind: SourceControlProviderKind.make("forgejo"),
                    name: "Forgejo",
                    baseUrl: "http://code.example:3000",
                  },
                },
          provider: undefined as never,
        }),
    });

    yield* service.list({ state: "open" });

    assert.deepStrictEqual(hosts, ["code.example:3000"]);
  }),
);

it.effect("rejects a different Forgejo HTTP port for an HTTP checkout", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "http",
          title: "http",
          workspaceRoot: "/http",
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "code.example",
          remoteUrl: "http://code.example:4000/team/repo.git",
        }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("forgejo"))],
    });
    const failure = yield* service
      .summary(
        {
          projectId: "http" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, "PullRequestUnavailableError");
  }),
);

it.effect("resolves a project's repository identity when its shell has none cached", () =>
  Effect.gen(function* () {
    const resolved = project({
      id: "web",
      title: "web",
      workspaceRoot: "/web",
      repository: "acme/web",
    });
    const service = yield* makeService({
      projects: [{ ...resolved, repositoryIdentity: null }],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () => Effect.succeed(changeRequest(7, "2026-07-02T00:00:00Z")),
        }),
      ],
      resolveRepositoryIdentity: () => Effect.succeed(resolved.repositoryIdentity ?? null),
    });

    const summary = yield* service.summary(
      { projectId: "web" as ProjectId, host: "github.com", repository: "acme/web", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
  }),
);

it.effect("routes a hosted reference to another repository through a project on that host", () =>
  Effect.gen(function* () {
    const seen: Array<{ cwd: string; repository: string; host: string }> = [];
    let projectReads = 0;
    const service = yield* makeService({
      onProjectRead: () => {
        projectReads += 1;
      },
      projects: [
        project({ id: "frontend", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push({ cwd: input.cwd, repository: input.repository, host: input.host });
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });

    const summary = yield* service.summary(
      { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
    assert.deepStrictEqual(seen, [{ cwd: "/web", repository: "acme/api", host: "github.com" }]);

    // A sync sweep resolves the project once for all of its references, then reads fresh again.
    const readsPerReference = projectReads;
    const read = (number: number) =>
      service.summary(
        { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number },
        { recoverTransientFailure: false },
      );
    assert.isAbove(readsPerReference, 2);
    yield* service.withSharedProjectReads(Effect.all([read(8), read(9), read(10)]));
    // One read of the project and one of the host's projects, for all three references.
    assert.strictEqual(projectReads, readsPerReference + 2);
    yield* read(11);
    assert.strictEqual(projectReads, readsPerReference * 2 + 2);
  }),
);

it.effect("an uncached summary reaches the host despite a cached read in another project", () =>
  Effect.gen(function* () {
    const caller = project({
      id: "caller",
      title: "caller",
      workspaceRoot: "/caller",
      repository: "acme/other",
    });
    const target = project({
      id: "gitlab",
      title: "gitlab",
      workspaceRoot: "/gitlab",
      repository: "team/project",
      provider: "gitlab",
    });
    let missing = false;
    let reads = 0;
    const service = yield* makeService({
      projects: [caller, target],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github")),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestSummary: (input) =>
            Effect.suspend(() => {
              reads++;
              assert.strictEqual(input.cwd, target.workspaceRoot);
              assert.strictEqual(input.repository, "team/project");
              assert.strictEqual(input.host, "gitlab.com");
              return missing
                ? Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("gitlab"),
                      operation: "summary",
                      reason: "missing-tool",
                      detail: "The hosting CLI is unavailable.",
                    }),
                  )
                : Effect.succeed(changeRequest(42, "2026-07-02T00:00:00Z"));
            }),
        }),
      ],
    });
    const reference = {
      projectId: caller.id,
      host: "gitlab.com",
      repository: "team/project",
      number: 42,
      allowStale: false,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    missing = true;
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(reads, 1);

    const error = yield* service
      .summary(reference, { recoverTransientFailure: false, bypassCache: true })
      .pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "PullRequestUnavailableError",
      reason: "cli-missing",
      provider: "gitlab",
    });
    assert.strictEqual(reads, 2);
  }),
);

// regression: #37633 any checkout on the host routes the read, so name the host, not the repository
it.effect("names the host when no project has a checkout on it for a host-routed read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "wrapper", title: "Wrapper", workspaceRoot: "/work" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          readsPublicHostWithoutCheckout: false,
          getChangeRequestSummary: () => Effect.die("no checkout to read through"),
        }),
      ],
    });
    const error = yield* Effect.flip(
      service.summary(
        {
          projectId: "wrapper" as ProjectId,
          host: "github.com",
          repository: "acme/web",
          number: 7,
        },
        { recoverTransientFailure: false },
      ),
    );
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    expect(error.message).not.toContain("acme/web is not a project");
    expect(error.message).toContain("github.com");
  }),
);

it.effect("prefers a matching checkout over a non-repository project's directory", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" }),
        project({ id: "repo", title: "API", workspaceRoot: "/api", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    yield* service.summary(
      {
        projectId: "inbox" as ProjectId,
        host: "github.com",
        repository: "acme/api",
        number: 7,
      },
      { recoverTransientFailure: false },
    );
    assert.deepStrictEqual(seen, ["/api"]);
  }),
);

// regression: #17167 refresh linked PRs without a checkout
it.effect("requires an explicit host for a non-repository project's linked PR", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const error = yield* service
      .summary(
        {
          projectId: "inbox" as ProjectId,
          repository: "acme/api",
          number: 7,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
  }),
);

it.effect("refuses a review request this viewer may not make, and says what access it takes", () =>
  Effect.gen(function* () {
    let sent = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          setReviewerRequest: () => {
            sent = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.requestReviewers({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        reviewers: [{ id: "octocat", kind: "user" }],
        requested: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to ask for a review.");
    assert.isFalse(sent);
  }),
);

it.effect("retries a replacement list read that joins a canceled lookup", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopping = yield* Deferred.make<void>();
    const finishShutdown = yield* Deferred.make<void>();
    let hostCalls = 0;
    const lookup = Effect.gen(function* () {
      if (++hostCalls !== 1) return;
      yield* Deferred.succeed(started, undefined);
      return yield* Effect.never.pipe(
        Effect.onInterrupt(() =>
          Deferred.succeed(stopping, undefined).pipe(
            Effect.andThen(Deferred.await(finishShutdown)),
          ),
        ),
      );
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            lookup.pipe(
              Effect.as({
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
            ),
        }),
      ],
    });
    const read = service
      .list({ state: "open" })
      .pipe(Effect.map((result) => result.entries.map((entry) => entry.number)));
    const original = yield* Effect.forkScoped(read);
    yield* Deferred.await(started);
    const cancellation = yield* Effect.forkScoped(Fiber.interrupt(original));
    yield* Deferred.await(stopping);
    const replacement = yield* Effect.forkScoped(read, { startImmediately: true });
    yield* Deferred.succeed(finishShutdown, undefined);
    yield* Fiber.join(cancellation);
    const canceled = yield* Fiber.await(original);
    assert.isTrue(Exit.isFailure(canceled));
    if (Exit.isFailure(canceled)) assert.isTrue(Cause.hasInterruptsOnly(canceled.cause));
    assert.deepStrictEqual(yield* Fiber.join(replacement), [1]);
    assert.strictEqual(hostCalls, 2);
  }),
);

it.effect("shares one cold viewer lookup across distinct concurrent lists", () =>
  Effect.gen(function* () {
    let viewerCalls = 0;
    let listCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.sync(() => {
              viewerCalls += 1;
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.as("bilal")),
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
              return { items: [], truncated: false, continues: true };
            }),
        }),
      ],
    });

    yield* Effect.forEach(
      ["all", "authored", "reviewing"],
      (involvement) =>
        service.list({
          state: "open",
          involvement: involvement as "all" | "authored" | "reviewing",
        }),
      { concurrency: "unbounded" },
    );

    assert.strictEqual(viewerCalls, 1);
    assert.strictEqual(listCalls, 3);
  }),
);

it.effect("a listing narrowed to some projects is its own cache entry", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            asked.push(input.brief ? `brief ${input.repository}` : input.repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });
    const narrowed = yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });

    assert.deepStrictEqual(asked.toSorted(), ["acme/docs", "acme/docs", "acme/web"]);
    assert.deepStrictEqual(
      narrowed.entries.map((entry) => entry.repository),
      ["acme/docs"],
    );

    yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });
    assert.strictEqual(asked.length, 3);
    const brief = service.list({ state: "open", projectIds: ["p2" as ProjectId], brief: true });
    yield* brief;
    yield* brief;
    yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });
    assert.deepStrictEqual(asked.slice(3), ["brief acme/docs"]);
  }),
);

it.effect(
  "keeps listing freshness tied to read start when searched reads finish out of order",
  () =>
    Effect.gen(function* () {
      const olderStarted = yield* Deferred.make<void>();
      const releaseOlder = yield* Deferred.make<void>();
      let reads = 0;
      const updatedAt = "2026-07-02T00:00:00Z";
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ query }) =>
              Effect.gen(function* () {
                reads += 1;
                const older = query === "older";
                if (older) {
                  yield* Deferred.succeed(olderStarted, undefined);
                  yield* Deferred.await(releaseOlder);
                }
                return {
                  items: [
                    {
                      ...changeRequest(1, updatedAt),
                      checksState: older ? ("failing" as const) : ("passing" as const),
                      mergeability: older ? ("mergeable" as const) : ("conflicting" as const),
                    },
                  ],
                  truncated: false,
                  continues: false,
                };
              }),
          }),
        ],
      });
      const olderInput = { state: "open" as const, query: "older" };
      const newerInput = { state: "open" as const, query: "newer" };

      const olderRead = yield* service.list(olderInput).pipe(Effect.forkChild());
      yield* Deferred.await(olderStarted);
      yield* TestClock.adjust("1 second");
      const newer = yield* service.list(newerInput);
      yield* Deferred.succeed(releaseOlder, undefined);
      const older = yield* Fiber.join(olderRead);

      assert.strictEqual(older.entries[0]?.checksState, "failing");
      assert.strictEqual(older.entries[0]?.mergeability, "mergeable");
      assert.strictEqual(newer.entries[0]?.checksState, "passing");
      assert.strictEqual(newer.entries[0]?.mergeability, "conflicting");
      assert.strictEqual(typeof older.entries[0]?.observedAt, "number");
      assert.strictEqual(typeof newer.entries[0]?.observedAt, "number");
      assert.isBelow(older.entries[0]!.observedAt!, newer.entries[0]!.observedAt!);

      const cachedOlder = yield* service.list(olderInput);
      assert.strictEqual(cachedOlder.entries[0]?.observedAt, older.entries[0]?.observedAt);
      assert.strictEqual(reads, 2);
    }),
);

it.effect("does not revive old summaries when project epochs are evicted", () =>
  Effect.gen(function* () {
    let title = "old";
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), title }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.summary(ref))?.title, "old");
    title = "new";
    yield* service.refreshAfterTurn(ref.projectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
    for (let index = 0; index < 2048; index++)
      yield* service.refreshAfterTurn(`project-${index}` as ProjectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
  }),
);

it.effect("a finished turn leaves another project's cached listing in place", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            reads.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });
    const webListing = { state: "open" as const, projectId: "p1" as ProjectId };
    const everyListing = { state: "open" as const };

    yield* service.list(webListing);
    yield* service.list(everyListing);
    reads.length = 0;
    yield* service.refreshAfterTurn("p2" as ProjectId);
    yield* service.list(webListing);
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads, []);

    yield* service.refreshAfterTurn("p2" as ProjectId, { pushed: true });
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads.toSorted(), ["acme/api", "acme/web"]);
  }),
);

it.effect("a refresh or a finished turn drops the provider's own change request reads", () =>
  Effect.gen(function* () {
    const forgotten: Array<{ readonly repository: string; readonly number?: number } | undefined> =
      [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          forgetChangeRequestReads: (scope) => Effect.sync(() => void forgotten.push(scope)),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    yield* service.invalidate({ reference });
    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.invalidate({});

    assert.deepStrictEqual(forgotten, [
      { repository: "acme/web", number: 1 },
      undefined,
      undefined,
    ]);
  }),
);

it.effect("a read during a refresh cannot keep the provider's old change request", () =>
  Effect.gen(function* () {
    let hostTitle = "old";
    let held: string | undefined;
    let gate:
      | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              held ??= hostTitle;
              return { ...hostedChangeRequest("body"), title: held };
            }),
          forgetChangeRequestReads: () =>
            Effect.gen(function* () {
              if (gate !== undefined) {
                yield* Deferred.succeed(gate.entered, undefined);
                yield* Deferred.await(gate.release);
              }
              held = undefined;
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const refreshWithReadInBetween = (refresh: Effect.Effect<void>) =>
      Effect.gen(function* () {
        gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
        const running = yield* refresh.pipe(Effect.forkChild());
        yield* Deferred.await(gate.entered);
        yield* service.detail(reference);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(running);
        gate = undefined;
      });

    assert.strictEqual((yield* service.detail(reference)).title, "old");
    hostTitle = "after turn";
    yield* refreshWithReadInBetween(service.refreshAfterTurn(reference.projectId));
    assert.strictEqual((yield* service.detail(reference)).title, "after turn");

    hostTitle = "after refresh";
    yield* refreshWithReadInBetween(service.invalidate({ reference }));
    assert.strictEqual((yield* service.detail(reference)).title, "after refresh");
  }),
);

it.effect("close and reopen notify subscribed readers after invalidating their cached state", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    let state: "open" | "closed" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({ ...changeRequest(1, "2026-09-16T00:00:00.000Z"), state }),
          runAction: (input) =>
            Effect.sync(() => {
              state = input.action === "close" ? "closed" : "open";
            }),
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.list({ state: "open" });
    assert.strictEqual((yield* service.summary(reference)).state, "open");
    for (const action of ["close", "reopen"] as const) {
      const refreshed = yield* service.subscribeRefreshes.pipe(
        Stream.drop(1),
        Stream.take(1),
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            yield* service.list({ state: "open" });
            return yield* service.summary(reference);
          }),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* service.runAction({ ...reference, action });
      assert.strictEqual(
        Option.getOrThrow(yield* Fiber.join(refreshed)).state,
        action === "close" ? "closed" : "open",
      );
    }
    assert.strictEqual(hostCalls, 3);
  }),
);

it.effect("a refused merge notifies readers so they re-read the conflicting state", () =>
  Effect.gen(function* () {
    let mergeable = true;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-09-16T00:00:00.000Z"),
              mergeability: mergeable ? "mergeable" : "conflicting",
            }),
          runAction: () =>
            Effect.suspend(() => {
              mergeable = false;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "runAction",
                  reason: "failed",
                  detail: "Pull Request has merge conflicts",
                }),
              );
            }),
        }),
      ],
    });

    assert.strictEqual((yield* service.summary(reference)).mergeability, "mergeable");
    const refreshed = yield* service.subscribeRefreshes.pipe(
      Stream.take(1),
      Stream.mapEffect(() => service.summary(reference)),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(refreshed)).mergeability, "conflicting");
  }),
);

it.effect("caches a diff page by the revision it was read at, until the PR is invalidated", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const raw: Array<boolean | undefined> = [];
    let currentRevision = { headSha: "head-1", baseSha: "base" };
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), ...currentRevision })),
          getDiff: (input) =>
            Effect.sync(() => {
              reads.push(input.cursor ?? "first");
              raw.push(input.raw);
              return {
                patch: `page ${input.cursor ?? "first"}`,
                truncated: false,
                nextCursor: null,
              };
            }),
        }),
      ],
    });
    const at = (headSha: string) => ({ ...reference, revision: { headSha, baseSha: "base" } });

    yield* service.diff(at("head-1"));
    yield* service.diff(at("head-1"));
    yield* service.diff({ ...at("head-1"), cursor: "2" });
    yield* service.diff({ ...at("head-1"), cursor: "2" });
    assert.deepStrictEqual(reads, ["first", "2"]);

    // A push and a base that moved under the same head each name another diff.
    currentRevision = { headSha: "head-1", baseSha: "base-2" };
    yield* service.diff({ ...reference, revision: { headSha: "head-1", baseSha: "base-2" } });
    assert.deepStrictEqual(reads.splice(2), ["first"]);
    raw.pop();
    currentRevision = { headSha: "head-2", baseSha: "base" };
    yield* service.diff(at("head-2"));
    // Without a revision there is nothing to pin a cached patch to.
    yield* service.diff(reference);
    assert.deepStrictEqual(reads, ["first", "2", "first", "first"]);
    // Unpinned reads stay raw too, so a withheld file's patch keeps its whole lines and source.
    assert.deepStrictEqual(raw, [true, true, true, true]);

    currentRevision = { headSha: "head-1", baseSha: "base" };
    yield* service.invalidate({ reference });
    assert.strictEqual((yield* service.diff(at("head-1"))).patch, "page first");
    assert.strictEqual(reads.length, 5);
  }),
);

it.effect("answers a batch of thread responses after one permission read", () =>
  Effect.gen(function* () {
    let permissionReads = 0;
    const responded: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.sync(() => {
              permissionReads += 1;
              return {
                actions: [],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              };
            }),
          respondToThread: (input) =>
            input.threadId === "locked"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "setThreadResolution",
                    reason: "failed",
                    detail: "Locked.",
                  }),
                )
              : Effect.sync(() => void responded.push(input.threadId)),
        }),
      ],
    });

    const outcomes = yield* service.respondToThreads({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      responses: [
        { threadId: "open", body: "Fixed.", resolved: true },
        { threadId: "locked", body: "Fixed.", resolved: true },
        { threadId: "done", resolved: false },
      ],
    });

    assert.strictEqual(permissionReads, 1);
    assert.deepStrictEqual(responded, ["open", "done"]);
    assert.deepStrictEqual(
      outcomes.map(({ threadId, replied, resolved, error }) => [
        threadId,
        replied,
        resolved,
        error?._tag,
      ]),
      [
        ["open", true, true, undefined],
        ["locked", true, null, "PullRequestOperationError"],
        ["done", false, false, undefined],
      ],
    );
  }),
);

it.effect("keeps a withheld file's read out of the page's cached diff", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getDiff: (input) =>
        Effect.succeed({
          patch: input.path === undefined ? "page" : `file ${input.path}`,
          truncated: input.path === undefined,
          nextCursor: null,
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [provider],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 10 };
    assert.strictEqual((yield* service.diff(ref)).patch, "page");
    assert.strictEqual(
      (yield* service.diff({ ...ref, path: "sdk.patch" })).patch,
      "file sdk.patch",
    );
    assert.strictEqual((yield* service.diff(ref)).patch, "page");

    // A host that would answer with its whole diff must not be cached as one file's.
    const wholeDiffOnly = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        { ...provider, capabilities: { ...provider.capabilities, withheldFileDiff: false } },
      ],
    });
    const error = yield* Effect.flip(wholeDiffOnly.diff({ ...ref, path: "sdk.patch" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("keeps routed reads separate when the GitHub account changes", () =>
  Effect.gen(function* () {
    for (const operation of ["summary", "detail", "checks", "diff"] as const) {
      let failing = false;
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return failing
            ? Effect.fail(requestFailed)
            : Effect.succeed(hostedChangeRequest("account A content"));
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestSummary: read,
            getChangeRequestChecks: read,
            getChangeRequest: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* readOperation({ ...reference, expectedAccountId: "101" });
      failing = true;

      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          readOperation({ ...reference, expectedAccountId: "202", allowStale }),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("isolates routed caches for two credentials belonging to the same account", () =>
  Effect.gen(function* () {
    for (const operation of ["summary", "detail", "checks", "diff"] as const) {
      let credential = "broad";
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return credential === "broad"
            ? Effect.succeed(hostedChangeRequest("private content"))
            : Effect.fail(requestFailed);
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({
                  accountId: "101",
                  viewer: "octocat",
                  credentialFingerprint: credential,
                }),
              ),
            getChangeRequest: read,
            getChangeRequestChecks: read,
            getChangeRequestSummary: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
      };
      if (operation === "checks") {
        yield* service.withRoutingCredential(reference, service.detail(reference));
      }
      yield* service.withRoutingCredential(reference, readOperation(reference));
      credential = "restricted";
      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          service.withRoutingCredential(reference, readOperation({ ...reference, allowStale })),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("rejects mismatched routing credentials before use and preserves action errors", () =>
  Effect.gen(function* () {
    let operations = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          withVerifiedCredential: (_, use) =>
            use({
              accountId: "101",
              viewer: "octocat",
              credentialFingerprint: "credential-a",
            }),
        }),
      ],
    });
    const reference = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      host: "github.com",
      expectedAccountId: "202",
    };
    const actionError = new PullRequestOperationError({
      operation: "runAction",
      detail: "ambiguous",
    });
    const operation = Effect.sync(() => {
      operations += 1;
    }).pipe(Effect.andThen(Effect.fail(actionError)));
    const rejected = yield* Effect.flip(service.withRoutingCredential(reference, operation));
    assert.strictEqual(rejected._tag, "PullRequestOperationError");
    if (rejected._tag === "PullRequestOperationError")
      assert.strictEqual(rejected.operation, "routeIdentity");
    assert.strictEqual(operations, 0);
    assert.strictEqual(
      yield* Effect.flip(
        service.withRoutingCredential({ ...reference, expectedAccountId: "101" }, operation),
      ),
      actionError,
    );
    assert.strictEqual(operations, 1);
  }),
);

it.effect(
  "opening detail preserves enriched linked summaries and updates draft and diff fields",
  () =>
    Effect.gen(function* () {
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestSummary: () =>
              Effect.succeed({
                ...changeRequest(1, "2026-07-02T00:00:00Z"),
                isDraft: true,
                rebaseRequired: false,
                reviewDecision: "approved",
                checksState: "passing",
              }),
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("body", 14),
                deletions: 3,
                changedFiles: 5,
                mergeability: "conflicting",
                rebaseRequired: true,
              }),
          }),
        ],
      });
      yield* service.summary(reference);
      const detail = yield* service.detail(reference);
      const summary = yield* service.summary(reference);
      assert.strictEqual(detail.rebaseRequired, true);
      assert.strictEqual(summary.rebaseRequired, true);
      assert.strictEqual(summary.isDraft, false);
      assert.deepStrictEqual(summary.author, detail.author);
      assert.strictEqual(summary.additions, 14);
      assert.strictEqual(summary.deletions, 3);
      assert.strictEqual(summary.changedFiles, 5);
      assert.strictEqual(summary.mergeability, "conflicting");
      assert.strictEqual(summary.reviewDecision, "approved");
      assert.strictEqual(summary.checksState, "passing");
    }),
);

it.effect("preserves merge queue removal details from the provider", () =>
  Effect.gen(function* () {
    const removal = { id: "RMQE_1", removedAt: "2026-07-02T00:00:00Z", reason: "CI failed" };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({ ...hostedChangeRequest("body"), mergeQueueRemoval: removal }),
        }),
      ],
    });
    const detail = yield* service.detail({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
    });
    assert.deepStrictEqual(detail.mergeQueueRemoval, removal);
  }),
);

it.effect("notifies linked threads when detail changes draft status in either direction", () =>
  Effect.gen(function* () {
    let isDraft = true;
    let updatedAt = "2026-07-02T00:00:00Z";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), isDraft, updatedAt })),
        }),
      ],
    });
    const changes = yield* service.subscribeStateChanges;
    const read = () => service.detail({ ...reference, allowStale: false });
    yield* read();
    yield* read();
    isDraft = false;
    yield* service.invalidate({ reference });
    yield* read();
    yield* read();
    isDraft = true;
    yield* service.invalidate({ reference });
    yield* read();

    isDraft = false;
    updatedAt = "2026-07-01T00:00:00Z";
    yield* service.invalidate({ reference });
    yield* read();

    const events = yield* Stream.runCollect(changes.pipe(Stream.take(3)));
    assert.deepStrictEqual(events, [
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
    ]);
  }),
);

it.effect(
  "reuses fresh detail checks without extending their refresh interval on detail cache hits",
  () =>
    Effect.gen(function* () {
      let reads = 0;
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("Description"),
                checks: [
                  { name: "build", status: "action-required", description: null, url: null },
                ],
                workflowApprovalsRequired: 1,
              }),
            getChangeRequestChecks: () =>
              Effect.sync(() => {
                reads += 1;
                return { state: "closed" as const, checks: [] };
              }),
          }),
        ],
      });
      yield* TestClock.setTime(1_000);
      const detail = yield* service.detail(reference);
      expect(yield* service.checks(reference)).toEqual({
        state: detail.state,
        checks: detail.checks,
        observedAt: detail.observedAt,
        workflowApprovalsRequired: 1,
      });
      expect(reads).toBe(0);
      yield* TestClock.adjust("16 seconds");
      yield* service.detail(reference);
      expect(yield* service.checks(reference)).toMatchObject({
        state: "closed",
        observedAt: 17_000,
      });
      expect(reads).toBe(1);
      yield* service.detail(reference);
      expect((yield* service.checks(reference))?.state).toBe("closed");
      expect(reads).toBe(1);
    }),
);

it.effect("preserves check observation time on cache hits and advances it on refresh", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              reads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    yield* TestClock.setTime(1_000);
    const first = yield* service.checks(reference);
    expect(first).toMatchObject({ observedAt: 1_000 });
    yield* TestClock.adjust("1 second");
    expect(yield* service.checks(reference)).toEqual(first);
    expect(reads).toBe(1);
    yield* TestClock.adjust("15 seconds");
    expect(yield* service.checks(reference)).toMatchObject({ observedAt: 17_000 });
    expect(reads).toBe(2);
  }),
);

it.effect("takes the checks of a detail read that runs, unless it fails or is too old", () =>
  Effect.gen(function* () {
    let checksReads = 0;
    let failing = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const check = { name: "Test", status: "success" as const, description: null, url: null };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sleep("1 second").pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  failing
                    ? Effect.fail(requestFailed)
                    : Effect.succeed({ ...hostedChangeRequest("Body"), checks: [check] }),
                ),
              ),
            ),
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              checksReads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    const startDetail = Effect.gen(function* () {
      yield* Effect.forkChild(Effect.exit(service.detail({ ...reference, allowStale: false })));
      yield* TestClock.adjust("500 millis");
    });
    const checksMeanwhile = Effect.gen(function* () {
      yield* startDetail;
      const checks = yield* Effect.forkChild(service.checks(reference));
      yield* TestClock.adjust("500 millis");
      return yield* Fiber.join(checks);
    });

    // They are from 0 s, when the detail read started, so a newer answer still wins over them.
    expect(yield* checksMeanwhile).toMatchObject({ checks: [check], observedAt: 0 });
    // Asked for at 0.5 s, they last until 15.5 s, like checks that were read then.
    yield* TestClock.adjust("14400 millis");
    yield* service.checks(reference);
    expect(checksReads).toBe(0);
    yield* TestClock.adjust("200 millis");
    yield* service.checks(reference);
    expect(checksReads).toBe(1);

    yield* service.invalidate({ reference });
    failing = true;
    expect(yield* checksMeanwhile).toMatchObject({ checks: [] });
    expect(checksReads).toBe(2);

    yield* service.invalidate({ reference });
    yield* startDetail;
    yield* service.invalidate({ reference });
    yield* service.checks(reference);
    expect(checksReads).toBe(3);
  }),
);

it.effect.each(["the detail", "the checks"] as const)(
  "holds the newest checks when a checks read starts before a detail read and %s answers first",
  (first) =>
    Effect.gen(function* () {
      const gates = {
        checksStarted: yield* Deferred.make<void>(),
        checks: yield* Deferred.make<void>(),
        detailStarted: yield* Deferred.make<void>(),
        detail: yield* Deferred.make<void>(),
      };
      let checksReads = 0;
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const build = (status: "pending" | "success") => ({
        name: "build",
        status,
        description: null,
        url: null,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () =>
              Deferred.succeed(gates.detailStarted, undefined).pipe(
                Effect.andThen(Deferred.await(gates.detail)),
                Effect.as({ ...hostedChangeRequest("Body"), checks: [build("success")] }),
              ),
            getChangeRequestChecks: () =>
              Effect.suspend(() => {
                checksReads += 1;
                return Deferred.succeed(gates.checksStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(gates.checks)),
                  Effect.as({ state: "open" as const, checks: [build("pending")] }),
                );
              }),
          }),
        ],
      });
      yield* TestClock.setTime(1_000);
      const checks = yield* Effect.forkChild(service.checks(reference));
      yield* Deferred.await(gates.checksStarted);
      yield* TestClock.adjust("1 second");
      const detail = yield* Effect.forkChild(service.detail(reference));
      yield* Deferred.await(gates.detailStarted);

      const newest = { checks: [build("success")], observedAt: 2_000 };
      if (first === "the detail") {
        yield* Deferred.succeed(gates.detail, undefined);
        yield* Fiber.join(detail);
        // The waiting reader shares the detail's answer; its own never arrives.
        expect(yield* Fiber.join(checks)).toMatchObject(newest);
        yield* Deferred.succeed(gates.checks, undefined);
      } else {
        yield* Deferred.succeed(gates.checks, undefined);
        expect(yield* Fiber.join(checks)).toMatchObject({
          checks: [build("pending")],
          observedAt: 1_000,
        });
        yield* Deferred.succeed(gates.detail, undefined);
        yield* Fiber.join(detail);
      }
      expect(yield* service.checks(reference)).toMatchObject(newest);
      expect(checksReads).toBe(1);
    }),
);

it.effect("reuses an observed merged state for strict settlement reads", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("merged body", 4),
              state: "merged",
              updatedAt: "2026-07-03T00:00:00Z",
            }),
          getChangeRequestSummary: () => Effect.die("strict merged state must not refresh"),
        }),
      ],
    });

    yield* service.detail(reference);

    const summary = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(summary.state, "merged");
    assert.strictEqual(summary.updatedAt, "2026-07-03T00:00:00Z");
  }),
);

it.effect("does not let a stale detail reopen overwrite a fresher linked summary", () =>
  Effect.gen(function* () {
    let detailCalls = 0;
    let summaryTitle = "old title";
    let summaryState: "open" | "merged" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          // A lagging host answers the later detail read with the pre-merge state.
          getChangeRequest: () =>
            Effect.sync(() => {
              detailCalls += 1;
              return hostedChangeRequest("old body", 4);
            }),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              title: summaryTitle,
              state: summaryState,
            }),
        }),
      ],
    });

    const first = yield* service.detail(reference);
    assert.strictEqual(first.title, "Change request 1");

    summaryTitle = "merged title";
    summaryState = "merged";
    yield* TestClock.adjust("61 seconds");
    const settled = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(settled.title, "merged title");
    assert.strictEqual(settled.state, "merged");

    yield* TestClock.adjust("16 seconds");
    const stale = yield* service.detail(reference);
    assert.strictEqual(stale.title, "Change request 1");
    yield* Effect.yieldNow;

    const display = yield* service.summary(reference);
    assert.strictEqual(display.title, "merged title");
    assert.strictEqual(display.state, "merged");
    assert.strictEqual(detailCalls, 2);

    summaryTitle = "updated after merge";
    yield* TestClock.adjust("61 seconds");
    assert.strictEqual((yield* service.summary(reference)).title, "merged title");
    const refreshed = yield* service.summary({ ...reference, allowStale: false });
    assert.strictEqual(refreshed.title, "updated after merge");
    assert.strictEqual(refreshed.state, "merged");
  }),
);

it.effect.each([false, true])(
  "authorizes stack rebases and refreshes sibling layers (cross-host: %s)",
  (crossHost) =>
    Effect.gen(function* () {
      let taken = 0;
      let summaryReads = 0;
      let mutationFails = false;
      let stackRebase = true;
      let stackActions = true;
      const capabilities = {
        diff: true,
        comment: true,
        actions: ["update-branch"] as const,
        mergeMethods: ["merge"] as const,
        updateMethods: ["rebase"] as const,
        get stackActions() {
          return stackActions;
        },
        search: true,
        review: FULL_REVIEW,
        reviewers: FULL_REVIEWERS,
      };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({
            id: "p2",
            title: "enterprise",
            workspaceRoot: "/b",
            repository: "acme/web",
            host: "enterprise.test",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities,
            getViewerPermissions: () =>
              Effect.succeed({
                actions: [],
                stackRebase,
                comment: true,
                resolve: false,
                verdicts: [],
                requestReviewers: false,
              }),
            getChangeRequestSummary: () =>
              Effect.sync(() => {
                summaryReads++;
                return changeRequest(8, "2026-07-01T00:00:00Z");
              }),
            runAction: () =>
              Effect.gen(function* () {
                taken++;
                if (mutationFails) return yield* requestFailed;
              }),
          }),
        ],
      });
      const input = {
        ...(crossHost ? { host: "enterprise.test" } : {}),
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 3,
        action: "update-branch" as const,
        updateMethod: "rebase" as const,
        stackNumber: 50,
        expectedStackHeads: [{ number: 3, headSha: "ccc" }],
      };
      yield* service.runAction(input);
      assert.strictEqual(taken, 1);
      const unrelated = { ...input, number: 8 };
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackRebase = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      stackRebase = true;
      stackActions = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      assert.strictEqual(taken, 1);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackActions = true;
      mutationFails = true;
      yield* Effect.flip(service.runAction(input));
      assert.strictEqual(taken, 2);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 2);
    }),
);

it.effect("refuses a way of updating a branch that the host or the viewer does not allow", () =>
  Effect.gen(function* () {
    let taken: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "update-branch"],
            mergeMethods: ["merge"],
            updateMethods: ["merge"],
            search: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close", "update-branch"],
              comment: true,
              resolve: true,
              verdicts: ["comment"],
              requestReviewers: false,
              updateMethods: ["merge"],
            }),
          runAction: (input) => {
            taken = input.updateMethod ?? "default";
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(
      service.runAction({ ...reference, action: "update-branch", updateMethod: "rebase" }),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(taken, null);

    yield* service.runAction({ ...reference, action: "update-branch", updateMethod: "merge" });
    assert.strictEqual(taken, "merge");
  }),
);

it.effect("hands a host's own resume position back on the next read", () =>
  Effect.gen(function* () {
    const resumed: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            resumed.push(input.cursor?.resumeAfter);
            return Effect.succeed({
              items: [changeRequest(resumed.length, "2026-07-02T00:00:00Z")],
              truncated: true,
              continues: true,
              resumeAfter: `2026-07-01T00:00:00.000Z~${resumed.length}`,
            });
          },
        }),
      ],
    });

    const first = yield* service.list({ state: "open", limit: 1 });
    yield* service.list({ state: "open", limit: 1, cursors: first.nextCursors });
    assert.deepStrictEqual(resumed, [undefined, "2026-07-01T00:00:00.000Z~1"]);
  }),
);

it.effect("keeps Azure continuation cursors separate for repositories with the same name", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/project/_git/web`,
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return {
                items: [changeRequest(7, "2026-07-02T00:00:00Z")],
                truncated: true,
                continues: true,
              };
            }),
        }),
      ],
    });
    const first = yield* service.list({ state: "open" });
    assert.lengthOf(Object.keys(first.nextCursors), 2);
    const key = Object.keys(first.nextCursors).find((key) => key.includes("org-b"))!;
    seen.length = 0;
    yield* service.list({ state: "open", cursors: { [key]: first.nextCursors[key]! } });
    assert.deepStrictEqual(seen, ["/org-b"]);
  }),
);

it.effect("pauses uncached activity on a host after one activity read is rate limited", () =>
  Effect.gen(function* () {
    let activityReads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/repo",
          repository: "acme/web",
          provider: "gitlab",
          host: "gitlab.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestActivity: () =>
            Effect.suspend(() => {
              activityReads++;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
                  operation: "getChangeRequestActivity",
                  reason: "rate-limited",
                  detail: "API rate limit exceeded.",
                }),
              );
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    expect(yield* Effect.result(service.activity(reference))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: { _tag: "PullRequestProviderError", reason: "rate-limited" },
      },
    });
    assert.strictEqual(activityReads, 1);

    // A different change request cannot reuse the first request's cached failure.
    expect(yield* Effect.result(service.activity({ ...reference, number: 2 }))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: {
          _tag: "PullRequestProviderError",
          reason: "rate-limited",
          cause: {
            _tag: "SourceControlRateLimitPausedError",
            host: "gitlab.example.test",
          },
        },
      },
    });
    assert.strictEqual(activityReads, 1);
  }),
);

it.effect("rereads a held open summary once it is too old, and keeps a merged one", () =>
  Effect.gen(function* () {
    let reads = 0;
    let state: "open" | "merged" = "open";
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              reads += 1;
              return { ...changeRequest(1, "2026-07-02T00:00:00Z"), state };
            }),
        }),
      ],
    });
    const read = service.summary({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
    });

    yield* read;
    yield* TestClock.adjust("4 minutes");
    yield* read;
    assert.strictEqual(reads, 1);

    // Serving the held summary must not restart its age.
    state = "merged";
    yield* TestClock.adjust("1 minute");
    assert.strictEqual((yield* read).state, "merged");
    assert.strictEqual(reads, 2);

    yield* TestClock.adjust("1 hour");
    yield* read;
    assert.strictEqual(reads, 2);
  }),
);

it.effect("does not pause a host for a read its transport already held back", () =>
  Effect.gen(function* () {
    let activityReads = 0;
    const github = SourceControlProviderKind.make("github");
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(github, {
          getChangeRequestActivity: () =>
            Effect.suspend(() => {
              activityReads += 1;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: github,
                  operation: "getChangeRequestActivity",
                  reason: "rate-limited",
                  detail: "GraphQL reserve reached.",
                  retryAt: 3_600_000,
                  cause: new SourceControlRateLimit.SourceControlRateLimitPausedError({
                    provider: github,
                    host: "github.com",
                    retryAt: 3_600_000,
                  }),
                }),
              );
            }),
          getDiff: () => Effect.succeed({ patch: "diff", truncated: false, nextCursor: null }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    expect(yield* Effect.flip(service.activity(reference))).toMatchObject({
      cause: { reason: "rate-limited" },
    });
    assert.strictEqual(activityReads, 1);
    // Another quota on the same host still answers.
    assert.strictEqual((yield* service.diff(reference)).patch, "diff");
  }),
);

it.effect("rejects invalid or path-traversal repository refs before calling any provider", () =>
  Effect.gen(function* () {
    let providerCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getDiff: () =>
            Effect.sync(() => {
              providerCalls += 1;
              return { patch: "", truncated: false, nextCursor: null };
            }),
        }),
      ],
    });
    for (const repository of ["../user#", "owner/..", "owner/repo?x=1#", "owner/repo%2f.."]) {
      const error = yield* Effect.flip(
        service.diff({
          projectId: "p1" as ProjectId,
          host: "github.com",
          repository,
          number: 1,
        }),
      );
      assert.strictEqual(error._tag, "PullRequestOperationError");
    }
    assert.strictEqual(providerCalls, 0);
  }),
);

it.effect("updates summary review, checks, headSha, and auto-merge from a newer detail read", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              reviewDecision: "approved",
              checksState: "passing",
              headSha: "old-head",
              baseSha: "old-base",
            }),
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("updated body", 2),
              updatedAt: "2026-07-03T00:00:00Z",
              reviewDecision: "changes-requested",
              headSha: "new-head",
              baseSha: "new-base",
              autoMergeEnabled: true,
              autoMergeMethod: "squash",
              checks: [{ name: "ci", status: "failure", description: null, url: null }],
            }),
        }),
      ],
    });
    const initial = yield* service.summary(reference);
    assert.strictEqual(initial.reviewDecision, "approved");
    assert.strictEqual(initial.checksState, "passing");

    yield* service.detail(reference);
    const updated = yield* service.summary(reference);
    assert.strictEqual(updated.reviewDecision, "changes-requested");
    assert.strictEqual(updated.checksState, "failing");
    assert.strictEqual(updated.headSha, "new-head");
    assert.strictEqual(updated.baseSha, "new-base");
    assert.strictEqual(updated.autoMergeEnabled, true);
    assert.strictEqual(updated.autoMergeMethod, "squash");
  }),
);

it.effect("invalidates in-memory detail cache when a multi-step mutation partially fails", () =>
  Effect.gen(function* () {
    const github = SourceControlProviderKind.make("github");
    const labels = ["blue", "green"];
    let detailReads = 0;
    let setLabelsCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const provider = fakePullRequestProvider(github, {
      getChangeRequest: () =>
        Effect.sync(() => {
          detailReads += 1;
          return {
            ...hostedChangeRequest("body"),
            labels: labels.map((name) => ({ name, color: "ffffff", description: null })),
          };
        }),
      setLabels: (input) =>
        Effect.suspend(() => {
          setLabelsCalls += 1;
          // Simulate removing the first label on the host before failing on the second.
          const first = input.labels[0];
          const idx = first === undefined ? -1 : labels.indexOf(first);
          if (idx >= 0) labels.splice(idx, 1);
          return Effect.fail(
            new PullRequestProviderError({
              provider: github,
              operation: "setLabels",
              reason: "failed",
              detail: "Failed removing second label.",
            }),
          );
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [{ ...provider, capabilities: { ...provider.capabilities, labels: true } }],
    });

    const before = yield* service.detail(reference);
    assert.deepStrictEqual(
      before.labels.map((label) => label.name),
      ["blue", "green"],
    );
    const failed = yield* Effect.flip(
      service.setLabels({ ...reference, labels: ["blue", "green"], applied: false }),
    );
    assert.strictEqual(failed._tag, "PullRequestOperationError");
    assert.strictEqual(setLabelsCalls, 1);

    const after = yield* service.detail(reference);
    assert.ok(detailReads >= 2);
    assert.deepStrictEqual(
      after.labels.map((label) => label.name),
      ["green"],
    );
  }),
);

it.effect("does not cache a diff under a requested revision when the PR head moved", () =>
  Effect.gen(function* () {
    let hostRevision = { headSha: "sha-B", baseSha: "base-1" };
    let diffCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), ...hostRevision })),
          getDiff: () =>
            Effect.sync(() => {
              diffCalls += 1;
              return { patch: `patch-${hostRevision.headSha}`, truncated: false, nextCursor: null };
            }),
        }),
      ],
    });

    // Request sha-A while host is actually on sha-B: mismatch must not be cached under sha-A.
    const stale = yield* service.diff({
      ...reference,
      revision: { headSha: "sha-A", baseSha: "base-1" },
    });
    assert.strictEqual(stale.patch, "patch-sha-B");

    hostRevision = { headSha: "sha-A", baseSha: "base-1" };
    const fresh = yield* service.diff({
      ...reference,
      revision: { headSha: "sha-A", baseSha: "base-1" },
    });
    assert.strictEqual(fresh.patch, "patch-sha-A");
    assert.strictEqual(diffCalls, 2);

    // Once verified at sha-A, subsequent reads reuse the cached patch.
    const cached = yield* service.diff({
      ...reference,
      revision: { headSha: "sha-A", baseSha: "base-1" },
    });
    assert.strictEqual(cached.patch, "patch-sha-A");
    assert.strictEqual(diffCalls, 2);
  }),
);

it.effect(
  "does not cache error-bearing listing continuations and preserves failed slice cursors",
  () =>
    Effect.gen(function* () {
      const github = SourceControlProviderKind.make("github");
      let page2Calls = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(github, {
            listChangeRequests: (input) => {
              if (input.cursor === undefined) {
                return Effect.succeed({
                  items: [changeRequest(2, "2026-07-02T00:00:00Z")],
                  truncated: true,
                  continues: true,
                });
              }
              page2Calls += 1;
              if (page2Calls === 1) {
                return Effect.fail(
                  new PullRequestProviderError({
                    provider: github,
                    operation: "listChangeRequests",
                    reason: "failed",
                    detail: "Transient backend error",
                  }),
                );
              }
              return Effect.succeed({
                items: [changeRequest(1, "2026-07-01T00:00:00Z")],
                truncated: false,
                continues: true,
              });
            },
          }),
        ],
      });

      const first = yield* service.list({ state: "open" });
      const cursors = first.nextCursors;
      assert.strictEqual(Object.keys(cursors).length, 1);

      const failed = yield* service.list({ state: "open", cursors });
      assert.strictEqual(failed.errors.length, 1);
      assert.deepStrictEqual(failed.nextCursors, cursors);

      // Immediate retry with the same cursor recovers instead of hitting a 30s cached failure.
      const recovered = yield* service.list({ state: "open", cursors: failed.nextCursors });
      assert.strictEqual(recovered.errors.length, 0);
      assert.deepStrictEqual(
        recovered.entries.map((entry) => entry.number),
        [1],
      );
      assert.strictEqual(page2Calls, 2);
    }),
);

it.effect("orders and compares PR timestamps with timezone offsets by instant", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                // 2026-07-05T23:00:00Z (older)
                changeRequest(1, "2026-07-06T01:00:00+02:00"),
                // 2026-07-05T23:30:00Z (30 min newer)
                changeRequest(2, "2026-07-05T23:30:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-06T01:00:00+02:00"),
              title: "Older offset title",
            }),
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("body"),
              title: "Newer UTC title",
              updatedAt: "2026-07-05T23:30:00Z",
            }),
        }),
      ],
    });

    const listed = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      listed.entries.map((entry) => entry.number),
      [2, 1],
    );
    const cursor = Object.values(listed.nextCursors)[0]!;
    assert.ok(cursor.startsWith("2026-07-06T01:00:00+02:00|"));

    yield* service.summary(reference);
    yield* service.detail(reference);
    assert.strictEqual((yield* service.summary(reference)).title, "Newer UTC title");
  }),
);

it.effect("never re-exposes pre-mutation detail after 2,048 distinct ref invalidations", () =>
  Effect.gen(function* () {
    let title = "first";
    let detailReads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              detailReads += 1;
              return { ...hostedChangeRequest("body"), title };
            }),
        }),
      ],
    });

    assert.strictEqual((yield* service.detail(reference)).title, "first");
    title = "second";
    yield* service.comment({ ...reference, body: "bump" });
    assert.strictEqual((yield* service.detail(reference)).title, "second");

    // Churn past REF_EPOCH_CAPACITY (2,048) on other PR numbers.
    for (let number = 2; number <= 2_060; number++) {
      yield* service.comment({ ...reference, number, body: "churn" });
    }
    const afterChurn = yield* service.detail(reference);
    assert.strictEqual(afterChurn.title, "second");
    assert.ok(detailReads >= 2);
  }),
);
