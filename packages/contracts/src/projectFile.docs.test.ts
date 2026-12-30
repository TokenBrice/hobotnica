import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { PersistedProjectFile, ProjectFile, ProjectFileScript } from "./projectFile.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const decodeProjectFile = Schema.decodeUnknownSync(ProjectFile, { onExcessProperty: "error" });
const decodePersistedProjectFile = Schema.decodeUnknownSync(PersistedProjectFile, {
  onExcessProperty: "error",
});
const read = (file: string) => NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8");

// Removed fields the guide still names so readers know Hobotnica ignores them.
const LEGACY_NOTES = ["previewUrl", "autoOpenPreview", "verifyGates", "worktreeLayout"];

const guide = read("docs/user/hobotnica-json.md");

const sectionOf = (heading: string) => {
  const start = guide.indexOf(`\n${heading}\n`);
  expect(start, `guide has "${heading}"`).toBeGreaterThanOrEqual(0);
  const body = guide.slice(start + heading.length + 2);
  const end = body.search(/^#{1,3} /m);
  return end === -1 ? body : body.slice(0, end);
};
const documentedFields = (heading: string) =>
  [...sectionOf(heading).matchAll(/^\| `([^`]+)`/gm)].map(([, field]) => field).toSorted();

describe("hobotnica.json docs parity", () => {
  it("documents exactly the top-level ProjectFile fields", () => {
    expect(documentedFields("### Top-level fields")).toEqual(
      Object.keys(ProjectFile.fields).toSorted(),
    );
    for (const field of LEGACY_NOTES) {
      expect(guide).toContain(`\`${field}\``);
      expect(Object.keys(ProjectFile.fields)).not.toContain(field);
    }
  });

  it("documents exactly the ProjectFileScript fields", () => {
    expect(documentedFields("## Project actions (`scripts`)")).toEqual(
      Object.keys(ProjectFileScript.fields).toSorted(),
    );
  });

  it("decodes the documented JSON example strictly", () => {
    const examples = [
      ...sectionOf("## Schema reference").matchAll(/^```json\n([\s\S]*?)^```$/gm),
    ].map(([, json]) => JSON.parse(json!));
    expect(examples).toHaveLength(1);
    expect(() => decodeProjectFile(examples[0])).not.toThrow();
    expect(() => decodePersistedProjectFile(examples[0])).not.toThrow();
  });

  it("decodes the repository's own hobotnica.json", () => {
    const file = JSON.parse(read("hobotnica.json"));
    expect(() => decodeProjectFile(file)).not.toThrow();
    expect(() => decodePersistedProjectFile(file)).not.toThrow();
  });
});
