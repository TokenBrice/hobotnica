import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationProjectShell } from "./orchestrationProject.ts";

import {
  ProjectFaviconPath,
  ReceivedProjectIcon,
  StoredProjectIcon,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectMutation,
} from "./project.ts";
import { ProjectFile } from "./projectFile.ts";

const decodeProjectCreatePayload = Schema.decodeUnknownSync(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);

describe("shared project payloads", () => {
  it("accepts scripts without icons and omits icons from create and update inputs", () => {
    const script = { id: "dev", name: "Dev", command: "pnpm dev", runOnWorktreeCreate: false };
    const legacyScript = { ...script, icon: "play" };
    const create = { title: "Example", workspaceRoot: "/workspace", scripts: [script] };

    expect(decodeProjectCreatePayload(create).scripts).toEqual([script]);
    expect(decodeProjectUpdatePayload({ scripts: [legacyScript] }).scripts).toEqual([script]);
    for (const input of [ProjectCreatePayload, ProjectUpdatePayload]) {
      const { schema } = Schema.toJsonSchemaDocument(input);
      const item = ["properties", "scripts", "anyOf", "0", "items", "properties"];
      expect(schema).toHaveProperty([...item, "command"]);
      expect(schema).not.toHaveProperty([...item, "icon"]);
    }
  });

  it("preserves omitted, false, and null values through RPC envelopes", () => {
    const create = decodeProjectCreatePayload({
      title: " Example ",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    const update = decodeProjectUpdatePayload({
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    const envelope = { commandId: "command", projectId: "project" };
    expect(decodeProjectMutation({ type: "project.create", ...envelope, ...create })).toEqual({
      type: "project.create",
      ...envelope,
      title: "Example",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    expect(decodeProjectMutation({ type: "project.update", ...envelope, ...update })).toEqual({
      type: "project.update",
      ...envelope,
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    expect(Object.hasOwn(create, "scripts")).toBe(false);
    expect(Object.hasOwn(update, "title")).toBe(false);
    expect(
      decodeProjectMutation({ type: "project.update", ...envelope, title: undefined }),
    ).toHaveProperty("title", undefined);
  });
});

it("reads old hobotnica.json scripts while dropping removed preview fields", () => {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ProjectFile));
  expect(
    decode(`{
      "scripts": [
        {
          "name": "Dev",
          "command": "pnpm dev",
          "icon": "play",
          "previewUrl": "http://localhost:3000",
          "autoOpenPreview": true,
          "stopOnSettle": true
        },
        { "name": "Setup", "command": "pnpm install", "runOnWorktreeCreate": true, "async": false }
      ]
    }`).scripts,
  ).toEqual([
    { name: "Dev", command: "pnpm dev", icon: "play", stopOnSettle: true },
    { name: "Setup", command: "pnpm install", runOnWorktreeCreate: true, async: false },
  ]);
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

const decodeStoredIcon = Schema.decodeUnknownEffect(StoredProjectIcon);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("reads monograms stored in the pre-v2 fallback shape", () =>
  Effect.gen(function* () {
    const monogram = { kind: "monogram", text: "T3", color: "violet" } as const;
    const fallback = { kind: "lucide", name: "folder-code", color: "violet" } as const;
    for (const legacy of [
      { ...fallback, monogramText: "T3" },
      { ...fallback, monogram: "T3" },
    ]) {
      assert.deepEqual(yield* decodeStoredIcon(legacy), monogram);
      assert.deepEqual(yield* decodeReceivedIcon(legacy), monogram);
    }
  }),
);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);
