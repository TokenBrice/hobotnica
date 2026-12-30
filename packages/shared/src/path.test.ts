import { describe, expect, it } from "vite-plus/test";
import {
  canonicalRepositoryPath,
  isAbsolutePath,
  isPathLikeInput,
  isWindowsAbsolutePath,
  isWslSharePath,
  workspaceRelativeFilePath,
  newProjectFolderName,
  normalizeProjectPathForComparison,
} from "./path.ts";

describe("path helpers", () => {
  it("recognizes WSL shares and nothing else", () => {
    expect(isWslSharePath("\\\\wsl.localhost\\Ubuntu\\home")).toBe(true);
    expect(isWslSharePath("\\\\wsl$\\Ubuntu")).toBe(true);
    expect(isWslSharePath(" //WSL.LOCALHOST/Ubuntu/home")).toBe(true);
    expect(isWslSharePath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\repo")).toBe(true);
    expect(isWslSharePath("\\\\.\\UNC\\wsl$\\Ubuntu\\repo")).toBe(true);
    expect(isWslSharePath("\\\\?\\C:\\work\\repo")).toBe(false);
    expect(isWslSharePath("\\\\wslserver\\share")).toBe(false);
    expect(isWslSharePath("\\\\fileserver\\wsl.localhost")).toBe(false);
    expect(isWslSharePath("C:\\work\\repo")).toBe(false);
  });

  it("normalizes a bare Windows drive root the same as one with a trailing separator", () => {
    expect(normalizeProjectPathForComparison("C:")).toBe("c:\\");
    expect(normalizeProjectPathForComparison("C:")).toBe(normalizeProjectPathForComparison("C:\\"));
    expect(normalizeProjectPathForComparison("C:")).toBe(normalizeProjectPathForComparison("C:/"));
    expect(normalizeProjectPathForComparison("C:\\repo\\")).toBe("c:\\repo");
  });

  it("requires a drive separator for Windows absolute paths", () => {
    expect(isWindowsAbsolutePath("C:")).toBe(false);
    expect(isWindowsAbsolutePath("C:foo\\bar")).toBe(false);
    expect(isAbsolutePath("C:")).toBe(false);
    expect(isWindowsAbsolutePath("C:\\")).toBe(true);
    expect(isWindowsAbsolutePath("C:/work")).toBe(true);
    expect(isWindowsAbsolutePath("\\\\server\\share")).toBe(true);
  });

  it("names a new project's folder from any typed name", () => {
    expect(newProjectFolderName("Pinball Stats")).toBe("pinball-stats");
    expect(newProjectFolderName("  Café & Crème!  ")).toBe("cafe-creme");
    expect(newProjectFolderName("Đặt tên dự án")).toBe("dat-ten-du-an");
    expect(newProjectFolderName("Straßenbahn GROẞ")).toBe("strassenbahn-gross");
    expect(newProjectFolderName("Łódź sklep")).toBe("lodz-sklep");
    expect(newProjectFolderName("Øl på Þingvellir ı")).toBe("ol-pa-thingvellir-i");
    expect(newProjectFolderName("Aŉa")).toBe("ana");
    expect(newProjectFolderName("../../etc")).toBe("etc");
    expect(newProjectFolderName("🎱🎱")).toBe("project");
    expect(newProjectFolderName(`${"a".repeat(63)} b`)).toBe("a".repeat(63));
    expect(newProjectFolderName("Con")).toBe("con-project");
    expect(newProjectFolderName("LPT1")).toBe("lpt1-project");
    expect(newProjectFolderName("console")).toBe("console");
  });

  it("recognizes path-like inputs across POSIX, home, and Windows drives", () => {
    for (const input of ["/tmp/repo", "  ~  ", "~/projects", "~\\projects", "C:\\work", "d:/git"]) {
      expect(isPathLikeInput(input), input).toBe(true);
    }
    for (const input of ["", "owner/repo", "https://github.com/o/r", "C:", "~other/repo"]) {
      expect(isPathLikeInput(input), input).toBe(false);
    }
  });

  it("canonicalizes repository paths across URL-escape spellings", () => {
    expect(canonicalRepositoryPath("Team/Äpp")).toBe(canonicalRepositoryPath("team/%C3%84pp"));
    expect(canonicalRepositoryPath("Org/a%20(b)")).toBe(canonicalRepositoryPath("org/a (b)"));
    expect(canonicalRepositoryPath("Org/a%20%28b%29")).toBe(canonicalRepositoryPath("org/a (b)"));
    expect(canonicalRepositoryPath("Org/bad%ZZ")).toBe("org/bad%zz");
  });
});

describe("workspaceRelativeFilePath", () => {
  // regression: #9309 POSIX paths compare case-sensitively, Windows paths do not
  it.each([
    ["/Repo/Project/src/main.ts", "/repo/project", null],
    ["C:/USERS/mike/t3code/main.ts", "c:/users/MIKE/t3code", "main.ts"],
    ["/repo/project-two/a.ts", "/repo/project", null],
    // regression: #16354 a `..` that leaves the root is a host path, not a workspace path
    ["/repo/project/../other/notes.md", "/repo/project", null],
    ["C:\\repo\\project\\src\\..\\..\\notes.md", "C:\\repo\\project", null],
    ["/repo/project/docs/a/../b.md", "/repo/project", "docs/a/../b.md"],
    ["/repo/a\\b.txt", "/repo", "a\\b.txt"],
    ["/repo/a/b.txt", "/repo", "a/b.txt"],
    ["/repo/a\\", "/repo", "a\\"],
    ["/repo/..\\notes.md", "/repo", "..\\notes.md"],
    ["/repo/a\\/../../notes.md", "/repo", null],
    ["/repo\\project/a.txt", "/repo\\project/", "a.txt"],
    ["/repo/project/a.txt", "/repo\\project", null],
    ["/repo\\project/a.txt", "/repo/project", null],
    ["C:\\Repo\\src\\main.ts", "c:/repo/", "src/main.ts"],
    ["/C:/Repo/src/main.ts", "c:\\repo", "src/main.ts"],
    ["C:\\Repo\\src\\main.ts", "/c:/repo", "src/main.ts"],
    ["\\\\SERVER\\Share\\Repo\\src\\main.ts", "\\\\server\\share\\repo", "src/main.ts"],
    ["\\\\SERVER\\Share\\Repo\\src\\main.ts", "//server/share/repo", "src/main.ts"],
    ["//server/share/a\\b.txt", "//server/share", "a\\b.txt"],
    ["\\\\server\\share\\repo\\..\\notes.md", "\\\\server\\share\\repo", null],
  ])("relates %s to %s", (path, workspaceRoot, relativePath) => {
    expect(workspaceRelativeFilePath(path, workspaceRoot)).toBe(relativePath);
  });
});
