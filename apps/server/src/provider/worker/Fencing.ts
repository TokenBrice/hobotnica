import { ProviderInstanceId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";
import { ProviderProcesses } from "../../process/providerProcesses.ts";
import { ServerSecretStore } from "../../security/ServerSecretStore.ts";
import {
  layer as scopeLayer,
  ownsScope,
  scopePrefix,
  WorkerScope,
  WorkerScopeError,
} from "./Scope.ts";

/**
 * v0.2.9 no longer launches or adopts Codex provider workers. Startup still stops any worker
 * scope a v0.2.8 server left running, before provider runtime recovery, until v0.2.10.
 */

export class WorkerFenceError extends Schema.TaggedError<WorkerFenceError>()("WorkerFenceError", {
  operation: Schema.Literals(["state-dir", "record"]),
}) {
  override get message() {
    return `Unsafe provider worker ${this.operation}.`;
  }
}

/** Provider instances whose leftover worker scope startup stopped; recovery does not retry their runs. */
export const FencedWorkerInstances = Context.Reference<ReadonlySet<ProviderInstanceId>>(
  "hobotnica/provider/worker/AdoptedWork/FencedWorkerInstances",
  { defaultValue: () => new Set() },
);

const Incarnation = Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/u));
const isIncarnation = Schema.is(Incarnation);
const WorkerRecord = Schema.Struct({
  identity: Schema.Struct({
    providerInstanceId: ProviderInstanceId,
    workerIncarnationId: Incarnation,
  }),
  unit: Schema.NonEmptyString,
  controlGroup: Schema.optionalKey(Schema.NonEmptyString),
  endpoint: Schema.NonEmptyString,
});
const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(WorkerRecord));
const recordPattern = /^worker-([a-f0-9]{16})\.json$/u;
const MAX_SOCKET_BYTES = 100;
// Durable state the v0.2.8 pilot kept for its workers' MCP credentials and tool-call claims.
const LEGACY_MCP_CREDENTIALS = "codex-worker-mcp-credentials-v1";
const LEGACY_MCP_CLAIM_PREFIX = "worker-mcp-call-";

const missing = <A, R, B>(effect: Effect.Effect<A, PlatformError.PlatformError, R>, fallback: B) =>
  effect.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(fallback),
    ),
  );

export class WorkerFencing extends Context.Service<
  WorkerFencing,
  Effect.Success<ReturnType<typeof make>>
>()("hobotnica/provider/worker/Fencing/WorkerFencing") {}

const make = Effect.fn("ProviderWorker.Fencing.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  const { hasOtherLiveOwner } = yield* ProviderProcesses;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const scopes = yield* WorkerScope;
  const secrets = yield* ServerSecretStore;
  const directory = path.join(stateDir, "provider-workers");
  const recordPath = (incarnation: string) => path.join(directory, `worker-${incarnation}.json`);

  const owned = (info: FileSystem.File.Info) =>
    uid !== undefined && Option.getOrUndefined(info.uid) === uid;
  const ownedWith = (
    info: FileSystem.File.Info,
    type: FileSystem.File.Info["type"],
    mode: number,
  ) => info.type === type && owned(info) && (info.mode & 0o777) === mode;

  const validateDirectory = Effect.fn("ProviderWorker.Fencing.validateDirectory")(function* () {
    if (!ownedWith(yield* fs.lstat(directory), "Directory", 0o700)) {
      return yield* new WorkerFenceError({ operation: "state-dir" });
    }
  });

  // Never creates directories: a socket is unlinked only from an existing private runtime tree.
  const recordedSocket = Effect.fn("ProviderWorker.Fencing.recordedSocket")(function* (
    runtimeDir: string,
    incarnation: string,
    recorded: string,
  ) {
    if (uid === undefined || !path.isAbsolute(runtimeDir)) return undefined;
    const root = yield* fs.realPath(runtimeDir);
    if (root !== path.normalize(runtimeDir) || root === "/tmp" || root.startsWith("/tmp/")) {
      return undefined;
    }
    const workers = path.join(root, "hobotnica", "workers");
    for (const entry of [root, path.join(root, "hobotnica"), workers]) {
      if (!ownedWith(yield* fs.lstat(entry), "Directory", 0o700)) return undefined;
    }
    const endpoint = path.join(workers, `${incarnation}.sock`);
    return isIncarnation(incarnation) &&
      Buffer.byteLength(endpoint) <= MAX_SOCKET_BYTES &&
      endpoint === recorded
      ? endpoint
      : undefined;
  });

  const unlinkSocket = Effect.fn("ProviderWorker.Fencing.unlinkSocket")(function* (
    endpoint: string,
  ) {
    const info = yield* missing(fs.lstat(endpoint), undefined);
    if (info === undefined || info.type !== "Socket" || !owned(info)) return;
    yield* fs.remove(endpoint);
  });

  const fence = Effect.fn("ProviderWorker.Fencing.fence")(function* (input: {
    readonly unit: string;
    readonly incarnation: string;
    readonly endpoint?: string;
    readonly controlGroup?: string;
  }) {
    // Invalidate a launch that systemd has not registered yet before checking scope emptiness.
    yield* missing(fs.remove(path.join(directory, `launch-${input.incarnation}.bin`)), undefined);
    yield* scopes.fence(input.unit, input.controlGroup);
    if (input.endpoint !== undefined) yield* unlinkSocket(input.endpoint);
    yield* secrets.remove(`provider-worker-${input.incarnation}`);
  });

  const forget = Effect.fn("ProviderWorker.Fencing.forget")(function* (incarnation: string) {
    yield* missing(fs.remove(recordPath(incarnation)), undefined);
    yield* missing(fs.remove(`${recordPath(incarnation)}.started`), undefined);
    const journal = path.join(directory, `journal-${incarnation}`);
    const info = yield* missing(fs.lstat(journal), undefined);
    if (info !== undefined && ownedWith(info, "Directory", 0o700)) {
      yield* fs.remove(journal, { recursive: true });
    }
  });

  const discardLegacyMcpState = Effect.gen(function* () {
    yield* secrets.remove(LEGACY_MCP_CREDENTIALS);
    yield* secrets.removeByPrefix?.(LEGACY_MCP_CLAIM_PREFIX) ?? Effect.void;
  }).pipe(Effect.ignore({ log: true }));

  /**
   * Stops every leftover worker scope this state directory owns and returns their instances.
   * Their records stay on disk until `acknowledge` runs, after recovery commits, so a failed
   * startup still knows on the next boot which instances it fenced.
   */
  const fenceLeftovers = Effect.gen(function* () {
    yield* discardLegacyMcpState;
    const fenced = new Set<ProviderInstanceId>();
    const recorded: Array<string> = [];
    const result = () => ({
      instances: fenced as ReadonlySet<ProviderInstanceId>,
      acknowledge: Effect.forEach(recorded, forget, { discard: true }).pipe(
        Effect.withSpan("ProviderWorker.Fencing.acknowledge"),
      ),
    });
    if (platform !== "linux") return result();
    const prefix = scopePrefix(yield* fs.realPath(stateDir));
    const entries = yield* missing(fs.readDirectory(directory), []);
    if (entries.length > 0) yield* validateDirectory();
    const candidates = new Map<string, typeof WorkerRecord.Type>();
    for (const name of entries) {
      const incarnation = recordPattern.exec(name)?.[1];
      if (incarnation === undefined) continue;
      const file = recordPath(incarnation);
      if (!ownedWith(yield* fs.lstat(file), "File", 0o600)) {
        return yield* new WorkerFenceError({ operation: "record" });
      }
      const record = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeRecord));
      if (
        record.identity.workerIncarnationId !== incarnation ||
        record.unit !== `${prefix}${incarnation}.scope`
      ) {
        return yield* new WorkerScopeError({ operation: "fence", unit: record.unit });
      }
      candidates.set(record.unit, record);
    }
    if (
      candidates.size === 0 &&
      environment.XDG_RUNTIME_DIR === undefined &&
      environment.DBUS_SESSION_BUS_ADDRESS === undefined
    )
      return result();
    // Without a recorded worker, an unreachable user manager cannot be hiding one of ours.
    const discovered = yield* scopes.list(prefix).pipe(
      Effect.catchTags({
        WorkerScopeError: (error) =>
          candidates.size === 0 ? Effect.succeed([]) : Effect.fail(error),
      }),
    );
    for (const unit of new Set([...candidates.keys(), ...discovered])) {
      if (!ownsScope(prefix, unit)) continue;
      if (hasOtherLiveOwner) return yield* new WorkerScopeError({ operation: "fence", unit });
      const incarnation = unit.slice(prefix.length, -".scope".length);
      const record = candidates.get(unit);
      const endpoint =
        record === undefined || environment.XDG_RUNTIME_DIR === undefined
          ? undefined
          : yield* recordedSocket(environment.XDG_RUNTIME_DIR, incarnation, record.endpoint).pipe(
              Effect.orElseSucceed(() => undefined),
            );
      yield* fence({
        unit,
        incarnation,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(record?.controlGroup === undefined ? {} : { controlGroup: record.controlGroup }),
      });
      if (record === undefined) {
        yield* forget(incarnation);
      } else {
        fenced.add(record.identity.providerInstanceId);
        recorded.push(incarnation);
      }
    }
    return result();
  }).pipe(Effect.withSpan("ProviderWorker.Fencing.fenceLeftovers"));

  return { fenceLeftovers };
});

export const layerWithScope = Layer.effect(WorkerFencing, make());
export const layer = layerWithScope.pipe(Layer.provide(scopeLayer));
