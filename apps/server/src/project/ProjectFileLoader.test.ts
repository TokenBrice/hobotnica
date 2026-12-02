import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { ProjectFileName } from "@hobotnica/contracts";

import * as ProjectFileLoader from "./ProjectFileLoader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(ProjectFileLoader.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-file-",
  });
});

const writeProjectFile = Effect.fn("writeProjectFile")(function* (
  cwd: string,
  fileName: ProjectFileName,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.writeFileString(path.join(cwd, fileName), contents).pipe(Effect.orDie);
});

it.layer(layerTest)("ProjectFileLoader", (it) => {
  describe("load", () => {
    it.effect("returns none for malformed JSON without failing", () =>
      Effect.gen(function* () {
        const loader = yield* ProjectFileLoader.ProjectFileLoader;
        const cwd = yield* makeTempDir;
        yield* writeProjectFile(cwd, "t3.json", "{ not json");

        const loaded = yield* loader.load(cwd);

        expect(Option.isNone(loaded)).toBe(true);
      }),
    );

    it.effect("prefers hobotnica.json and reads t3.json when it is absent", () =>
      Effect.gen(function* () {
        const loader = yield* ProjectFileLoader.ProjectFileLoader;
        const cwd = yield* makeTempDir;
        yield* writeProjectFile(cwd, "t3.json", '{ "worktreeSubmodules": "none" }');
        expect(yield* loader.load(cwd)).toEqual(Option.some({ worktreeSubmodules: "none" }));

        yield* writeProjectFile(cwd, "hobotnica.json", '{ "worktreeSubmodules": "top-level" }');
        expect(yield* loader.load(cwd)).toEqual(Option.some({ worktreeSubmodules: "top-level" }));
      }),
    );

    it.effect("reads a committed over-wide each-wake roster as all_settled", () =>
      Effect.gen(function* () {
        const loader = yield* ProjectFileLoader.ProjectFileLoader;
        const cwd = yield* makeTempDir;
        const roster = { id: "wide", name: "Wide", keywords: ["wide"], wakePolicy: "each" };
        yield* writeProjectFile(
          cwd,
          "hobotnica.json",
          JSON.stringify({
            worktreeSubmodules: "none",
            teamRosters: [{ ...roster, seats: [{ id: "seat", count: 21 }] }],
          }),
        );
        expect(yield* loader.load(cwd)).toEqual(
          Option.some({
            worktreeSubmodules: "none",
            teamRosters: [
              { ...roster, wakePolicy: "all_settled", seats: [{ id: "seat", count: 21 }] },
            ],
          }),
        );
      }),
    );

    it.effect("loads verification policy proposals from hobotnica.json", () =>
      Effect.gen(function* () {
        const loader = yield* ProjectFileLoader.ProjectFileLoader;
        const cwd = yield* makeTempDir;
        const content =
          '{"verifyGates":[{"name":"ci","command":"true","requireBefore":["pr_create","pr_merge"],"autoRunOn":["pre_pr"]}]}';
        yield* writeProjectFile(cwd, "t3.json", content);
        expect(yield* loader.load(cwd)).toEqual(Option.some({}));
        yield* writeProjectFile(cwd, "hobotnica.json", content);
        expect(yield* loader.load(cwd)).toEqual(
          Option.some({
            verifyGates: [
              {
                name: "ci",
                command: "true",
                requireBefore: ["pr_create", "pr_merge"],
                autoRunOn: ["pre_pr"],
              },
            ],
          }),
        );
        yield* writeProjectFile(cwd, "hobotnica.json", content.replace("pr_merge", "pr_create"));
        expect(yield* loader.load(cwd)).toEqual(Option.none());
      }),
    );

    it("uses the actual project filename in ProjectFileLoadError.message", () => {
      const error = new ProjectFileLoader.ProjectFileLoadError({
        operation: "decode",
        workspaceRoot: "/repo",
        filePath: "/repo/hobotnica.json",
        cause: new Error("bad json"),
      });
      expect(error.message).toBe("Failed to decode hobotnica.json at /repo/hobotnica.json.");
    });
  });
});
