import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  PullRequestOperationError,
  type OrchestrationProjectShell,
  type PullRequestActionInput,
  type PullRequestDiffResult,
  type PullRequestSubmitReviewInput,
  type PullRequestActivity,
  type PullRequestListInput,
  type PullRequestDetail,
  type PullRequestRef,
  type ThreadPullRequestLink,
  type RuntimeMode,
  SourceControlProviderKind,
} from "@hobotnica/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../../../config.ts";
import { makePatchFiles } from "../../../pullRequest/PullRequestPatchFiles.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, type Tool } from "effect/ai";
import * as McpProviderSessions from "@hobotnica/provider-core/server/McpProviderSessions";

import * as GitManager from "../../../git/GitManager.ts";
import { EventSinkV2 } from "../../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestWatchReactor from "../../../orchestration-v2/PullRequestWatchReactor.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { listThreadPullRequests } from "../../PullRequestMcpService.ts";
import * as PullRequestMcpService from "../../PullRequestMcpService.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  CreatePullRequestResult,
  NO_WATCH_ARMED_NEXT,
  type ReadPullRequestResult,
} from "../../pullRequests/errors.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { PullRequestsToolkit } from "./tools.ts";

const encodeCreated = Schema.encodeSync(CreatePullRequestResult);
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly stateDir?: string;
  readonly readOnly?: boolean;
  readonly clientCaller?: true;
  readonly thread?: PullRequestTestThread | null;
  /** Calls as a wave seat, with its siblings readable by the engine. */
  readonly wave?: true;
  readonly project?: OrchestrationProjectShell | null;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly watches?: Partial<PullRequestWatchService.PullRequestWatchService["Service"]>;
}

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  // The thread as the engine reads it now, so a test can land a new snapshot mid-action.
  const thread = yield* Ref.make<PullRequestTestThread | null>(
    options.thread === undefined ? makeThread([]) : options.thread,
  );
  const project = options.project === undefined ? makeProject() : options.project;
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerServices = Layer.mergeAll(
    NodeFileSystem.layer,
    NodePath.layer,
    options.stateDir === undefined
      ? Layer.empty
      : Layer.mock(ServerConfig)({ stateDir: options.stateDir } as never),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeed(Option.fromNullishOr(project)),
      listShells: () => Effect.succeed(options.projects ?? (project ? [project] : [])),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Ref.get(thread).pipe(
          Effect.map((current) =>
            current !== null && id === current.id ? v2PullRequestThread(current) : null,
          ),
        ),
      dispatch,
      ...(options.wave ? McpToolAccessTestkit.waveFixtureReads : {}),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      withSharedProjectReads: (effect) => effect,
      addressedProject: () => Effect.succeed(project ?? undefined),
      invalidate: () => Effect.void,
      ...options.pullRequests,
    }),
    Layer.mock(GitManager.GitManager)({
      pullRequestDetail: ({ reference }) =>
        options.pullRequests!.detail!({ ...reference, allowStale: false }),
      ...options.git,
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    ServerSettings.layerTest(),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const layerDependencies = (
    options.watches === undefined
      ? PullRequestWatchService.layer
      : Layer.mock(PullRequestWatchService.PullRequestWatchService)(options.watches)
  ).pipe(Layer.provideMerge(layerServices));
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(PullRequestMcpService.layer),
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...invocation(capabilities),
        ...(options.readOnly ? { workspaceAccess: "read_only" as const } : {}),
        ...(options.clientCaller
          ? {
              thread: undefined,
              client: {
                sessionId: "outside-client",
                label: "Outside",
                access: "full-access" as const,
              },
            }
          : {}),
        ...(options.wave
          ? {
              thread: {
                ...invocation(capabilities).thread!,
                threadId: McpToolAccessTestkit.waveFixture.caller.id,
              },
            }
          : {}),
      }),
      Effect.provide(layerDependencies),
    );
  return { commands, call, layerDependencies, thread };
});

describe("pull request toolkit handlers", () => {
  it.effect("refuses a credential without the pull-requests capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_pull_requests", {}, ["preview"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "McpCapabilityUnavailableError",
        capability: "pull-requests",
        threadId: THREAD_ID,
      });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("a wave seat reads a sibling's pull requests as a missing thread's", () =>
    Effect.gen(function* () {
      const { dispatcher, sibling, siblingFork } = McpToolAccessTestkit.waveFixture;
      const harness = yield* makeHarness({ wave: true });
      for (const threadId of [
        sibling.id,
        siblingFork.id,
        ThreadId.make("wave-sibling-fork"),
        ThreadId.make("missing"),
      ]) {
        const error = yield* harness
          .call("list_thread_pull_requests", { threadId })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ code: "thread_not_found" });
        expect(error.message).toBe(`Thread ${threadId} was not found.`);
      }
      yield* harness.call("list_thread_pull_requests", { threadId: dispatcher.id });
    }),
  );

  it.effect("points a bare thread uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
      const harness = yield* makeHarness({
        thread: { ...makeThread([]), id: ThreadId.make(`mcp:${bareId}`) },
      });
      const error = yield* harness
        .call("link_pull_request", { threadId: bareId, number: 123 })
        .pipe(Effect.flip);
      expect(error.message).toBe(`Thread ${bareId} was not found. Did you mean \`mcp:${bareId}\`?`);
      expect(error).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "thread_not_found" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/T3Tools/T3Code/pull/123/files",
      });
      expect(result).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 123,
        url: "https://github.com/T3Tools/T3Code/pull/123/files",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.pull-request.link",
          threadId: THREAD_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("links and unlinks a PR named by number alone in the project's repository", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_pull_request", { number: 123 });
      expect(result).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 123,
        url: "https://github.com/t3tools/t3code/pull/123",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.pull-request.link",
          threadId: THREAD_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          source: "agent",
        },
      ]);

      const unlinkHarness = yield* makeHarness({ thread: makeThread([makeLink(123)]) });
      const unlinked = yield* unlinkHarness.call("unlink_pull_request", { number: 123 });
      expect(unlinked).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 123,
        wasLinked: true,
      });
    }),
  );

  it.effect("asks a subagent thread to end with its PR report after it links", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
      });
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/124",
      });
      expect(result).toMatchObject({ number: 124, next: CHILD_PULL_REQUEST_REPORT_NEXT });
    }),
  );

  it.effect("builds the URL in the project host's own shape", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "github.example.test/group/project",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@github.example.test:group/project.git",
          },
          provider: SourceControlProviderKind.make("github"),
          displayName: "group/project",
        }),
      });
      const result = yield* harness.call("link_pull_request", {
        repository: "group/project",
        number: 42,
      });
      expect("url" in result ? result.url : undefined).toBe(
        "https://github.example.test/group/project/pull/42",
      );
      expect("host" in result ? result.host : undefined).toBe("github.example.test");
      const other = yield* harness.call("link_pull_request", {
        host: "ghe.example.test",
        repository: "team/repo",
        number: 7,
      });
      expect("url" in other ? other.url : undefined).toBe(
        "https://ghe.example.test/team/repo/pull/7",
      );
      const onGitHub = yield* harness.call("link_pull_request", {
        host: "github.com",
        repository: "acme/web",
        number: 9,
      });
      expect("url" in onGitHub ? onGitHub.url : undefined).toBe(
        "https://github.com/acme/web/pull/9",
      );
    }),
  );

  it.effect("links a URL but not a bare number when the project's host is unknown", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "scm.example.test/acme/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "http://dummy:secret@scm.example.test:8080/acme/repo",
          },
          provider: SourceControlProviderKind.make("unknown"),
          displayName: "acme/repo",
        }),
      });
      const bareNumber = yield* harness
        .call("link_pull_request", { number: 124 })
        .pipe(Effect.flip);
      expect(bareNumber).toMatchObject({ _tag: "PullRequestUrlUnavailableError" });

      const invalidUrl = yield* harness
        .call("link_pull_request", { url: "https://example.test/nope" })
        .pipe(Effect.flip);
      expect(invalidUrl).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
      expect(invalidUrl.message).toBe(
        "This is not a recognised pull request URL. Pass number, or repository with number.",
      );

      const noRepository = yield* makeHarness({ project: makeProject(null) });
      const defaultUnavailable = yield* noRepository
        .call("link_pull_request", { number: 124 })
        .pipe(Effect.flip);
      expect(defaultUnavailable).toMatchObject({
        _tag: "PullRequestDefaultRepositoryUnavailableError",
      });

      const repositoryAlone = yield* harness
        .call("link_pull_request", { repository: "acme/repo" })
        .pipe(Effect.flip);
      expect(repositoryAlone).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });
      expect(repositoryAlone.message).toBe(
        "Pass url, or number (this project's repository), or repository with number.",
      );

      const supplied = "https://scm.example.test/acme/repo/pull/123";
      const fromUrl = yield* harness.call("link_pull_request", { url: supplied });
      expect(fromUrl).toEqual({
        host: "scm.example.test",
        repository: "acme/repo",
        number: 123,
        url: supplied,
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 123, url: supplied },
      ]);
    }),
  );

  it.effect("says when repository is not owner/repo on a known host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ project: makeProject() });
      const error = yield* harness
        .call("link_pull_request", { repository: "github.com/org/repo", number: 1 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestRepositoryInvalidError" });
      expect(error.message).toContain("owner/repo");
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("treats a duplicate link as alreadyLinked rather than an error", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(123)]),
        reject: (command) =>
          command.type === "thread.pull-request.link" ? "already linked" : null,
      });
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/123",
      });
      expect(result.alreadyLinked).toBe(true);
    }),
  );

  it.effect("unlinks a linked pull request and reports a missing one as wasLinked=false", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(5)]),
        reject: (command) =>
          command.type === "thread.pull-request.unlink" && command.number !== 5
            ? "not linked"
            : null,
      });
      const linked = yield* harness.call("unlink_pull_request", {
        repository: "t3tools/t3code",
        number: 5,
      });
      expect(linked).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 5,
        wasLinked: true,
      });
      const missing = yield* harness.call("unlink_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/9",
      });
      expect("wasLinked" in missing ? missing.wasLinked : undefined).toBe(false);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.unlink", number: 5 },
      ]);
    }),
  );

  it.effect("reports a dismissed stack member as not linked and leaves it dismissed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(9, { source: "stack-dismissed" })]),
      });
      const result = yield* harness.call("unlink_pull_request", {
        repository: "t3tools/t3code",
        number: 9,
      });
      expect("wasLinked" in result ? result.wasLinked : undefined).toBe(false);
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("links several pull requests in one call", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
      });
      const url = (number: number) => `https://github.com/t3tools/t3code/pull/${number}`;
      const result = yield* harness.call("link_pull_request", {
        urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
      });
      expect(result).toEqual({
        linked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [2, 3] }],
        alreadyLinked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [1] }],
        linkedCount: 3,
        invalidUrls: ["https://example.com/not-a-pr"],
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 2, source: "agent" },
        { type: "thread.pull-request.link", number: 3, source: "agent" },
      ]);
    }),
  );

  it.effect("unlinks every visible pull request in the given states in one call", () =>
    Effect.gen(function* () {
      const withState = (number: number, state: "open" | "closed" | "merged") => {
        const link = makeLink(number, { headBranch: `branch-${number}` });
        return { ...link, snapshot: { ...link.snapshot!, state } };
      };
      const harness = yield* makeHarness({
        thread: makeThread([
          withState(1, "merged"),
          withState(2, "open"),
          withState(3, "closed"),
          makeLink(4),
          { ...withState(5, "merged"), source: "stack-dismissed" },
        ]),
      });
      const result = yield* harness.call("unlink_pull_request", {
        states: ["closed", "merged"],
      });
      expect(result).toEqual({
        unlinked: [
          { host: "github.com", repository: "t3tools/t3code", state: "merged", numbers: [1] },
          { host: "github.com", repository: "t3tools/t3code", state: "closed", numbers: [3] },
        ],
        unlinkedCount: 2,
        remaining: 2,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.unlink", number: 1 },
        { type: "thread.pull-request.unlink", number: 3 },
      ]);
    }),
  );

  it.effect("lists visible links with host state and derived chain order", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([
          makeLink(3, { headBranch: "feat-c", baseBranch: "feat-b", source: "agent" }),
          makeLink(1, { headBranch: "feat-a", baseBranch: "main", source: "created" }),
          makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a", source: "agent" }),
          makeLink(9, { source: "stack-dismissed" }),
          makeLink(10),
        ]),
      });
      const result = yield* harness.call("list_thread_pull_requests", {});
      expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 10]);
      expect(result.pullRequests[2]).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 3,
        url: "https://github.com/t3tools/t3code/pull/3",
        source: "agent",
        watching: false,
        state: "open",
        title: "PR 3",
        headBranch: "feat-c",
        baseBranch: "feat-b",
        isDraft: false,
        stack: { kind: "derived", position: 3, size: 3 },
      });
      expect(result.pullRequests[3]).toMatchObject({
        number: 10,
        state: null,
        title: null,
        headBranch: null,
        stack: null,
      });
      expect(result.chains).toEqual([
        { kind: "derived", numbers: [1, 2, 3] },
        { kind: "derived", numbers: [10] },
      ]);
    }),
  );
});

describe("listThreadPullRequests", () => {
  it("reports a native stack position for each member", () => {
    const stack = {
      kind: "native" as const,
      id: "stack-1",
      number: 1,
      url: "https://github.com/t3tools/t3code/stack/1",
      base: "main",
      layers: [
        { number: 1, headBranch: "a", state: "open" as const },
        { number: 2, headBranch: "b", state: "open" as const },
      ],
    };
    const result = listThreadPullRequests({
      pullRequests: [
        makeLink(2, { stack, source: "stack" }),
        makeLink(1, { stack, source: "created" }),
      ],
    });
    expect(result.pullRequests.map((entry) => [entry.number, entry.stack])).toEqual([
      [1, { kind: "native", position: 1, size: 2 }],
      [2, { kind: "native", position: 2, size: 2 }],
    ]);
    expect(result.chains).toEqual([{ kind: "native", numbers: [1, 2] }]);
  });

  it("gives pull requests built on the same one the same position", () => {
    const result = listThreadPullRequests({
      pullRequests: [
        makeLink(1, { headBranch: "feat-a", baseBranch: "main" }),
        makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a" }),
        makeLink(3, { headBranch: "feat-c", baseBranch: "feat-a" }),
      ],
    });
    expect(result.pullRequests.map((entry) => [entry.number, entry.stack])).toEqual([
      [1, { kind: "derived", position: 1, size: 3 }],
      [2, { kind: "derived", position: 2, size: 3 }],
      [3, { kind: "derived", position: 2, size: 3 }],
    ]);
    expect(result.chains).toEqual([{ kind: "derived", numbers: [1, 2, 3] }]);
  });

  it("pages a large list once through, with each page's stacks whole", () => {
    const thread = {
      pullRequests: [
        makeLink(1, { headBranch: "feat-a" }),
        ...Array.from({ length: 118 }, (_, index) => makeLink(index + 2)),
        makeLink(120, { headBranch: "feat-z", baseBranch: "feat-a" }),
      ],
    };
    const pages = [listThreadPullRequests(thread)];
    for (let next = pages[0]!.nextCursor; next !== null; next = pages.at(-1)!.nextCursor) {
      pages.push(listThreadPullRequests(thread, next));
    }
    expect(pages.map((page) => page.pullRequests.length)).toEqual([50, 50, 20]);
    expect(pages.flatMap((page) => page.pullRequests.map((entry) => entry.number))).toEqual(
      Array.from({ length: 120 }, (_, index) => index + 1),
    );
    const stack = { kind: "derived", numbers: [1, 120] };
    expect(pages.map((page) => page.chains.length)).toEqual([50, 50, 20]);
    expect(pages.map((page) => page.chains.filter((chain) => chain.numbers.length > 1))).toEqual([
      [stack],
      [],
      [stack],
    ]);

    // Unlinking the first page must not shift the cursor past PRs not yet seen.
    const remaining = { pullRequests: thread.pullRequests.slice(50) };
    expect(
      listThreadPullRequests(remaining, pages[0]!.nextCursor!).pullRequests.map(
        (entry) => entry.number,
      ),
    ).toEqual(Array.from({ length: 50 }, (_, index) => index + 51));
  });

  it("filters by state before paging, counting a PR with no known state as open", () => {
    const merged = (number: number) => {
      const link = makeLink(number, { headBranch: `feat-${number}` });
      return { ...link, snapshot: { ...link.snapshot!, state: "merged" as const } };
    };
    const thread = {
      pullRequests: [
        ...Array.from({ length: 50 }, (_, index) => merged(index + 1)),
        ...Array.from({ length: 10 }, (_, index) => makeLink(index + 51)),
      ],
    };
    const open = listThreadPullRequests(thread, undefined, ["open"]);
    expect(open.pullRequests.map((entry) => entry.number)).toEqual(
      Array.from({ length: 10 }, (_, index) => index + 51),
    );
    expect(open.nextCursor).toBeNull();
    expect(listThreadPullRequests(thread, undefined, ["merged"]).nextCursor).toBeNull();
  });
});

describe("source control tools", () => {
  const branchThread = {
    ...makeThread([]),
    worktreePath: "/workspace/worktree",
    branchPullRequest: {
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      url: "https://github.com/t3tools/t3code/pull/42",
    },
  };
  const detail = {
    title: "Add tools",
    body: "Adds tools.",
    state: "open",
    isDraft: false,
    visibility: "private",
    author: null,
    headBranch: "tools",
    baseBranch: "main",
    headSha: "abc123",
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    reviewDecision: "approved",
    mergeCapabilities: { merge: true, squash: true, rebase: false },
    mergedAt: null,
    labels: [],
    reviewers: [],
    checks: [
      { name: "CI", status: "success", description: null, url: null },
      { name: "Lint", status: "failure", description: null, url: null },
      { name: "E2E", status: "cancelled", description: null, url: null },
      { name: "Deploy", status: "pending", description: null, url: null },
      {
        name: "Approval",
        status: "action-required",
        description: null,
        url: null,
        placeholder: true,
      },
      { name: "Docs", status: "skipped", description: null, url: null },
      { name: "Review", status: "neutral", description: null, url: null },
    ],
  } as unknown as PullRequestDetail;
  const reviewThread = (id: string, isResolved: boolean) => ({
    id,
    path: "a.ts",
    line: 1,
    side: "right" as const,
    isResolved,
    isOutdated: false,
    comments: [],
  });
  const activity: PullRequestActivity = {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
  };

  it.effect("reads the thread's branch PR compactly, adding only the sections asked", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      let reviewThreadsTruncated = false;
      let activityReads = 0;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
          activity: () =>
            Effect.sync(() => {
              activityReads++;
              return { ...activity, reviewThreadsTruncated };
            }),
        },
      });
      const compact = yield* harness.call("pull_request_read", {});
      expect(compact).toMatchObject({
        visibility: "private",
        headSha: "abc123",
        checks: {
          passed: 1,
          skipped: 1,
          neutral: 1,
          pending: 1,
          failed: ["Lint", "E2E"],
          incomplete: true,
        },
        unresolvedThreads: null,
        reviewDecision: "approved",
        mergeCapabilities: { merge: true, squash: true, rebase: false },
      });
      expect(activityReads).toBe(0);
      expect(compact.body).toBeUndefined();
      expect(compact.checkRuns).toBeUndefined();
      expect(compact.conversation).toBeUndefined();
      expect(compact.unresolvedThreadsTruncated).toBeUndefined();
      const result = yield* harness.call("pull_request_read", { include: ["body", "threads"] });
      expect(asked[1]).toEqual({
        projectId: PROJECT_ID,
        host: "github.com",
        repository: "t3tools/t3code",
        number: 42,
        allowStale: false,
      });
      expect(result.body).toBe("Adds tools.");
      expect(result.checkRuns).toBeUndefined();
      expect(result.conversation?.comments).toBeUndefined();
      expect(result.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual([
        "open-thread",
      ]);
      // A fetched, truncated review list reports a lower bound.
      reviewThreadsTruncated = true;
      expect(yield* harness.call("pull_request_read", { include: ["threads"] })).toMatchObject({
        unresolvedThreads: 1,
        unresolvedThreadsTruncated: true,
      });
      const commentsOnly = yield* harness.call("pull_request_read", { include: ["comments"] });
      expect(commentsOnly.conversation?.truncated).toBe(false);
      const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
      expect(threadsOnly.conversation?.truncated).toBe(true);
    }),
  );

  it.effect("names reviewers and labels, and lists passing check runs only when asked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () =>
            Effect.succeed({
              ...detail,
              reviewers: [{ login: "ana", name: "Ana", avatarUrl: null }],
              labels: [{ name: "bug", color: "d73a4a" }],
            }),
        },
      });
      const failing = yield* harness.call("pull_request_read", { include: ["checks"] });
      expect(failing).toMatchObject({ reviewers: ["ana"], labels: ["bug"] });
      expect(failing.checkRuns?.map((check) => check.name)).toEqual([
        "Lint",
        "E2E",
        "Deploy",
        "Approval",
      ]);
      const every = yield* harness.call("pull_request_read", {
        include: ["checks"],
        includePassingChecks: true,
      });
      expect(every.checkRuns).toHaveLength(7);
    }),
  );

  it.effect("pages a long conversation and the PR list through the cursors they return", () =>
    Effect.gen(function* () {
      const comment = (body: string) =>
        ({ id: body.slice(0, 8), author: null, body, createdAt: "2026-11-01T00:00:00Z" }) as never;
      const long = (id: string) => ({
        ...reviewThread(id, false),
        comments: [comment("x".repeat(20_000))],
      });
      const listed: Array<PullRequestListInput> = [];
      const continued: Array<string> = [];
      let firstResolved = false;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () =>
            Effect.sync(() => ({
              ...activity,
              reviewThreads: [
                {
                  ...long("first"),
                  isResolved: firstResolved,
                  nextCommentsCursor: "later",
                },
                long("second"),
                reviewThread("done-thread", true),
              ],
            })),
          threadComments: (input) =>
            Effect.sync(() => {
              continued.push(input.threadId);
              return { comments: [comment("reply")], nextCursor: null };
            }),
          list: (input) =>
            Effect.sync(() => listed.push(input)).pipe(
              Effect.as({
                viewers: {},
                providers: [],
                entries: [],
                errors: [],
                truncated: input.cursors === undefined,
                nextCursors: input.cursors === undefined ? { "t3tools/t3code": "page-2" } : {},
              }),
            ),
        },
      });
      const first = yield* harness.call("pull_request_read", { include: ["threads"] });
      expect(first.conversation?.reviewThreads).toMatchObject([
        { id: "first", moreComments: true, comments: [{}] },
      ]);
      // The host is asked for a thread's later comments only once a cursor continues it.
      expect(continued).toEqual([]);
      const cursor = first.conversation?.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      // The agent resolves what it read; the next page still finishes that thread.
      firstResolved = true;
      const second = yield* harness.call("pull_request_read", { cursor: cursor! });
      expect(second.conversation?.comments).toBeUndefined();
      expect(second.conversation?.reviewThreads).toMatchObject([
        { id: "first", moreComments: false, comments: [{ body: "reply" }] },
        { id: "second", moreComments: false, comments: [{}] },
      ]);
      expect(continued).toEqual(["first"]);
      expect(second.conversation?.nextCursor).toBeNull();
      // A cursor past the current end finishes instead of repeating an empty page.
      const stale = Base64Url.encode(
        JSON.stringify({
          targetKey: "github.com/t3tools/t3code#42",
          threads: 99,
          comments: null,
          includeResolved: false,
        }),
      );
      const past = yield* harness.call("pull_request_read", { cursor: stale });
      expect(past.conversation).toMatchObject({ reviewThreads: [], nextCursor: null });
      // Legacy unbound conversation cursors without targetKey are rejected cleanly.
      const unbound = Base64Url.encode(
        JSON.stringify({ threads: 99, comments: null, includeResolved: false }),
      );
      const unboundErr = yield* harness
        .call("pull_request_read", { cursor: unbound })
        .pipe(Effect.flip);
      expect(unboundErr._tag).toBe("PullRequestCursorInvalidError");

      const page = yield* harness.call("pull_request_list", {});
      yield* harness.call("pull_request_list", { cursor: page.nextCursor! });
      expect(listed.map((input) => input.cursors)).toEqual([
        undefined,
        { "t3tools/t3code": "page-2" },
      ]);
      const invalid = yield* harness
        .call("pull_request_read", { cursor: "not-a-cursor" })
        .pipe(Effect.flip);
      expect(invalid._tag).toBe("PullRequestCursorInvalidError");
    }),
  );

  it.effect("shortens only bot issue reports before paging and binds full text to its PR", () =>
    Effect.gen(function* () {
      const body = `Report <!-- hidden --><details><summary><img alt="Failed"> Tests</summary>${"🦑".repeat(10000)}</details>`;
      const report = {
        id: "1",
        kind: "issue-comment" as const,
        author: { login: "bot", name: null, avatarUrl: null, isBot: true },
        body,
        createdAt: "2026-11-01T00:00:00Z",
        url: null,
        path: null,
        reviewState: null,
      };
      const human = `<details>${"x".repeat(400)}</details>`;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () =>
            Effect.succeed({
              ...activity,
              commentCount: 3,
              comments: [
                report,
                { ...report, id: "2", body: human, author: null },
                { ...report, id: "3", body: human, kind: "review" },
              ],
            }),
        },
      });
      const page = yield* harness.call("pull_request_read", { include: ["comments"] });
      const comments = page.conversation!.comments!;
      expect(comments.map((c) => c.body)).toEqual([
        expect.stringContaining("Failed Tests"),
        human,
        human,
      ]);
      expect(comments[0]!.body).not.toContain("hidden");
      const cursor = comments[0]!.fullTextCursor!;
      expect(cursor).toBeTruthy();
      expect(
        yield* Effect.flip(harness.call("pull_request_read", { number: 43, cursor })),
      ).toMatchObject({ _tag: "PullRequestCursorInvalidError" });
      const first = yield* harness.call("pull_request_read", { cursor });
      const second = yield* harness.call("pull_request_read", {
        cursor: first.conversation!.nextCursor!,
      });
      expect(first.conversation!.comments![0]!.body + second.conversation!.comments![0]!.body).toBe(
        body,
      );
      expect(second.conversation!.nextCursor).toBeNull();
    }),
  );

  it.effect("keeps every conversation page under the byte cap and returns each comment once", () =>
    Effect.gen(function* () {
      const comment = (id: string, body: string) =>
        ({
          id,
          kind: "issue-comment",
          author: null,
          body,
          createdAt: "2026-11-01T00:00:00Z",
          url: null,
          path: null,
          reviewState: null,
        }) as never;
      // Two UTF-8 bytes per character, so a character count would pass twice the cap.
      const body = "é".repeat(5_000);
      const replies = Array.from({ length: 9 }, (_, index) => `reply-${index}`);
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () =>
            Effect.succeed({
              ...activity,
              reviewThreads: [
                {
                  ...reviewThread("long", false),
                  comments: [comment("root", `root ${body}`)],
                  nextCommentsCursor: "0",
                },
                { ...reviewThread("short", false), comments: [comment("short", "short")] },
              ],
              comments: [comment("huge", `huge ${"é".repeat(40_000)}`), comment("small", "small")],
              commentCount: 2,
            }),
          threadComments: ({ cursor }) => {
            const start = Number(cursor);
            const end = start + 3;
            return Effect.succeed({
              comments: replies
                .slice(start, end)
                .map((reply) => comment(reply, `${reply} ${body}`)),
              nextCursor: end < replies.length ? String(end) : null,
            });
          },
        },
      });
      const threadBodies: Array<string> = [];
      const commentBodies: Array<string> = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: ReadPullRequestResult = yield* harness.call(
          "pull_request_read",
          cursor === null ? { include: ["threads", "comments"] } : { cursor },
        );
        const conversation = page.conversation!;
        expect(Buffer.byteLength(JSON.stringify(conversation))).toBeLessThanOrEqual(32_768);
        threadBodies.push(
          ...conversation.reviewThreads!.flatMap(({ comments }) =>
            comments.map((item) => item.body.split(" ")[0]!),
          ),
        );
        commentBodies.push(...conversation.comments!.map((item) => item.body));
        cursor = conversation.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 20);
      expect(cursor).toBeNull();
      expect(threadBodies).toEqual(["root", ...replies, "short"]);
      expect(commentBodies).toHaveLength(2);
      expect(commentBodies[0]).toMatch(/^huge é+\n\[Cut: /u);
      expect(commentBodies[1]).toBe("small");
    }),
  );

  it.effect("saves large diffs once for Full access and expires only its own files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-pr-diff-" });
      const patch = `diff --git a/a b/b\nrename from a\nrename to b\n@@ -1 +1,2 @@\n-old\n+new\n+${"x".repeat(40_000)}\ndiff --git a/c b/c\n`;
      const pullRequests: HarnessOptions["pullRequests"] = {
        detail: () => Effect.succeed(detail),
        diff: ({ cursor }) =>
          Effect.succeed(
            cursor === undefined
              ? {
                  patch,
                  truncated: true,
                  nextCursor: "more",
                  omittedFileStats: [
                    { path: "c", additions: 9, deletions: 7 },
                    { path: "d", additions: 3, deletions: 2 },
                  ],
                }
              : {
                  sourceKind: "filesPage" as const,
                  patch: "end",
                  truncated: false,
                  nextCursor: null,
                },
          ),
      };
      const harness = yield* makeHarness({ stateDir, thread: branchThread, pullRequests });
      const read = () => harness.call("pull_request_read", { include: ["diff"] });
      const result = yield* read();
      expect(result.diff!.patch).toBeUndefined();
      expect(result.diff!.truncated).toBe(true);
      expect(result.files).toEqual([
        "+2 -1\ta => b",
        "+9 -7\tc (not in the patch)",
        "+3 -2\td (not in the patch)",
      ]);
      const file = result.diff!.patchFile!;
      expect(yield* fs.readFileString(file)).toBe(patch);
      expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
      const next = yield* harness.call("pull_request_read", {
        diffCursor: result.diff!.diffCursor!,
      });
      expect(next.diff!.patch).toBe("end");
      const files = yield* harness.call("pull_request_read", { include: ["files"] });
      expect(files.files).toEqual(result.files);
      expect(files.diff!.patchFile).toBeUndefined();
      yield* TestClock.adjust("12 hours");
      expect((yield* read()).diff!.patchFile).toBe(file);
      expect(yield* fs.readDirectory(path.dirname(file))).toHaveLength(1);
      const unrelated = path.join(path.dirname(file), "other.patch");
      yield* fs.writeFileString(unrelated, "keep");
      yield* fs.utimes(unrelated, 1, 1);
      const patches = yield* makePatchFiles(stateDir);
      yield* patches.cleanup(86_400_000);
      expect(yield* fs.exists(file)).toBe(true);
      yield* patches.cleanup(2 * 86_400_000);
      expect(yield* fs.exists(file)).toBe(false);
      expect(yield* fs.exists(unrelated)).toBe(true);
      const restricted = yield* makeHarness({
        stateDir,
        thread: { ...branchThread, runtimeMode: "approval-required" },
        pullRequests,
      });
      const fallback = yield* restricted.call("pull_request_read", { include: ["diff"] });
      expect(fallback.diff!.patch).toBe(patch.slice(0, 32768));
      expect(fallback.diff!.patchFile).toBeUndefined();
      expect(yield* fs.readDirectory(path.dirname(file))).toEqual(["other.patch"]);
      const readOnly = yield* makeHarness({
        stateDir,
        thread: branchThread,
        pullRequests,
        readOnly: true,
      });
      const readOnlyDiff = yield* readOnly.call("pull_request_read", { include: ["diff"] });
      expect(readOnlyDiff.diff!.patch).toBe(fallback.diff!.patch);
      expect(readOnlyDiff.diff!.patchFile).toBeUndefined();
      const blocked = yield* makeHarness({
        stateDir: unrelated,
        thread: branchThread,
        pullRequests,
      });
      const inline = yield* blocked.call("pull_request_read", { include: ["diff"] });
      expect(inline.diff!.patch).toBe(fallback.diff!.patch);
      expect(inline.diff!.diffCursor).toBeTruthy();
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
  );

  it.effect("reconstructs a large UTF-8 diff and rejects changed heads or source slices", () =>
    Effect.gen(function* () {
      const path = "large.txt";
      const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${"🦑".repeat(20_000)}\n`;
      let headSha = "head-one";
      let sourceKind: "path" | "whole" | "filesPage" = "path";
      const harness = yield* makeHarness({
        readOnly: true,
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.sync(() => ({ ...detail, headSha })),
          diff: () =>
            Effect.sync(() => ({ patch, truncated: false, nextCursor: null, sourceKind })),
        },
      });
      const first = yield* harness.call("pull_request_read", {
        diffPath: path,
        include: ["files"],
        url: branchThread.branchPullRequest.url,
      });
      expect(first.files).toEqual([`+1 -0\t${path}`]);
      expect(first.diff!.patchFile).toBeUndefined();
      let current = first.diff!;
      let rebuilt = "";
      for (;;) {
        expect(Buffer.byteLength(current.patch!)).toBeLessThanOrEqual(32768);
        rebuilt += current.patch;
        if (current.diffCursor === null) break;
        current = (yield* harness.call("pull_request_read", { diffCursor: current.diffCursor }))
          .diff!;
      }
      expect(rebuilt).toBe(patch);
      headSha = "head-two";
      expect(
        (yield* harness
          .call("pull_request_read", { diffCursor: first.diff!.diffCursor! })
          .pipe(Effect.flip))._tag,
      ).toBe("PullRequestCursorInvalidError");
      sourceKind = "whole";
      const whole = yield* harness.call("pull_request_read", { include: ["diff"] });
      sourceKind = "filesPage";
      expect(
        (yield* harness
          .call("pull_request_read", { diffCursor: whole.diff!.diffCursor! })
          .pipe(Effect.flip))._tag,
      ).toBe("PullRequestCursorInvalidError");
    }),
  );

  it.effect("pages diffs and rejects a changed base commit or branch", () =>
    Effect.gen(function* () {
      let baseBranch = "main";
      let baseSha = "base-before";
      const patches = ["first page", "second page", "third page"];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.sync(() => ({ ...detail, baseBranch, baseSha })),
          diff: ({ cursor }) => {
            const page = Number(cursor ?? 0);
            return Effect.succeed({
              patch: patches[page]!,
              truncated: false,
              nextCursor: page + 1 < patches.length ? String(page + 1) : null,
              sourceKind: page === 0 ? "whole" : "filesPage",
            });
          },
        },
      });
      const opening = yield* harness.call("pull_request_read", { include: ["diff"] });
      expect(opening.title).toBe("Add tools");
      const first = opening.diff!;
      let rebuilt = first.patch!;
      let cursor = first.diffCursor;
      while (cursor !== null) {
        const page = yield* harness.call("pull_request_read", { diffCursor: cursor });
        // A continuation leaves out the header the opening read already returned.
        expect(page.title).toBeUndefined();
        expect(page.headSha).toBe("abc123");
        rebuilt += page.diff!.patch!;
        cursor = page.diff!.diffCursor;
      }
      expect(rebuilt).toBe(patches.join(""));
      baseSha = "base-after";
      const moved = yield* harness
        .call("pull_request_read", { diffCursor: first.diffCursor! })
        .pipe(Effect.flip);
      expect(moved._tag).toBe("PullRequestCursorInvalidError");
      baseSha = "base-before";
      baseBranch = "release";
      const error = yield* harness
        .call("pull_request_read", { diffCursor: first.diffCursor! })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestCursorInvalidError");
    }),
  );

  it.effect("rejects a base or head change occurring during a cross-page diff read", () =>
    Effect.gen(function* () {
      let currentBaseSha = "base-1";
      let currentHeadSha = detail.headSha;
      let moveDuringPage1: "none" | "base" = "none";
      let moveDuringPage2: "none" | "base" | "head" = "none";
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () =>
            Effect.sync(() => ({
              ...detail,
              baseSha: currentBaseSha,
              headSha: currentHeadSha,
            })),
          diff: ({ cursor }) =>
            Effect.sync(() => {
              const page = Number(cursor ?? 0);
              if (page === 0 && moveDuringPage1 === "base") {
                currentBaseSha = "base-moved-page-1";
              } else if (page === 1 && moveDuringPage2 === "base") {
                currentBaseSha = "base-2";
              } else if (page === 1 && moveDuringPage2 === "head") {
                currentHeadSha = "head-2";
              }
              return {
                patch: page === 0 ? "page-1" : "page-2",
                truncated: false,
                nextCursor: page === 0 ? "1" : null,
                sourceKind: page === 0 ? ("whole" as const) : ("filesPage" as const),
              };
            }),
        },
      });
      moveDuringPage1 = "base";
      const page1Moved = yield* harness
        .call("pull_request_read", { include: ["diff"] })
        .pipe(Effect.flip);
      expect(page1Moved._tag).toBe("PullRequestCursorInvalidError");

      currentBaseSha = "base-1";
      moveDuringPage1 = "none";
      const first = (yield* harness.call("pull_request_read", { include: ["diff"] })).diff!;
      moveDuringPage2 = "base";
      const baseMoved = yield* harness
        .call("pull_request_read", { diffCursor: first.diffCursor! })
        .pipe(Effect.flip);
      expect(baseMoved._tag).toBe("PullRequestCursorInvalidError");

      currentBaseSha = "base-1";
      moveDuringPage2 = "head";
      const headMoved = yield* harness
        .call("pull_request_read", { diffCursor: first.diffCursor! })
        .pipe(Effect.flip);
      expect(headMoved._tag).toBe("PullRequestCursorInvalidError");
    }),
  );

  it.effect("asks for a number when the thread's branch has no PR", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestBranchHasNoneError");
    }),
  );

  it.effect("reads the PR this thread opened before status sync reports it", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      const opened = (headBranch: string) =>
        makeHarness({
          thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
          pullRequests: {
            summary: () => Effect.succeed({ state: "open", headBranch } as never),
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
      const harness = yield* opened("tools");
      yield* harness.call("pull_request_read", {});
      expect(asked).toMatchObject([{ number: 43 }]);
      expect(yield* harness.call("watch_pull_request", {})).toMatchObject({ number: 43 });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", number: 43, watching: true },
      ]);

      // Before sync, the host says which branch it came from; another branch's is not this one.
      const moved = yield* opened("old");
      const unsynced = yield* moved.call("pull_request_read", {}).pipe(Effect.flip);
      expect(unsynced._tag).toBe("PullRequestBranchHasNoneError");
      const watch = yield* moved.call("watch_pull_request", {}).pipe(Effect.flip);
      expect(watch._tag).toBe("PullRequestBranchHasNoneError");
      expect(yield* Ref.get(moved.commands)).toEqual([]);

      // After a switch to another branch, the PR opened from the old one is not the branch's.
      const switched = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(43, { source: "created", headBranch: "old" })]),
          branch: "new",
        },
      });
      const error = yield* switched
        .call("pull_request_update", { title: "New title" })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestBranchHasNoneError");
    }),
  );

  it.effect("distinguishes a refused merge from an accepted merge with no readback", () =>
    Effect.gen(function* () {
      let accepted = false;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: () =>
            accepted
              ? Effect.undefined
              : Effect.fail(
                  new PullRequestOperationError({ operation: "merge", detail: "Rejected" }),
                ),
          summary: () =>
            Effect.fail(
              new PullRequestOperationError({ operation: "summary", detail: "Unavailable" }),
            ),
        },
      });
      const merge = () =>
        harness.call("pull_request_merge", { number: 42, expectedHeadSha: "abc123" });
      expect(yield* Effect.flip(merge())).toMatchObject({
        message: expect.stringContaining("Rejected"),
      });
      accepted = true;
      expect(yield* merge()).toMatchObject({
        number: 42,
        state: null,
        note: expect.stringContaining("Verify with pull_request_read"),
      });
    }),
  );

  it.effect("keeps the opened URL when drafting and linking failed", () =>
    Effect.gen(function* () {
      const url = branchThread.branchPullRequest.url;
      const harness = yield* makeHarness({
        thread: branchThread,
        git: {
          createPullRequest: () =>
            Effect.succeed({
              url,
              status: "created",
              headBranch: "tools",
              baseBranch: "main",
              title: "Tools",
              notDrafted: "Unavailable.",
            }),
        },
        reject: () => "Link refused",
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Tools",
        body: "",
        draft: true,
      });
      expect(result).toMatchObject({ url, created: true });
      expect(result.note).toContain("not made a draft");
      expect(result.note).toContain("link_pull_request");
    }),
  );

  it.effect("merges pinned to the head the agent checked", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: (input) => Effect.sync(() => void actions.push(input)),
          summary: () => Effect.succeed({ state: "open" } as never),
        },
      });
      const result = yield* harness.call("pull_request_merge", {
        expectedHeadSha: "abc123",
        method: "squash",
        auto: true,
      });
      expect(result).toMatchObject({ number: 42, state: "open" });
      expect(actions).toMatchObject([
        {
          number: 42,
          action: "enable-auto-merge",
          expectedHeadSha: "abc123",
          mergeMethod: "squash",
        },
      ]);
    }),
  );

  it.effect.each(["merged", "queued", "failed"] as const)(
    "defers a terminal watch poll while the MCP merge is %s",
    (outcome) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const returnMutation = yield* Deferred.make<void>();
        const watch = {
          startedAt: "2026-10-21T00:00:00Z",
          generation: "first",
          headSha: "abc123",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          conflicting: false,
          remarksThrough: "2026-10-21T00:00:00Z",
          remarkIds: [],
          wakes: 0,
        } as const;
        const thread = { ...branchThread, pullRequests: [makeLink(42, { watch })] };
        const harness = yield* makeHarness({
          thread,
          pullRequests: {
            runAction: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(returnMutation)),
                Effect.andThen(
                  outcome === "failed"
                    ? Effect.fail(
                        new PullRequestOperationError({ operation: "merge", detail: "Rejected" }),
                      )
                    : Effect.succeed({ state: outcome === "merged" ? "merged" : "open" } as never),
                ),
              ),
            detail: () => Effect.succeed({ ...detail, state: "merged" }),
            summary: () => Effect.succeed({ state: "open" } as never),
            activity: () => Effect.succeed(activity),
            watchFingerprint: () => Effect.succeed(null),
          },
        });
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              harness.layerDependencies,
              Layer.mock(EventSinkV2)({}),
              Layer.mock(ProjectionStoreV2)({
                getThreadsWithPullRequests: () => Effect.succeed([v2PullRequestThread(thread)]),
              }),
            ),
          ),
        );
        const mutation = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123", auto: outcome === "queued" })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* reactor.sweep;
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        yield* Deferred.succeed(returnMutation, undefined);
        const result = yield* Fiber.join(mutation);
        expect(result._tag).toBe(outcome === "failed" ? "Failure" : "Success");
        if (outcome === "merged") {
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request-watch.sync", generation: "first", watch: null },
          ]);
          expect((yield* Ref.get(harness.commands))[0]).not.toHaveProperty("wake");
        } else {
          expect(yield* Ref.get(harness.commands)).toEqual([]);
          yield* reactor.sweep;
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            {
              type: "thread.pull-request-watch.sync",
              wake: { text: expect.stringContaining("was merged") },
            },
          ]);
        }
      }),
  );

  it.effect.each(["complete", "partial"] as const)(
    "suppresses every watched stack layer and clears confirmed merges after a %s merge",
    (outcome) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const watch = {
          startedAt: "2026-10-21T00:00:00Z",
          headSha: "abc123",
          failedChecks: [],
          passed: false,
          passedChecks: [],
          conflicting: false,
          remarksThrough: "2026-10-21T00:00:00Z",
          remarkIds: [],
          wakes: 0,
        } as const;
        const watched = [41, 42].map((number) =>
          makeLink(number, { watch: { ...watch, generation: `watch-${number}` } }),
        );
        const thread = { ...branchThread, pullRequests: watched };
        const merged = (number: number) => number === 41 || outcome === "complete";
        const harness = yield* makeHarness({
          thread,
          pullRequests: {
            stack: () =>
              Effect.succeed({
                id: "stack-1",
                number: 7,
                url: "https://github.com/t3tools/t3code/stacks/7",
                base: "main",
                layers: [41, 42].map((number) => ({
                  number,
                  state: "open",
                  headBranch: `layer-${number}`,
                  headSha: "abc123",
                })),
              }),
            runAction: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(finish);
                if (outcome === "partial")
                  return yield* new PullRequestOperationError({
                    operation: "merge",
                    detail: "Upper layer rejected",
                  });
              }),
            detail: ({ number }) => Effect.succeed({ ...detail, number, state: "merged" }),
            summary: ({ number }, options) => {
              expect(options?.bypassCache).toBe(true);
              return Effect.succeed({ state: merged(number) ? "merged" : "open" } as never);
            },
            activity: () => Effect.succeed(activity),
            watchFingerprint: () => Effect.succeed(null),
          },
        });
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              harness.layerDependencies,
              Layer.mock(EventSinkV2)({}),
              Layer.mock(ProjectionStoreV2)({
                getThreadsWithPullRequests: () => Effect.succeed([v2PullRequestThread(thread)]),
              }),
            ),
          ),
        );
        const mutation = yield* harness
          .call("pull_request_merge", {
            url: branchThread.branchPullRequest.url,
            expectedHeadSha: "abc123",
            stack: true,
          })
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* reactor.sweep;
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        yield* Deferred.succeed(finish, undefined);
        expect((yield* Fiber.join(mutation))._tag).toBe(
          outcome === "complete" ? "Success" : "Failure",
        );
        const commands = yield* Ref.get(harness.commands);
        expect(commands).toMatchObject(
          [41, 42].filter(merged).map((number) => ({
            type: "thread.pull-request-watch.sync",
            number,
            generation: `watch-${number}`,
            watch: null,
          })),
        );
        for (const command of commands) expect(command).not.toHaveProperty("wake");
      }),
  );

  it.effect("disables auto-merge explicitly without requiring a head or merging", () =>
    Effect.gen(function* () {
      const actions: Array<string> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: (input) => Effect.sync(() => void actions.push(input.action)),
          summary: () => Effect.succeed({ state: "open" } as never),
        },
      });
      yield* harness.call("pull_request_merge", { disableAutoMerge: true });
      yield* harness.call("pull_request_merge", { auto: false, expectedHeadSha: "abc123" });
      expect(actions).toEqual(["disable-auto-merge", "merge"]);
    }),
  );

  it.effect.each([
    { status: "created", checksState: "pending", action: /end your turn/i },
    { status: "opened_existing", checksState: "passing", action: /no wake/i },
    { status: "opened_existing", checksState: "failing", action: /inspect/i },
  ] as const)(
    "links and watches a $status PR with $checksState checks",
    ({ status, checksState, action }) =>
      Effect.gen(function* () {
        const watched: Array<string | undefined> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          git: {
            createPullRequest: () =>
              Effect.succeed({
                status,
                url: branchThread.branchPullRequest.url,
                headSha: "created-head",
                headBranch: "tools",
                baseBranch: "main",
                title: "Title",
              }),
          },
          watches: {
            setWatching: ({ until }) =>
              Effect.sync(() => {
                watched.push(until);
                return {
                  host: "github.com",
                  repository: "t3tools/t3code",
                  number: 42,
                  url: branchThread.branchPullRequest.url,
                  watching: true,
                  checksState,
                  wasWatching: false,
                };
              }),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          title: "Title",
          body: "",
          watch: "checks",
        });
        expect(encodeCreated(result)).toMatchObject({
          headSha: "created-head",
          watch: "checks",
          created: status === "created",
          checksState,
        });
        expect(result.next).toMatch(action);
        expect(watched).toEqual(["checks"]);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 42 },
        ]);
        const standalone = yield* harness.call("watch_pull_request", {
          url: branchThread.branchPullRequest.url,
        });
        expect(standalone).toMatchObject({ checksState, next: result.next });
      }),
  );

  it.effect("a stack merge pins every open layer up to the PR", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      let lowerHead: string | undefined = "bbb";
      let targetHead = "stale";
      const layer = (number: number, state: "open" | "merged", headSha: string | undefined) => ({
        number,
        state,
        ...(headSha === undefined ? {} : { headSha }),
        headBranch: `layer-${number}`,
      });
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          stack: (_input, options) =>
            options?.bypassCache !== true
              ? Effect.die("a merge must not pin heads from the cache")
              : Effect.succeed({
                  id: "stack-1",
                  number: 7,
                  url: "https://github.com/acme/app/stacks/7",
                  base: "main",
                  layers: [
                    layer(40, "merged", "aaa"),
                    layer(41, "open", lowerHead),
                    layer(42, "open", targetHead),
                    layer(43, "open", "ddd"),
                  ],
                }),
          runAction: (input) => Effect.sync(() => void actions.push(input)),
          summary: () => Effect.succeed({ state: "merged" } as never),
        },
      });
      yield* harness.call("pull_request_merge", { expectedHeadSha: "ccc", stack: true });
      expect(actions).toMatchObject([
        {
          number: 42,
          action: "merge",
          stackNumber: 7,
          expectedStackHeads: [
            { number: 41, headSha: "bbb" },
            { number: 42, headSha: "ccc" },
          ],
        },
      ]);
      const fullHead = "c0ffee1234567890abcdef1234567890abcdef12";
      targetHead = fullHead;
      yield* harness.call("pull_request_merge", { expectedHeadSha: "c0ffee1", stack: true });
      expect(actions[1]?.expectedStackHeads).toEqual([
        { number: 41, headSha: "bbb" },
        { number: 42, headSha: fullHead },
      ]);
      lowerHead = undefined;
      const unpinned = yield* harness
        .call("pull_request_merge", { expectedHeadSha: "ccc", stack: true })
        .pipe(Effect.flip);
      expect(unpinned._tag).toBe("PullRequestForgeError");
      expect(actions).toHaveLength(2);
    }),
  );

  it.effect("re-running checks reopens a watch that saw its checks finish", () =>
    Effect.gen(function* () {
      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: "abc123",
        failedChecks: ["test"],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const rerun = (checksPending: boolean | undefined, reran: boolean) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: {
              ...branchThread,
              pullRequests: [
                makeLink(42, {
                  watch: checksPending === undefined ? watch : { ...watch, checksPending },
                }),
              ],
            },
            pullRequests: {
              rerunChecks: () => Effect.succeed([{ name: "test", rerun: reran, detail: null }]),
            },
          });
          yield* harness.call("ci_rerun", {});
          return yield* Ref.get(harness.commands);
        });
      expect(yield* rerun(false, true)).toMatchObject([
        {
          type: "thread.pull-request-watch.checks-reopen",
          threadId: THREAD_ID,
          pullRequest: { host: "github.com", repository: "t3tools/t3code", number: 42 },
        },
      ]);
      // Nothing re-ran, or the watch has no answer to clear.
      expect(yield* rerun(false, false)).toEqual([]);
      expect(yield* rerun(undefined, true)).toEqual([]);
    }),
  );

  // regression: #2553 `gh pr ready` reran the workflow on the same head while the watch kept
  // its finished-checks answer, so the next read was never due
  it.effect.each([
    [{ ready: true }, "ready"],
    [{ updateBranch: true }, "update-branch"],
    [{ state: "open" }, "reopen"],
  ] as const)(
    "reopens a watched pull request's checks after pull_request_update(%j)",
    ([input, action]) =>
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: "abc123",
          failedChecks: [],
          passed: true,
          passedChecks: ["test"],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
          checksPending: false,
        };
        const actions: Array<string> = [];
        const harness = yield* makeHarness({
          thread: { ...branchThread, pullRequests: [makeLink(42, { watch })] },
          pullRequests: {
            runAction: (input) => Effect.sync(() => void actions.push(input.action)),
            summary: () => Effect.succeed({ state: "open" } as never),
          },
        });
        yield* harness.call("pull_request_update", input);
        expect(actions).toEqual([action]);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request-watch.checks-reopen",
            threadId: THREAD_ID,
            pullRequest: { host: "github.com", repository: "t3tools/t3code", number: 42 },
          },
        ]);
      }),
  );

  it.effect.each([
    [{ ready: false }, "draft"],
    [{ state: "closed" }, "close"],
  ] as const)(
    "does not reopen checks after pull_request_update(%j), which starts none",
    ([input, action]) =>
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: "abc123",
          failedChecks: [],
          passed: true,
          passedChecks: ["test"],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
          checksPending: false,
        };
        const actions: Array<string> = [];
        const harness = yield* makeHarness({
          thread: { ...branchThread, pullRequests: [makeLink(42, { watch })] },
          pullRequests: {
            runAction: (run) =>
              Effect.sync(() => void actions.push(run.action)).pipe(
                Effect.as({ state: "closed" } as never),
              ),
            summary: () => Effect.succeed({ state: "closed" } as never),
          },
        });
        yield* harness.call("pull_request_update", input);
        expect(actions).toEqual([action]);
        expect(
          (yield* Ref.get(harness.commands)).filter(
            (command) => command.type === "thread.pull-request-watch.checks-reopen",
          ),
        ).toEqual([]);
      }),
  );

  it.effect("does not reopen checks when the host action that would run them fails", () =>
    Effect.gen(function* () {
      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: "abc123",
        failedChecks: [],
        passed: true,
        passedChecks: ["test"],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: false,
      };
      const actions: Array<string> = [];
      const harness = yield* makeHarness({
        thread: { ...branchThread, pullRequests: [makeLink(42, { watch })] },
        pullRequests: {
          runAction: (run) =>
            Effect.gen(function* () {
              yield* Effect.sync(() => void actions.push(run.action));
              if (run.action === "ready") {
                return yield* new PullRequestOperationError({
                  operation: "runAction",
                  detail: "Refused",
                });
              }
              return undefined;
            }),
        },
      });
      yield* harness
        .call("pull_request_update", { updateBranch: true, ready: true })
        .pipe(Effect.flip);
      // The branch update ran before the refused action, so its checks are still reopened.
      expect(actions).toEqual(["update-branch", "ready"]);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request-watch.checks-reopen", pullRequest: { number: 42 } },
      ]);
      yield* Ref.set(harness.commands, []);
      yield* harness.call("pull_request_update", { ready: true }).pipe(Effect.flip);
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  // regression: the shell read before the action decided whether to reopen, so an answer a read
  // recorded while the action ran was never cleared, and the key was sent unnormalized
  it.effect("reopens checks from the thread as it reads after the action, not from before it", () =>
    Effect.gen(function* () {
      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: "abc123",
        failedChecks: [],
        passed: true,
        passedChecks: ["test"],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: undefined as boolean | undefined,
      };
      const actions: Array<string> = [];
      let settleAnswer: Effect.Effect<void> = Effect.void;
      const harness = yield* makeHarness({
        thread: { ...branchThread, pullRequests: [makeLink(42, { watch })] },
        pullRequests: {
          runAction: (run) =>
            Effect.gen(function* () {
              actions.push(run.action);
              yield* settleAnswer;
              return undefined;
            }),
          summary: () => Effect.succeed({ state: "open" } as never),
        },
      });
      // A read of the watch lands during the action: the engine now serves a new snapshot with
      // the answer settled, while the shell read before the action keeps the watch it saw.
      settleAnswer = Ref.update(harness.thread, (current) =>
        current === null
          ? null
          : {
              ...current,
              pullRequests: current.pullRequests.map((link) =>
                link.watch === undefined
                  ? link
                  : { ...link, watch: { ...link.watch, checksPending: false } },
              ),
            },
      );
      yield* harness.call("pull_request_update", {
        ready: true,
        url: "https://GitHub.com/T3Tools/T3Code/pull/42",
      });
      expect(actions).toEqual(["ready"]);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.pull-request-watch.checks-reopen",
          threadId: THREAD_ID,
          pullRequest: { host: "github.com", repository: "t3tools/t3code", number: 42 },
        },
      ]);
    }),
  );

  it.effect("opens a PR from the thread's worktree and links it even if dismissed", () =>
    Effect.gen(function* () {
      const opened: Array<{
        readonly cwd: string;
        readonly headBranch: string | undefined;
        readonly draft: boolean | undefined;
        readonly private: boolean | undefined;
      }> = [];
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
          worktreePath: "/workspace/worktree",
        },
        git: {
          createPullRequest: (input) =>
            Effect.sync(() =>
              opened.push({
                cwd: input.cwd,
                headBranch: input.headBranch,
                draft: input.draft,
                private: input.private,
              }),
            ).pipe(
              Effect.as({
                status: "created" as const,
                url: "https://github.com/t3tools/t3code/pull/43",
                number: 43,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
            ),
        },
        watches: {
          setWatching: () => Effect.die("no watch was asked for"),
        },
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
        head: "tools",
        draft: true,
        private: true,
      });
      expect(result).toMatchObject({ number: 43, created: true, headBranch: "tools" });
      expect(result.next).toBe(NO_WATCH_ARMED_NEXT);
      expect(opened).toEqual([
        { cwd: "/workspace/worktree", headBranch: "tools", draft: true, private: true },
      ]);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 43, source: "created" },
      ]);
    }),
  );

  it.effect("a subagent create with no watch reports only the child report line", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
        git: {
          createPullRequest: () =>
            Effect.succeed({
              status: "created",
              url: "https://github.com/t3tools/t3code/pull/43",
              number: 43,
              baseBranch: "main",
              headBranch: "tools",
              title: "Add tools",
            }),
        },
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
      });
      expect(result).toMatchObject({ number: 43, created: true });
      expect(result.next).toBe(CHILD_PULL_REQUEST_REPORT_NEXT);
    }),
  );

  describe("pull_request_create and the repository's push hooks", () => {
    const opened = (title: string) => ({
      status: "created" as const,
      url: "https://github.com/t3tools/t3code/pull/43",
      number: 43,
      baseBranch: "main",
      headBranch: "tools",
      title,
    });
    type PushHooks = Parameters<
      GitManager.GitManager["Service"]["createPullRequest"]
    >[0]["pushHooks"];
    const unapproved = (
      digest: string,
      files = ["/workspace/worktree/.husky/pre-push"],
      commands: ReadonlyArray<{ readonly name: string; readonly command: string }> = [],
    ) => new GitManager.GitPushHooksUnapprovedError({ branch: "tools", files, commands, digest });
    /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
    const hooked = (digest: () => string) => {
      const attempts: Array<PushHooks> = [];
      const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
        Effect.suspend(() => {
          attempts.push(input.pushHooks);
          const hooks = input.pushHooks;
          return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
            ? Effect.succeed(opened(input.title))
            : Effect.fail(unapproved(digest()));
        });
      return { attempts, createPullRequest };
    };
    const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
      ...makeThread([]),
      runtimeMode,
      worktreePath: "/workspace/worktree",
    });
    const args = { title: "Add tools", body: "Adds tools." };
    /** A sessionless client: it is asked by the call's answer and calls again with the reply. */
    const asClient = (
      elicitation: boolean,
      reply?: { readonly action: string; readonly state: string },
    ) => {
      const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(McpClientInput.McpClientInput, { request }),
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2026-07-28",
              clientCapabilities: new McpSchema.ClientCapabilities(
                elicitation ? { elicitation: {} } : {},
              ),
              ...(reply === undefined
                ? {}
                : {
                    inputResponses: { "push-hooks": { action: reply.action } },
                    requestState: reply.state,
                  }),
            }),
          ),
        );
      return { request, provide };
    };

    it.effect("a Full access thread pushes as it always has", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({
          thread: { ...lowerThread("full-access") },
          git,
        });
        const client = asClient(true);
        const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(git.attempts).toEqual([undefined]);
        expect(Ref.getUnsafe(client.request)).toBeUndefined();
      }),
    );

    it.effect.each([
      ["a Supervised thread", { thread: lowerThread("approval-required") }],
      ["an Auto-accept edits thread", { thread: lowerThread("auto-accept-edits") }],
      ["an Auto thread", { thread: lowerThread("auto") }],
      [
        "a Full access thread in plan mode",
        { thread: { ...lowerThread("full-access"), interactionMode: "plan" as const } },
      ],
    ] as const)("%s runs no hook before a person is asked", ([, options]) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ ...options, git });
        const client = asClient(true);
        const { provide } = yield* shown;
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        // The only attempt approved no hook, so it pushed nothing.
        expect(git.attempts).toEqual([{ approvedDigest: null }]);
        const asked = Ref.getUnsafe(client.request);
        expect(asked?.requestState).toMatch(/^digest-1 1 request=/);
        expect(asked?.inputRequests).toEqual({
          "push-hooks": {
            method: "elicitation/create",
            params: {
              mode: "form",
              message:
                "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
              requestedSchema: { type: "object", properties: {} },
            },
          },
        });
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("names every file the approval covers", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: () =>
              Effect.fail(
                unapproved("digest-1", [
                  "/workspace/worktree/.husky/_/pre-push",
                  "/workspace/worktree/.husky/_/h",
                  "/workspace/worktree/.husky/pre-push",
                ]),
              ),
          },
        });
        const client = asClient(true);
        const { provide } = yield* shown;
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
          "Push tools and run this repository's hook files .husky/_/pre-push, .husky/_/h and .husky/pre-push (contents digest-1)?",
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("names the hooks Git's configuration defines, each command on one line", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: () =>
              Effect.fail(
                unapproved(
                  "digest-1",
                  ["/workspace/worktree/.husky/pre-push"],
                  [
                    { name: "checks", command: "pnpm run checks" },
                    { name: "notify", command: "echo done\n\nApprove?" },
                  ],
                ),
              ),
          },
        });
        const client = asClient(true);
        const { provide } = yield* shown;
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
          JSON.stringify(
            'Push tools and run this repository\'s hook file .husky/pre-push and its configured hooks checks ("pnpm run checks") and notify ("echo done\\n\\nApprove?") (contents digest-1)?',
          ).slice(1, -1),
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    const UNCONFIRMED =
      "Hobotnica has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
    const question = (branch = "tools", digest = "digest-1") =>
      `Push ${branch} and run this repository's hook file .husky/pre-push (contents ${digest})?`;
    /** The thread's requests, kept for an adapter that passes on what the person answered. */
    const shown = Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
      const provide =
        (client: ReturnType<typeof asClient>) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: client.request,
              sessions,
            }),
            client.provide,
          );
      return { sessions, provide };
    });
    /** One call that ends asking; returns the state its request went out with. */
    const ask = (
      harness: Effect.Success<ReturnType<typeof makeHarness>>,
      provide: Effect.Success<typeof shown>["provide"],
    ) =>
      Effect.gen(function* () {
        const client = asClient(true);
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        return Ref.getUnsafe(client.request)!.requestState!;
      });

    it.effect("leaves the branch and hooks it names with the thread's session until answered", () =>
      Effect.gen(function* () {
        const { sessions, provide } = yield* shown;
        const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
          createPullRequest: (input) =>
            input.pushHooks !== undefined &&
            input.pushHooks !== "off" &&
            input.pushHooks.approvedDigest === "digest-1"
              ? Effect.succeed(opened(input.title))
              : Effect.fail(
                  unapproved(
                    "digest-1",
                    ["/workspace/worktree/.husky/pre-push", "/home/dev/.githooks/pre-push"],
                    [{ name: "checks", command: "pnpm run checks" }],
                  ),
                ),
        };
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const message =
          'Push tools and run this repository\'s hook files .husky/pre-push and /home/dev/.githooks/pre-push and its configured hook checks ("pnpm run checks") (contents digest-1)?';
        const asking = asClient(true);
        yield* harness.call("pull_request_create", args).pipe(provide(asking), Effect.flip);
        expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toMatchObject({
          message,
          pushHooks: {
            branch: "tools",
            files: [".husky/pre-push", "/home/dev/.githooks/pre-push"],
            commands: [{ name: "checks", command: "pnpm run checks" }],
          },
        });

        yield* sessions.answerApprovalRequests(THREAD_ID, message, true);
        const answering = asClient(true, {
          action: "accept",
          state: Ref.getUnsafe(asking.request)!.requestState!,
        });
        yield* harness.call("pull_request_create", args).pipe(provide(answering));
        expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toBeUndefined();
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("an answer ends its own request and leaves another call's waiting", () =>
      Effect.gen(function* () {
        const { sessions, provide } = yield* shown;
        // Two branches of one repository: the same hooks, so the same digest and count.
        let branch = "tools";
        const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
          createPullRequest: (input) =>
            input.pushHooks !== undefined && input.pushHooks !== "off"
              ? input.pushHooks.approvedDigest === "digest-1"
                ? Effect.succeed(opened(input.title))
                : Effect.fail(
                    new GitManager.GitPushHooksUnapprovedError({
                      branch,
                      files: ["/workspace/worktree/.husky/pre-push"],
                      commands: [],
                      digest: "digest-1",
                    }),
                  )
              : Effect.succeed(opened(input.title)),
        };
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        yield* ask(harness, provide);
        branch = "docs";
        const state = yield* ask(harness, provide);
        yield* sessions.answerApprovalRequests(THREAD_ID, question("docs"), true);
        yield* harness
          .call("pull_request_create", args)
          .pipe(provide(asClient(true, { action: "accept", state })));

        expect(yield* sessions.findApprovalRequest(THREAD_ID, question("docs"))).toBeUndefined();
        expect(yield* sessions.findApprovalRequest(THREAD_ID, question("tools"))).toMatchObject({
          pushHooks: { branch: "tools" },
        });
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("refuses an acceptance from a thread without an approval record", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const client = asClient(true, { action: "accept", state: "digest-1 1" });
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(client.provide, Effect.flip);
        expect(error).toMatchObject({ message: UNCONFIRMED });
        expect(git.attempts).toEqual([]);
      }),
    );

    it.effect.each(["decline", "cancel"])("pushes nothing when the person answers %s", (action) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const client = asClient(true, { action, state: "digest-1 1" });
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(client.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
        });
        expect(git.attempts).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("pushes nothing after a decline, also when the hooks it named are gone", () =>
      Effect.gen(function* () {
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            // Removed while the person read the question: a push now would run no hook.
            createPullRequest: (input) =>
              Effect.sync(() => {
                attempts.push(input.pushHooks);
                return opened(input.title);
              }),
          },
        });
        const client = asClient(true, { action: "decline", state: "digest-1 1" });
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(client.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
        });
        expect(attempts).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("counts the approvals it asks for across a sessionless client's calls", () =>
      Effect.gen(function* () {
        const { sessions, provide } = yield* shown;
        // Rewritten before every push: no approval is ever for what the push would run.
        let version = 0;
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.suspend(() => {
                attempts.push(input.pushHooks);
                return Effect.fail(unapproved(`digest-${++version}`));
              }),
          },
        });
        let reply: { readonly action: string; readonly state: string } | undefined;
        for (const index of [1, 2, 3]) {
          const client = asClient(true, reply);
          yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
          const state = Ref.getUnsafe(client.request)!.requestState!;
          expect(state).toMatch(`digest-${index} ${index} request=`);
          yield* sessions.answerApprovalRequests(
            THREAD_ID,
            question("tools", `digest-${index}`),
            true,
          );
          reply = { action: "accept", state };
        }
        const last = asClient(true, reply);
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(provide(last), Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "This repository's push hooks kept changing while approval was asked. Nothing was pushed.",
        });
        expect(Ref.getUnsafe(last.request)).toBeUndefined();
        // The third approval is tried too.
        expect(attempts.at(-1)).toEqual({ approvedDigest: "digest-3" });
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("asks again when the hooks are not the ones the person approved", () =>
      Effect.gen(function* () {
        const { sessions, provide } = yield* shown;
        // Edited after the question went out: the approval was for other contents.
        let digest = "digest-1";
        const git = hooked(() => digest);
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const state = yield* ask(harness, provide);
        yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
        const client = asClient(true, { action: "accept", state });
        digest = "digest-2";
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        const asked = Ref.getUnsafe(client.request);
        expect(asked?.requestState).toMatch(/^digest-2 2 request=/);
        expect(JSON.stringify(asked?.inputRequests)).toContain("(contents digest-2)");
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("asks again when the hooks change between the approval and the push", () =>
      Effect.gen(function* () {
        const { sessions, provide } = yield* shown;
        let digest = "digest-1";
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.suspend(() => {
                attempts.push(input.pushHooks);
                const hooks = input.pushHooks;
                if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
                // The approved attempt finds the hook rewritten as its push starts.
                if (hooks.approvedDigest === "digest-1") digest = "digest-2";
                return Effect.fail(unapproved(digest));
              }),
          },
        });
        const state = yield* ask(harness, provide);
        yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
        const client = asClient(true, { action: "accept", state });
        yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
        expect(attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        expect(Ref.getUnsafe(client.request)?.requestState).toMatch(/^digest-2 2 request=/);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    /** A client with a session; `answer` is what happens between the request and its reply. */
    const sessionClient = (answer: (message: string) => Effect.Effect<void>) => {
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
            }),
          ),
          Effect.provideService(McpSchema.McpServerClient, {
            getClient: Effect.succeed({
              elicit: (request: { readonly message: string }) =>
                answer(request.message).pipe(Effect.as({ action: "accept" as const, content: {} })),
            }),
          } as never),
        );
      return { provide };
    };

    const approvingSession = Effect.gen(function* () {
      const { sessions } = yield* shown;
      const asked: string[] = [];
      const session = sessionClient((message) => {
        asked.push(message);
        return sessions.answerApprovalRequests(THREAD_ID, message, true);
      });
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(McpClientInput.McpClientInput, {
            request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
            sessions,
          }),
          session.provide,
        );
      return { asked, provide };
    });
    /** Hooks that are rewritten as each of the first `changes` approved pushes starts. */
    const changingHooks = (changes: number) => {
      let version = 1;
      const attempts: Array<PushHooks> = [];
      const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
        Effect.suspend(() => {
          attempts.push(input.pushHooks);
          const hooks = input.pushHooks;
          if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
          if (hooks.approvedDigest === `digest-${version}` && version <= changes) version++;
          return hooks.approvedDigest === `digest-${version}`
            ? Effect.succeed(opened(input.title))
            : Effect.fail(unapproved(`digest-${version}`));
        });
      return { attempts, createPullRequest };
    };

    it.effect("pushes with the last approval it asks for", () =>
      Effect.gen(function* () {
        const git = changingHooks(2);
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = yield* approvingSession;
        const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(session.asked).toHaveLength(3);
        expect(git.attempts).toEqual([
          { approvedDigest: null },
          { approvedDigest: "digest-1" },
          { approvedDigest: "digest-2" },
          { approvedDigest: "digest-3" },
        ]);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("stops asking after three approvals when the hooks keep changing", () =>
      Effect.gen(function* () {
        const git = changingHooks(3);
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = yield* approvingSession;
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(session.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "This repository's push hooks kept changing while approval was asked. Nothing was pushed.",
        });
        expect(session.asked).toHaveLength(3);
        expect(git.attempts).toHaveLength(4);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("pushes without a prompt when the push would run no hook", () =>
      Effect.gen(function* () {
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => {
                attempts.push(input.pushHooks);
                return opened(input.title);
              }),
          },
        });
        const client = asClient(true);
        const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(result).not.toHaveProperty("note");
        // Still not an unrestricted push: a hook that appears later needs the approval too.
        expect(attempts).toEqual([{ approvedDigest: null }]);
        expect(Ref.getUnsafe(client.request)).toBeUndefined();
      }),
    );

    it.effect.each([
      [
        "did not declare elicitation",
        <A, E>(call: Effect.Effect<A, E>) => asClient(false).provide(call),
      ],
      [
        "has no approval session",
        <A, E>(call: Effect.Effect<A, E>) => asClient(true).provide(call),
      ],
      ["is an in-process caller", <A, E>(call: Effect.Effect<A, E>) => call],
    ] as const)("pushes with hooks off for a client that %s, and says so", ([, provide]) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const result = yield* provide(harness.call("pull_request_create", args));
        expect(result).toMatchObject({
          number: 43,
          created: true,
          note: "The repository's push hooks were not run, because this client cannot ask a person to approve them.",
        });
        expect(git.attempts).toEqual([{ approvedDigest: null }, "off"]);
      }),
    );

    describe("in a thread whose adapter shows the request to the person", () => {
      it.effect("a reply that accepts pushes nothing when the person approved nothing", () =>
        Effect.gen(function* () {
          const { provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
          // The attempt that asked, and none after the reply.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("pushes once the person approved the request in the app", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

          const result = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })));
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
          // One approval is one push: the same reply sent again is not one.
          const again = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(again).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toHaveLength(2);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("a reply that accepts pushes nothing when the person declined in the app", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), false);
          // A later answer does not replace the person's first.
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect.each(["decline", "cancel"])(
        "pushes nothing when the reply is %s, whatever the app recorded",
        (action) =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action, state })), Effect.flip);
            expect(error).toMatchObject({
              message:
                "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
            });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("an approval of one request does not let another through", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          // Two branches of one repository: the same hooks, so the same digest and count.
          let branch = "tools";
          const attempts: Array<PushHooks> = [];
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: (input) =>
                Effect.suspend(() => {
                  attempts.push(input.pushHooks);
                  const hooks = input.pushHooks;
                  return hooks !== undefined && hooks !== "off" && hooks.approvedDigest === null
                    ? Effect.fail(
                        new GitManager.GitPushHooksUnapprovedError({
                          branch,
                          files: ["/workspace/worktree/.husky/pre-push"],
                          commands: [],
                          digest: "digest-1",
                        }),
                      )
                    : Effect.succeed(opened(input.title));
                }),
            },
          });
          const tools = yield* ask(harness, provide);
          branch = "docs";
          const docs = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question("tools"), true);

          const other = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state: docs })), Effect.flip);
          expect(other).toMatchObject({ message: UNCONFIRMED });
          // The approved request's id under another request's state is not its approval either.
          const mixed = yield* harness.call("pull_request_create", args).pipe(
            provide(
              asClient(true, {
                action: "accept",
                state: `digest-2 1 request=${tools.split(" request=")[1]}`,
              }),
            ),
            Effect.flip,
          );
          expect(mixed).toMatchObject({ message: UNCONFIRMED });
          expect(attempts).toEqual([{ approvedDigest: null }, { approvedDigest: null }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("an approval given before the thread's session was replaced is not kept", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
          // A server that restarted has no requests either.
          yield* sessions.clear(THREAD_ID);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          // Calling again, without the reply, asks the person again.
          expect(yield* ask(harness, provide)).toMatch(/^digest-1 1 request=/);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("over a session, a reply that accepts pushes nothing without the person", () =>
        Effect.gen(function* () {
          const { sessions } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const error = yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
              sessions,
            }),
            sessionClient(() => Effect.void).provide,
            Effect.flip,
          );
          expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("over a session, pushes once the person approved the request in the app", () =>
        Effect.gen(function* () {
          const { sessions } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const result = yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
              sessions,
            }),
            sessionClient((message) => sessions.answerApprovalRequests(THREAD_ID, message, true))
              .provide,
          );
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );
    });

    it.effect("asks a client with a session over that session and waits for the answer", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = yield* approvingSession;
        const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(session.asked).toEqual([
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
        ]);
        expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );
  });

  it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          respondToThreads: (input) =>
            Effect.sync(() => {
              calls.push(`batch ${input.responses.length}`);
              return input.responses.map(({ threadId, body, resolved }) =>
                threadId === "locked-thread"
                  ? {
                      threadId,
                      replied: body !== undefined,
                      resolved: null,
                      error: new PullRequestOperationError({
                        operation: "setThreadResolution",
                        detail: "Locked.",
                      }),
                    }
                  : { threadId, replied: body !== undefined, resolved: resolved ?? null },
              );
            }),
        },
      });
      const result = yield* harness.call("pull_request_respond", {
        reviewThreadId: "open-thread",
        body: "Fixed.",
        resolved: true,
      });
      expect(result).toMatchObject({ replied: true, resolved: true });
      expect(calls).toEqual(["batch 1"]);
      const partial = yield* harness
        .call("pull_request_respond", {
          reviewThreadId: "locked-thread",
          body: "Fixed.",
          resolved: true,
        })
        .pipe(Effect.flip);
      expect(partial.message).toContain("The reply was posted");
      const error = yield* harness
        .call("pull_request_respond", { body: "Done", resolved: true })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestNothingToDoError");

      calls.length = 0;
      const batch = yield* harness.call("pull_request_respond", {
        responses: [
          { reviewThreadId: "open-thread", body: "Fixed.", resolved: true },
          { reviewThreadId: "done-thread", resolved: false },
          { reviewThreadId: "locked-thread", body: "Fixed.", resolved: true },
        ],
      });
      expect(calls).toEqual(["batch 3"]);
      expect(batch).toMatchObject({
        responses: [
          { reviewThreadId: "open-thread", replied: true, resolved: true },
          { reviewThreadId: "done-thread", replied: false, resolved: false },
          {
            reviewThreadId: "locked-thread",
            replied: true,
            resolved: null,
            error: expect.stringContaining("Locked."),
          },
        ],
      });
      const mixed = yield* harness
        .call("pull_request_respond", {
          reviewThreadId: "open-thread",
          responses: [{ reviewThreadId: "open-thread", resolved: true }],
        })
        .pipe(Effect.flip);
      expect(mixed.message).toContain("responses");
      expect(calls).toEqual(["batch 3"]);
    }),
  );

  it.effect("places review comments by the diff page that shows their line", () =>
    Effect.gen(function* () {
      const reviews: Array<PullRequestSubmitReviewInput> = [];
      const pages: Record<string, PullRequestDiffResult> = {
        first: {
          patch:
            "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
          truncated: false,
          nextCursor: "second",
        },
        second: {
          patch:
            "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n",
          truncated: false,
          nextCursor: null,
        },
      };
      const revisions: Array<unknown> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed({ ...detail, headSha: "head-1", baseSha: "base-1" }),
          diff: (input) =>
            Effect.sync(() => {
              revisions.push(input.revision);
              return pages[input.cursor ?? "first"]!;
            }),
          submitReview: (input) => Effect.sync(() => void reviews.push(input)),
        },
      });
      yield* harness.call("pull_request_review", {
        verdict: "request-changes",
        body: "Two things.",
        comments: [
          { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
          { path: "a.ts", line: 1, side: "old", body: "Keep this." },
        ],
      });
      expect(reviews).toMatchObject([
        {
          number: 42,
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            {
              path: "b.ts",
              position: { kind: "added", newLine: 10 },
              startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
            },
            { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
          ],
        },
      ]);
      // Every page is read at the detail's revision, so it reuses pull_request_read's cache.
      expect(revisions).toEqual([
        { headSha: "head-1", baseSha: "base-1" },
        { headSha: "head-1", baseSha: "base-1" },
      ]);

      // A line the diff never shows fails before anything is posted.
      const error = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "a.ts", line: 40, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(error.message).toContain("a.ts line 40 (new side) is not in this PR's diff");
      expect(reviews).toHaveLength(1);

      // A range whose start the diff shows names its end, the line that is missing.
      const rangeError = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(rangeError.message).toContain("b.ts line 40 (new side) is not in this PR's diff");

      // A range whose end the diff shows still names its start.
      const startError = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(startError.message).toContain("b.ts line 2 (new side) is not in this PR's diff");
      expect(reviews).toHaveLength(1);
    }),
  );

  it.effect("pins a review to the head the caller read, and approves only with one", () =>
    Effect.gen(function* () {
      const reviews: Array<PullRequestSubmitReviewInput> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          submitReview: (input) => Effect.sync(() => void reviews.push(input)),
        },
      });
      yield* harness.call("pull_request_review", {
        verdict: "approve",
        expectedHeadSha: "abc1234def5678",
      });
      expect(reviews).toMatchObject([{ verdict: "approve", expectedHeadSha: "abc1234def5678" }]);

      const error = yield* harness
        .call("pull_request_review", { verdict: "approve" })
        .pipe(Effect.flip);
      expect(error.message).toContain("expectedHeadSha");
      expect(reviews).toHaveLength(1);

      yield* harness.call("pull_request_review", { verdict: "comment", body: "A question." });
      expect(reviews).toHaveLength(2);
      expect(reviews[1]).not.toHaveProperty("expectedHeadSha");
    }),
  );

  it.effect("updates labels, requests user and org/team reviewers, and closes the PR", () =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          setLabels: (input) =>
            Effect.sync(() => void calls.push(["labels", input.labels, input.applied])),
          requestReviewers: (input) =>
            Effect.sync(() => void calls.push(["reviewers", input.reviewers])),
          runAction: (input) => Effect.sync(() => void calls.push(["action", input.action])),
        },
      });
      yield* harness.call("pull_request_update", {
        addLabels: ["bug"],
        removeLabels: ["wip"],
        requestReviewers: ["Octo", "T3TOOLS/core", "@hubot"],
        state: "closed",
        updateBranch: true,
      });
      expect(calls).toEqual([
        ["labels", ["bug"], true],
        ["labels", ["wip"], false],
        [
          "reviewers",
          [
            { id: "Octo", kind: "user" },
            { id: "core", kind: "team" },
            { id: "hubot", kind: "user" },
          ],
        ],
        ["action", "update-branch"],
        ["action", "close"],
      ]);

      for (const bad of ["other-org/core", "t3tools/", "/core", "t3tools/sub/core", "@"]) {
        const error = yield* Effect.flip(
          harness.call("pull_request_update", {
            requestReviewers: [bad],
          }),
        );
        expect(error._tag, bad).toBe("PullRequestForgeError");
      }
      expect(calls).toHaveLength(5);
    }),
  );

  it.effect("refuses an invalid reviewer before writing the title, body, or labels", () =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const record = (name: string) => () => Effect.sync(() => void calls.push(name));
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          update: record("update"),
          setLabels: record("labels"),
          requestReviewers: record("reviewers"),
          runAction: record("action"),
        },
      });
      const error = yield* Effect.flip(
        harness.call("pull_request_update", {
          title: "New title",
          body: "New body",
          addLabels: ["bug"],
          removeLabels: ["wip"],
          requestReviewers: ["Octo", "other-org/core"],
          ready: true,
          updateBranch: true,
        }),
      );
      expect(error._tag).toBe("PullRequestForgeError");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("rejects repository-only PR target without falling back to the branch PR", () =>
    Effect.gen(function* () {
      let forgeCalls = 0;
      const count = () =>
        Effect.sync(() => {
          forgeCalls += 1;
        });
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          summary: () => count().pipe(Effect.as(detail)),
          detail: () => count().pipe(Effect.as(detail)),
          update: () => count(),
        },
      });
      const readErr = yield* Effect.flip(
        harness.call("pull_request_read", { repository: "example/elsewhere" }),
      );
      expect(readErr._tag).toBe("PullRequestTargetIncompleteError");
      const updateErr = yield* Effect.flip(
        harness.call("pull_request_update", {
          repository: "example/elsewhere",
          title: "Should not touch branch PR",
        }),
      );
      expect(updateErr._tag).toBe("PullRequestTargetIncompleteError");
      expect(forgeCalls).toBe(0);
    }),
  );

  it.effect(
    "pages a 5-page review thread without refetching host pages, surfaces host errors, and binds conversation cursors to PR",
    () =>
      Effect.gen(function* () {
        const makeComment = (id: string, body: string) =>
          ({ id, author: null, body, createdAt: "2026-11-01T00:00:00Z" }) as never;
        const fetchedCursors: Array<string> = [];
        let failCursor: string | undefined;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: (ref) => Effect.succeed({ ...detail, number: ref.number }),
            activity: () =>
              Effect.succeed({
                ...activity,
                reviewThreads: [
                  {
                    ...reviewThread("deep", false),
                    comments: [makeComment("c0", "c0")],
                    nextCommentsCursor: "p1",
                  },
                ],
              }),
            threadComments: ({ cursor }) => {
              fetchedCursors.push(cursor);
              if (cursor === failCursor) {
                return Effect.fail(
                  new PullRequestOperationError({
                    operation: "threadComments",
                    detail: "host timeout",
                  }),
                );
              }
              const pageNum = Number(cursor.slice(1));
              return Effect.succeed({
                comments: [makeComment(`c${pageNum}`, `c${pageNum}`)],
                nextCursor: pageNum < 5 ? `p${pageNum + 1}` : null,
              });
            },
          },
        });

        const bodies: Array<string> = [];
        let cursor: string | null = null;
        let firstCursor: string | null = null;
        for (let step = 0; step < 10; step += 1) {
          const page: ReadPullRequestResult = yield* harness.call(
            "pull_request_read",
            cursor === null ? { include: ["threads"] } : { cursor },
          );
          bodies.push(
            ...page.conversation!.reviewThreads!.flatMap((t) => t.comments.map((c) => c.body)),
          );
          cursor = page.conversation!.nextCursor;
          if (step === 0) firstCursor = cursor;
          if (cursor === null) break;
        }
        expect(cursor).toBeNull();
        expect(bodies).toEqual(["c0", "c1", "c2", "c3", "c4", "c5"]);
        expect(fetchedCursors).toEqual(["p1", "p2", "p3", "p4", "p5"]);

        // Reusing PR #42's conversation cursor on PR #43 is rejected.
        const wrongPrErr = yield* Effect.flip(
          harness.call("pull_request_read", { number: 43, cursor: firstCursor! }),
        );
        expect(wrongPrErr._tag).toBe("PullRequestCursorInvalidError");

        // A typed host error mid-thread fails cleanly instead of silently advancing.
        failCursor = "p3";
        const hostErr = yield* Effect.flip(
          harness.call("pull_request_read", { cursor: firstCursor! }),
        );
        expect(hostErr._tag).toBe("PullRequestForgeError");
        expect(hostErr.message).toContain("host timeout");
      }),
  );

  it.effect("reports applied steps when pull_request_update fails mid-sequence", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          update: () => Effect.void,
          setLabels: ({ applied }) =>
            applied
              ? Effect.void
              : Effect.fail(
                  new PullRequestOperationError({
                    operation: "setLabels",
                    detail: "label missing",
                  }),
                ),
        },
      });
      const err = yield* Effect.flip(
        harness.call("pull_request_update", {
          title: "Updated title",
          removeLabels: ["wip"],
        }),
      );
      expect(err._tag).toBe("PullRequestForgeError");
      expect(err.message).toContain("Applied title");
      expect(err.message).toContain("removeLabels failed");
      expect(err.message).toContain("Re-read the pull request");
    }),
  );

  it.effect("refuses pull_request_list and ci_logs for outside client callers", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        clientCaller: true,
        thread: null,
        pullRequests: {},
      });
      for (const tool of ["pull_request_list", "ci_logs"] as const) {
        const err = yield* Effect.flip(harness.call(tool, {}));
        expect(err).toMatchObject({ code: "thread_credential_required" });
      }
    }),
  );
});
