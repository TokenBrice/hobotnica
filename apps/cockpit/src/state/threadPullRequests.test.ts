import type {
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadPullRequestLink,
} from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyThreadPullRequestLinkUpdate,
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "./threadPullRequests.ts";

function link(
  number: number,
  input: Partial<Omit<ThreadPullRequestLink, "number">> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "pingdotgg/t3code",
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    source: "manual",
    linkedAt: `2026-01-01T00:00:${String(number).padStart(2, "0")}.000Z`,
    snapshot: null,
    stack: null,
    ...input,
  };
}

describe("threadPullRequestKeysEqual & authority-aware key normalization", () => {
  it("recovers Forgejo ports from old stored URLs and keeps separate servers distinct", () => {
    const old = link(1, {
      host: "forge.example",
      repository: "team/repo",
      url: "http://forge.example:3000/team/repo/pulls/1",
    });
    expect(threadPullRequestKeysEqual(old, { ...old, host: "forge.example:3000" })).toBe(true);
    expect(
      threadPullRequestKeysEqual(old, {
        host: "forge.example:3000",
        repository: "team/repo",
        number: 1,
      }),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(old, {
        ...old,
        url: "http://forge.example:4000/team/repo/pulls/1",
      }),
    ).toBe(false);
    expect(threadPullRequestKeyOf(old)).toBe("forge.example:3000/team/repo#1");
  });

  it("keeps Azure DevOps Server ports distinct across servers and matches authority keys", () => {
    const serverA = link(5, {
      host: "tfs.example",
      repository: "org/project/_git/web",
      url: "https://tfs.example:8443/org/project/_git/web/pullrequest/5",
    });
    const serverB = link(5, {
      host: "tfs.example",
      repository: "org/project/_git/web",
      url: "https://tfs.example:9443/org/project/_git/web/pullrequest/5",
    });
    expect(threadPullRequestKeysEqual(serverA, { ...serverA, host: "tfs.example:8443" })).toBe(
      true,
    );
    expect(threadPullRequestKeysEqual(serverA, serverB)).toBe(false);
    expect(normalizeThreadPullRequestKey(serverA)).toEqual({
      host: "tfs.example:8443",
      repository: "org/project/_git/web",
      number: 5,
    });
  });

  it("recovers Azure repository keys from stored URLs and matches legacy spellings", () => {
    const own = link(7, {
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      url: "https://dev.azure.com/org-a/project/_git/web/pullrequest/7",
    });
    expect(legacyThreadPullRequestKey({ ...own, repository: "web" })).toEqual({
      host: "dev.azure.com",
      repository: "org-a/project/_git/web",
      number: 7,
    });
    expect(
      threadPullRequestKeysEqual(own, {
        host: "org-a.visualstudio.com",
        repository: "DefaultCollection/project/_git/web",
        number: 7,
      }),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(own, {
        host: "ssh.dev.azure.com",
        repository: "v3/org-a/project/web",
        number: 7,
      }),
    ).toBe(true);
  });

  it("canonicalizes GitLab, Bitbucket, TanStack Source, and percent-encoded repository paths", () => {
    expect(
      threadPullRequestKeysEqual(
        { host: "altssh.gitlab.com", repository: "Group/Sub/Repo", number: 3 },
        { host: "gitlab.com", repository: "group/sub/repo", number: 3 },
      ),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(
        { host: "altssh.bitbucket.org", repository: "Workspace/Repo", number: 4 },
        { host: "bitbucket.org", repository: "workspace/repo", number: 4 },
      ),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(
        { host: "source.tanstack.com", repository: "@TanStack/router", number: 9 },
        { host: "source.tanstack.com", repository: "tanstack/router", number: 9 },
      ),
    ).toBe(true);
    expect(
      threadPullRequestKeysEqual(
        { host: "github.com", repository: "owner/repo%20(v2)", number: 12 },
        { host: "github.com", repository: "OWNER/Repo (v2)", number: 12 },
      ),
    ).toBe(true);
  });

  it("updates only the matching authority link in applyThreadPullRequestLinkUpdate", () => {
    const timestamp =
      "2026-06-20T00:00:00.000Z" as unknown as OrchestrationV2AppThread["createdAt"];
    const port3000 = link(1, {
      host: "forge.example",
      repository: "team/repo",
      url: "http://forge.example:3000/team/repo/pulls/1",
      source: "manual",
    });
    const port4000 = link(1, {
      host: "forge.example",
      repository: "team/repo",
      url: "http://forge.example:4000/team/repo/pulls/1",
      source: "manual",
    });
    const thread: OrchestrationV2AppThread = {
      id: "thread-pr" as ThreadId,
      projectId: "project-pr" as ProjectId,
      title: "PR authority",
      providerInstanceId: "codex" as ProviderInstanceId,
      modelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [port3000, port4000],
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: "thread-pr" as ThreadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    const updatedPort3000: ThreadPullRequestLink = {
      ...port3000,
      host: "forge.example:3000",
      source: "agent",
    };
    const next = applyThreadPullRequestLinkUpdate(thread, updatedPort3000);
    expect(next.pullRequests).toEqual([updatedPort3000, port4000]);
    expect(next.pullRequests?.[1]).toBe(port4000);

    const legacyLinks = threadPullRequestsOf({
      linkedPullRequest: {
        projectId: "project-pr" as ProjectId,
        repository: "team/repo",
        number: 1,
        url: "http://forge.example:3000/team/repo/pulls/1",
      },
    });
    expect(legacyLinks[0]).toMatchObject({
      host: "forge.example:3000",
      repository: "team/repo",
      number: 1,
    });
  });
});
