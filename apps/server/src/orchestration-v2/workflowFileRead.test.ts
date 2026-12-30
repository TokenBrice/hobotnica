import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { assert } from "vite-plus/test";

import { OrchestrationWorkflowFileError, readContainedWorkflowFile } from "./workflowFileRead.ts";

it.layer(NodeServices.layer)("readContainedWorkflowFile", (it) => {
  it.effect("reads contained files and reports OrchestrationWorkflowFileError on violations", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "wf-file-read-" });
      const projectsDir = NodePath.join(configDir, "projects");
      const nestedDir = NodePath.join(projectsDir, "demo");
      yield* fileSystem.makeDirectory(nestedDir, { recursive: true });

      const validFile = NodePath.join(nestedDir, "agent.jsonl");
      NodeFS.writeFileSync(validFile, '{"type":"assistant"}\n');

      const result = yield* readContainedWorkflowFile({
        path: validFile,
        extension: ".jsonl",
        byteCap: 1024,
        configDir,
      });
      assert.equal(result.contents, '{"type":"assistant"}\n');
      assert.equal(result.truncated, false);

      const invalidPath = yield* Effect.flip(
        readContainedWorkflowFile({
          path: "relative/agent.jsonl",
          extension: ".jsonl",
          byteCap: 1024,
          configDir,
        }),
      );
      assert.instanceOf(invalidPath, OrchestrationWorkflowFileError);
      assert.equal(invalidPath._tag, "OrchestrationWorkflowFileError");
      assert.equal(invalidPath.reason, "invalid-path");
      assert.equal(
        invalidPath.message,
        "Workflow files must be absolute paths with the expected extension.",
      );

      const outsideFile = NodePath.join(configDir, "escape.jsonl");
      NodeFS.writeFileSync(outsideFile, "secret\n");
      const outside = yield* Effect.flip(
        readContainedWorkflowFile({
          path: outsideFile,
          extension: ".jsonl",
          byteCap: 1024,
          configDir,
        }),
      );
      assert.equal(outside.reason, "outside-root");
      assert.equal(outside.message, "Path is outside the workflow files root.");

      const wrongTarget = NodePath.join(nestedDir, "actual.txt");
      NodeFS.writeFileSync(wrongTarget, "text\n");
      const symlinkPath = NodePath.join(nestedDir, "alias.jsonl");
      NodeFS.symlinkSync(wrongTarget, symlinkPath);
      const wrongExt = yield* Effect.flip(
        readContainedWorkflowFile({
          path: symlinkPath,
          extension: ".jsonl",
          byteCap: 1024,
          configDir,
        }),
      );
      assert.equal(wrongExt.reason, "wrong-extension");
      assert.equal(wrongExt.message, "Resolved file has the wrong extension.");

      const missing = yield* Effect.flip(
        readContainedWorkflowFile({
          path: NodePath.join(nestedDir, "missing.jsonl"),
          extension: ".jsonl",
          byteCap: 1024,
          configDir,
        }),
      );
      assert.equal(missing.reason, "not-found");
      assert.equal(missing.message, "Workflow file not found.");
    }),
  );
});
