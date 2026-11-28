import { ProjectId, SourceControlProviderKind } from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

describe("pullRequestSyncKey", () => {
  const reference = { projectId: ProjectId.make("project"), repository: "acme/web", number: 7 };
  it("resolves hostless and checkout-host references through the project identity", () => {
    const canonicalKey = "github.com/acme/web";
    const identity = {
      canonicalKey,
      provider: SourceControlProviderKind.make("github"),
      name: "web",
      displayName: "acme/web",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://${canonicalKey}.git`,
      },
    };
    const expected = { host: "github.com", repository: "acme/web", number: 7 };
    expect(pullRequestSyncKey(reference, identity)).toEqual(expected);
    expect(pullRequestSyncKey({ ...reference, host: "github.com" }, identity)).toEqual(expected);
    expect(pullRequestSyncKey({ ...reference, host: "unrelated.test" }, identity)).toEqual({
      host: "unrelated.test",
      repository: "acme/web",
      number: 7,
    });
  });
  it("normalizes hosted references without requiring a checkout", () => {
    expect(
      pullRequestSyncKey({ ...reference, host: "github.com", repository: "Acme/Web" }),
    ).toEqual({ host: "github.com", repository: "acme/web", number: 7 });
    expect(pullRequestSyncKey(reference)).toBeNull();
  });
});
