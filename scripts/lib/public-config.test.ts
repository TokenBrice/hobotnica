// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "HOBOTNICA_ENVIRONMENT_LABEL=root-label\nHOBOTNICA_HOST=127.0.0.1\nSHARED_ONLY_IN_ROOT=from-root\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "HOBOTNICA_ENVIRONMENT_LABEL=local-label\nHOBOTNICA_HOST=0.0.0.0\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toEqual({
      HOBOTNICA_ENVIRONMENT_LABEL: "local-label",
      HOBOTNICA_HOST: "0.0.0.0",
      SHARED_ONLY_IN_ROOT: "from-root",
    });

    expect(
      loadRepoEnv({
        baseEnv: {
          HOBOTNICA_ENVIRONMENT_LABEL: "process-label",
        },
        repoRoot,
      }),
    ).toEqual({
      HOBOTNICA_ENVIRONMENT_LABEL: "process-label",
      HOBOTNICA_HOST: "0.0.0.0",
      SHARED_ONLY_IN_ROOT: "from-root",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
