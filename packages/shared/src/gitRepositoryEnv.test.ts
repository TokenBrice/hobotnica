import { describe, expect, it } from "vite-plus/test";

import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

describe("unsetInheritedGitRepositoryEnv", () => {
  it("unsets git repository selector variables while preserving unrelated env", () => {
    expect(
      unsetInheritedGitRepositoryEnv(
        {
          GIT_DIR: "/repo/.git",
          GIT_WORK_TREE: "/repo",
          GIT_INDEX_FILE: "/repo/.git/index",
          git_dir: "/lower",
          PATH: "/usr/bin",
        },
        "linux",
      ),
    ).toEqual({
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    });
  });

  it("matches case-insensitively on Windows and preserves inherited casing", () => {
    expect(
      unsetInheritedGitRepositoryEnv(
        {
          Git_Dir: "C:\\repo\\.git",
          git_common_dir: "C:\\repo\\.git",
          HOME: "C:\\Users\\test",
        },
        "win32",
      ),
    ).toEqual({
      Git_Dir: undefined,
      git_common_dir: undefined,
    });
  });
});
