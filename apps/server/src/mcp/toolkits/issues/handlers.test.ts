import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type IssueDetail,
  type OrchestrationProjectShell,
  type ThreadIssueKey,
  type ThreadIssueLink,
  SourceControlProviderKind,
  threadIssueKeysEqual,
} from "@hobotnica/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { OrchestratorProjectionError } from "../../../orchestration-v2/orchestrator/errors.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { v2PullRequestThread } from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const GITHUB = IssueTrackerKind.make("github");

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

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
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
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function makeThread(issues: ReadonlyArray<ThreadIssueLink>) {
  return {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-20T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: "2026-08-20T00:00:00.000Z",
    }),
    issues,
  };
}

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const projectLayer = Layer.mock(ProjectService.ProjectService)({
  getShell: (id) => Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
  listShells: () => Effect.succeed([project]),
});

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
  issueLayer?: Layer.Layer<IssueService.IssueService>,
  overrides: Partial<ThreadIssueService.ThreadIssueService["Service"]> = {},
  wave = false,
) {
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerDependencies = Layer.mergeAll(
    projectLayer,
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) => Effect.succeed(id === THREAD_ID ? makeThread(issues) : null),
      ...(wave ? McpToolAccessTestkit.waveFixtureReads : {}),
    }),
    issueLayer ??
      Layer.mock(IssueService.IssueService)({
        detail: () => Effect.succeed(detail),
        linkMetadata: () => Effect.succeed(detail),
        projectScope: (projectId) =>
          Effect.succeed({
            projectId,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
      }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        Ref.update(links, (recorded) => [...recorded, input]).pipe(
          Effect.as({ alreadyLinked: false }),
        ),
      unlink: () => Effect.succeed({ wasLinked: true }),
      linkedThreads: () => Effect.succeed({ threads: [] }),
      ...overrides,
    }),
    wave
      ? Layer.mock(ThreadManagement.ThreadManagementService)(McpToolAccessTestkit.waveFixtureReads)
      : McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* IssuesToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
    external = false,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...invocation(capabilities),
        ...(external ? { thread: undefined } : {}),
        ...(wave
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
  return { links, call };
});

describe("issue toolkit handlers", () => {
  it.effect("a wave seat cannot list or find a sibling's issue links", () =>
    Effect.gen(function* () {
      const { caller, dispatcher, sibling, siblingFork } = McpToolAccessTestkit.waveFixture;
      const linked = [dispatcher, siblingFork].map(({ id, projectId }) => ({
        id,
        projectId,
        title: id,
        archivedAt: null,
        settled: false,
      }));
      const harness = yield* makeHarness(
        [],
        undefined,
        { linkedThreads: () => Effect.succeed({ threads: linked }) },
        true,
      );
      for (const threadId of [sibling.id, siblingFork.id, ThreadId.make("missing")]) {
        expect(
          yield* harness.call("list_thread_issues", { threadId }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "IssueThreadNotFoundError", threadId });
      }
      yield* harness.call("list_thread_issues", { threadId: dispatcher.id });
      yield* harness.call("list_thread_issues", { threadId: caller.id });
      const issue = yield* harness.call("read_issue", { url: detail.url }, [
        "issues",
        "orchestration",
      ]);
      expect(JSON.stringify(issue)).not.toContain(siblingFork.id);
    }),
  );
  it.effect("preserves project-only issue creation and reports a post-create link failure", () =>
    Effect.gen(function* () {
      const created = { key: "7", url: detail.url, displayKey: "#7" };
      const creates = yield* Ref.make(0);
      const layer = Layer.mock(IssueService.IssueService)({
        projectScope: () =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        create: () => Ref.update(creates, (count) => count + 1).pipe(Effect.as(created)),
      });
      const harness = yield* makeHarness([], layer);
      const params = { projectId: PROJECT_ID, title: "Seven" };
      expect(yield* harness.call("create_issue", params, ["issues"], true)).toMatchObject(created);
      expect(yield* Ref.get(harness.links)).toEqual([]);
      expect(yield* harness.call("create_issue", params)).toMatchObject(created);
      expect(yield* Ref.get(harness.links)).toMatchObject([
        { threadId: THREAD_ID, ref: { key: "7" } },
      ]);
      const missing = yield* harness
        .call("create_issue", { ...params, threadId: ThreadId.make("missing") })
        .pipe(Effect.flip);
      expect(missing._tag).toBe("IssueThreadNotFoundError");
      expect(yield* Ref.get(creates)).toBe(2);
      const failing = yield* makeHarness([], layer, {
        link: () =>
          Effect.fail(new OrchestratorProjectionError({ threadId: THREAD_ID, cause: "stopped" })),
      });
      expect(yield* failing.call("create_issue", params)).toMatchObject({
        ...created,
        linkError: expect.any(String),
      });
    }),
  );
  it.effect(
    "passes list filters, pages issue comments and applies edits with or without state",
    () =>
      Effect.gen(function* () {
        const calls: Array<unknown> = [];
        const validSibling = ThreadId.make("sibling");
        const layer = Layer.mock(IssueService.IssueService)({
          projectScope: () =>
            Effect.succeed({
              projectId: PROJECT_ID,
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
            }),
          detail: () => Effect.succeed({ ...detail, commentsCursor: "older" }),
          comments: ({ cursor }) =>
            Effect.sync(() => {
              calls.push(["comments", cursor]);
              return { comments: [], nextCursor: null };
            }),
          list: (args) =>
            Effect.sync(() => {
              calls.push(args);
              return { entries: [], nextCursors: {}, errors: [], trackers: [], viewers: {} };
            }),
          update: ({ title }) => Effect.sync(() => void calls.push(["update", title])),
          setState: ({ state }) => Effect.sync(() => void calls.push(["state", state])),
        });
        const harness = yield* makeHarness([], layer, {
          linkedThreads: () =>
            Effect.succeed({
              threads: [
                {
                  id: THREAD_ID,
                  projectId: PROJECT_ID,
                  title: "Self",
                  archivedAt: null,
                  settled: true,
                },
                {
                  id: validSibling,
                  projectId: PROJECT_ID,
                  title: "Unavailable",
                  archivedAt: null,
                  settled: true,
                },
              ],
            }),
        });
        yield* harness.call("list_issues", {
          labels: ["bug"],
          assignee: "dev",
          involvement: "all",
        });
        const issue = yield* harness.call("read_issue", { key: "7" }, ["orchestration", "issues"]);
        expect(issue).toMatchObject({ commentsCursor: "older", linkedThreads: [] });
        expect(
          yield* harness.call("read_issue", { key: "7", commentsCursor: "older" }),
        ).toMatchObject({ commentsCursor: null });
        yield* harness.call("set_issue_state", { key: "7", title: "Edited" });
        yield* harness.call("set_issue_state", { key: "7", state: "closed" });
        expect(calls).toMatchObject([
          { labels: ["bug"], assignee: "dev", involvement: "all" },
          ["comments", "older"],
          ["update", "Edited"],
          ["state", "closed"],
        ]);
      }),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_issues", {}, ["pull-requests"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "McpCapabilityUnavailableError", capability: "issues" });
      // Naming the project or the issue outright must not skip the check.
      const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
      expect(
        yield* harness
          .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
      expect(
        yield* harness
          .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
          .pipe(Effect.flip),
      ).toMatchObject(refused);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", {
        url: "https://github.com/T3Tools/T3Code/issues/7",
      });
      expect(result).toEqual({
        projectId: PROJECT_ID,
        tracker: "github",
        host: "github.com",
        scope: "t3tools/t3code",
        key: "7",
        url: "https://github.com/T3Tools/T3Code/issues/7",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.links)).toEqual([
        {
          threadId: THREAD_ID,
          ref: {
            projectId: PROJECT_ID,
            tracker: "github",
            host: "github.com",
            scope: "t3tools/t3code",
            key: "7",
          },
          url: "https://github.com/T3Tools/T3Code/issues/7",
          displayKey: detail.displayKey,
          title: detail.title,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("links by key through the thread's project and reads the URL from the tracker", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_issue", { key: "7" });
      expect(result.url).toBe(detail.url);
      expect((yield* Ref.get(harness.links))[0]?.url).toBe(detail.url);
      // Named by key and never read: the identity has no URL rather than an empty one, so it can
      // be handed to another issue tool as it is.
      const unlinked = yield* harness.call("unlink_issue", { key: "7" });
      expect(unlinked).toMatchObject({ key: "7", wasLinked: false });
      expect(unlinked).not.toHaveProperty("url");
    }),
  );

  it.effect("reads, comments on and sets the state of `#7`, ` 7 ` and its URL as issue 7", () =>
    Effect.gen(function* () {
      const reads: Array<unknown> = [];
      const writes: Array<unknown> = [];
      const scopeKeys: Array<string | undefined> = [];
      const layer = Layer.mock(IssueService.IssueService)({
        projectScope: (projectId, select) =>
          Effect.sync(() => {
            scopeKeys.push(select?.key);
            return { projectId, tracker: GITHUB, host: "github.com", scope: "t3tools/t3code" };
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
        detail: (ref) => Effect.sync(() => (reads.push(ref.key), detail)),
        comment: (ref) => Effect.sync(() => void writes.push(["comment", ref.key])),
        setState: (ref) => Effect.sync(() => void writes.push(["state", ref.key])),
      });
      const harness = yield* makeHarness([], layer);
      for (const target of [{ key: "#7" }, { key: " # 7 " }, { key: "7" }, { url: detail.url }]) {
        expect(yield* harness.call("read_issue", target)).toMatchObject({ key: "7" });
        expect(yield* harness.call("comment_on_issue", { ...target, body: "Seen." })).toMatchObject(
          { key: "7" },
        );
        expect(
          yield* harness.call("set_issue_state", { ...target, state: "closed" }),
        ).toMatchObject({ key: "7" });
      }
      // A URL handed over as the key reads like one handed over as the URL.
      expect(yield* harness.call("read_issue", { key: detail.url })).toMatchObject({
        key: "7",
        url: detail.url,
      });
      expect(reads).toEqual(["7", "7", "7", "7", "7"]);
      expect(writes).toEqual(
        Array.from({ length: 4 }, () => [
          ["comment", "7"],
          ["state", "7"],
        ]).flat(),
      );
      expect(scopeKeys.every((key) => key === "7")).toBe(true);
      const bare = yield* harness.call("read_issue", { key: "#" }).pipe(Effect.flip);
      expect(bare._tag).toBe("IssueTargetIncompleteError");
    }),
  );

  it.effect("links `#7`, `7` and its URL to the thread once", () =>
    Effect.gen(function* () {
      const linked = yield* Ref.make<ReadonlyArray<ThreadIssueKey>>([]);
      const harness = yield* makeHarness([], undefined, {
        link: (input) =>
          Effect.gen(function* () {
            const keys = yield* Ref.get(linked);
            if (keys.some((key) => threadIssueKeysEqual(key, input.ref))) {
              return { alreadyLinked: true };
            }
            yield* Ref.set(linked, [...keys, input.ref]);
            return { alreadyLinked: false };
          }),
      });
      const results = [];
      for (const target of [{ key: "#7" }, { key: "7" }, { url: detail.url }, { key: " #7" }]) {
        results.push(yield* harness.call("link_issue", target));
      }
      expect(results.map((result) => [result.key, result.alreadyLinked])).toEqual([
        ["7", false],
        ["7", true],
        ["7", true],
        ["7", true],
      ]);
      expect(yield* Ref.get(linked)).toMatchObject([{ key: "7" }]);
    }),
  );

  it.effect("unlinks a linked issue named `#7`, `7` or its URL, and a link stored as `#9`", () =>
    Effect.gen(function* () {
      const link = (key: string): ThreadIssueLink => ({
        tracker: GITHUB,
        host: "github.com",
        scope: "t3tools/t3code",
        key,
        projectId: PROJECT_ID,
        url: `https://github.com/T3Tools/T3Code/issues/${key.replace("#", "")}`,
        source: "manual",
        linkedAt: "2026-08-10T00:00:00.000Z",
        displayKey: `#${key.replace("#", "")}`,
        title: "Linked",
      });
      const unlinked: Array<string> = [];
      const harness = yield* makeHarness([link("7"), link("#9")], undefined, {
        unlink: (input) =>
          Effect.sync(() => {
            unlinked.push(input.key.key);
            return { wasLinked: true };
          }),
      });
      for (const target of [{ key: "#7" }, { key: "7" }, { url: detail.url }]) {
        expect(yield* harness.call("unlink_issue", target)).toMatchObject({
          key: "7",
          url: detail.url,
          wasLinked: true,
        });
      }
      expect(yield* harness.call("unlink_issue", { key: "9" })).toMatchObject({
        key: "9",
        wasLinked: true,
      });
      expect(yield* harness.call("unlink_issue", { key: "#8" })).toMatchObject({
        key: "8",
        wasLinked: false,
      });
      expect(unlinked).toEqual(["7", "7", "7", "#9"]);
    }),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([
        {
          tracker: GITHUB,
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          projectId: PROJECT_ID,
          url: detail.url,
          source: "manual",
          linkedAt: "2026-08-10T00:00:00.000Z",
          displayKey: "#7",
          title: "Seven",
        },
      ]);
      const result = yield* harness.call("list_thread_issues", {});
      expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
      const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
      expect(unlinked.wasLinked).toBe(true);
    }),
  );

  it.effect("reports applied update fields when set_issue_state fails on setState", () =>
    Effect.gen(function* () {
      const layer = Layer.mock(IssueService.IssueService)({
        projectScope: () =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "github.com",
            scope: "t3tools/t3code",
          }),
        update: () => Effect.void,
        setState: () => Effect.fail(new Error("state transition denied") as never),
      });
      const harness = yield* makeHarness([], layer);
      const err = yield* Effect.flip(
        harness.call("set_issue_state", { key: "7", title: "Renamed", state: "closed" }),
      );
      expect(err).toMatchObject({ code: "orchestration_error" });
      expect(err.message).toContain("Applied title");
      expect(err.message).toContain("setState failed");
      expect(err.message).toContain("Re-read the issue");
    }),
  );
});
