import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Layer, Stream } from "effect";
import * as Console from "effect/Console";
import * as Stdio from "effect/Stdio";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { runProviderWorkerHost } from "../Host.ts";
import { WorkerIdentity } from "../Identity.ts";

const decodeArgs = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.fromJsonString(WorkerIdentity),
  ]),
);

const program = Effect.gen(function* () {
  const args = yield* HostProcess.Arguments;
  const [runtimeDir, endpoint, launchPath, journalDirectory, writesFile, identity] =
    yield* decodeArgs(args.slice(2));
  const node = yield* HostProcess.ExecutablePath;
  const fs = yield* FileSystem.FileSystem;
  const stdin = (yield* Stdio.Stdio).stdin;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const approval = stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((text) => ({ type: "approval", text, runOrdinal: 7 })),
  );
  yield* runProviderWorkerHost({
    endpoint,
    runtimeDir,
    identity,
    launchSecret: launchPath,
    journalDirectory,
    ready: Console.log("ready"),
    redactedValues: [],
    open: Effect.gen(function* () {
      const envInherited = yield* spawner.string(
        ChildProcess.make(node, [
          "-e",
          `
        const values = Object.values(process.env);
        process.stdout.write(String(values.some(value => value.includes("1717171717171717171717171717171717171717171717171717171717171717"))));
      `,
        ]),
      );
      return {
        events: Stream.concat(Stream.succeed({ type: "environment", envInherited }), approval),
        respond: (requestId: string) =>
          fs.writeFileString(writesFile, `${requestId}\n`, { flag: "a", mode: 0o600 }),
      };
    }),
  });
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
