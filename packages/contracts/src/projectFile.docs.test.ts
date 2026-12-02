// @effect-diagnostics nodeBuiltinImport:off -- Reads the hobotnica.json guide and the repository's own project file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PersistedProjectFile, ProjectFile } from "./projectFile.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const decodeProjectFile = Schema.decodeUnknownSync(ProjectFile, { onExcessProperty: "error" });
const decodePersistedProjectFile = Schema.decodeUnknownSync(PersistedProjectFile, {
  onExcessProperty: "error",
});
const read = (file: string) => NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8");

// Removed fields the guide still names so readers know Hobotnica ignores them.
const LEGACY_NOTES = ["previewUrl", "autoOpenPreview", "verifyGates", "worktreeLayout"];

describe("hobotnica.json docs parity", () => {
  it("documents exactly the top-level ProjectFile fields", () => {
    const guide = read("docs/user/hobotnica-json.md");
    const table = guide.slice(guide.indexOf("### Top-level fields"));
    const documented = [...table.slice(0, table.indexOf("\n## ")).matchAll(/^\| `([^`]+)`/gm)].map(
      ([, field]) => field,
    );
    expect(documented.toSorted()).toEqual(Object.keys(ProjectFile.fields).toSorted());
    for (const field of LEGACY_NOTES) {
      expect(guide).toContain(`\`${field}\``);
      expect(Object.keys(ProjectFile.fields)).not.toContain(field);
    }
  });

  it("decodes the repository's own hobotnica.json", () => {
    const file = JSON.parse(read("hobotnica.json"));
    expect(() => decodeProjectFile(file)).not.toThrow();
    expect(() => decodePersistedProjectFile(file)).not.toThrow();
  });
});
