// @effect-diagnostics nodeBuiltinImport:off -- The fixture uses IPC to hand process creation to the fake scope owner.
import * as NodeProcess from "node:process";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Config from "../../../config.ts";
import { WorkerScope } from "../Scope.ts";
import { controllerLayers, nodeLayers, startRun } from "./controllerLayers.ts";

const ipc =
  (NodeProcess as typeof NodeProcess & { readonly default?: typeof NodeProcess }).default ??
  NodeProcess;
const decodeArgs = Schema.decodeUnknownEffect(Schema.Tuple([Schema.String]));
const scopeController = WorkerScope.of({
  expectedControlGroup: (unit) => Effect.succeed(`/app.slice/${unit}`),
  list: () => Effect.succeed([]),
  launch: (input) =>
    Effect.sync(() => {
      ipc.send?.({ type: "launch", ...input });
    }),
  fence: (unit) =>
    Effect.sync(() => {
      ipc.send?.({ type: "fence", unit });
    }),
});
ipc.on("message", () => {});
const program = Effect.gen(function* () {
  const [baseDir] = yield* decodeArgs((yield* HostProcess.Arguments).slice(2));
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const configLayer = Config.layerTest(baseDir, baseDir);
  return yield* Effect.gen(function* () {
    const config = yield* Config.ServerConfig;
    return yield* startRun(baseDir).pipe(
      Effect.tap((run) =>
        Effect.sync(() => {
          ipc.send?.({ type: "ready", runId: run.id });
        }),
      ),
      Effect.andThen(Effect.never),
      Effect.provide(
        controllerLayers({
          config,
          fakeCodex: path.join(baseDir, "fake-codex.mjs"),
          codexHome: path.join(baseDir, "codex-home"),
          scopeController,
        }),
      ),
      Effect.provideService(HostProcess.Arguments, [
        node,
        path.join(import.meta.dirname, "../../../bin.ts"),
      ]),
    );
  }).pipe(Effect.provide(configLayer));
});

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(nodeLayers)));
