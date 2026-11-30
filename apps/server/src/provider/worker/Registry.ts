import * as HostProcess from "@hobotnica/shared/HostProcess";
import { resolveSelfInvocation, selfInvocationArgs } from "@hobotnica/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../../config.ts";
import { ProviderProcesses } from "../../process/providerProcesses.ts";
import * as Identity from "./Identity.ts";
import {
  layer as scopeLayer,
  ownsScope,
  scopePrefix,
  WorkerScope,
  WorkerScopeError,
} from "./Scope.ts";
import { ServerSecretStore } from "../../security/ServerSecretStore.ts";

const WorkerRecord = Schema.Struct({
  identity: Schema.Struct({ ...Identity.WorkerIdentity.fields, version: Schema.Int }),
  unit: Schema.NonEmptyString,
  controlGroup: Schema.optionalKey(Schema.NonEmptyString),
  endpoint: Schema.NonEmptyString,
  journalLimits: Schema.optionalKey(
    Schema.Struct({
      maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      maxEvents: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    }),
  ),
  process: Schema.optional(
    Schema.Struct({
      pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
      start: Schema.NonEmptyString,
    }),
  ),
});
const WorkerRecordJson = Schema.fromJsonString(WorkerRecord);
export const decodeRecord = Schema.decodeEffect(WorkerRecordJson);
const encodeRecord = Schema.encodeEffect(WorkerRecordJson);

export type WorkerRecord = typeof WorkerRecord.Type;
const recordPattern = /^worker-([a-f0-9]{16})\.json$/u;
const keyFor = (incarnation: string) => `provider-worker-${incarnation}`;
export const WorkerJournalLimits = Context.Reference<WorkerRecord["journalLimits"]>(
  "hobotnica/provider/worker/Registry/WorkerJournalLimits",
  { defaultValue: () => undefined },
);
const missing = <A, R, B>(effect: Effect.Effect<A, PlatformError.PlatformError, R>, fallback: B) =>
  effect.pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(fallback),
    ),
  );

export class WorkerRegistry extends Context.Service<
  WorkerRegistry,
  Effect.Success<ReturnType<typeof make>>
>()("hobotnica/provider/worker/Registry/WorkerRegistry") {}

const make = Effect.fn("ProviderWorker.Registry.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const enabled = Identity.codexWorkerEnabled(environment.HOBOTNICA_PROVIDER_WORKER_PILOT);
  const uid = yield* HostProcess.UserId;
  const { hasOtherLiveOwner } = yield* ProviderProcesses;
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const scopes = yield* WorkerScope;
  const invocation = yield* resolveSelfInvocation();
  const random = yield* SecureRandom.SecureRandom;
  const trafficReady = yield* Deferred.make<void>();
  const journalLimits = yield* WorkerJournalLimits;
  const launchLock = yield* Semaphore.make(1);
  let discoveryComplete = false;
  const live = new Map<string, WorkerRecord>();
  const fenced = new Set<Identity.WorkerIdentity["providerInstanceId"]>();
  const secrets = yield* ServerSecretStore;
  const directory = path.join(stateDir, "provider-workers");

  const validateDirectory = Effect.fn("ProviderWorker.Registry.validateDirectory")(function* () {
    const info = yield* fs.lstat(directory);
    if (
      info.type !== "Directory" ||
      Option.getOrUndefined(info.uid) !== uid ||
      (info.mode & 0o777) !== 0o700
    ) {
      return yield* new Identity.WorkerIdentityError({ operation: "runtime-dir" });
    }
  });
  const recordPath = (incarnation: string) => path.join(directory, `worker-${incarnation}.json`);
  const launchSecret = (incarnation: string) => path.join(directory, `launch-${incarnation}.bin`);
  const provideFileSystem = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  const writePrivate = (file: string, bytes: Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file, { flag: "wx", mode: 0o600 });
        yield* handle.writeAll(bytes);
        yield* handle.sync;
      }),
    );

  const readProcessStart = Effect.fn("ProviderWorker.Registry.readProcessStart")(function* (
    pid: number,
  ) {
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const started = fields[19];
    if (fields[0] === "Z" || started === undefined || !/^\d+$/u.test(started)) return undefined;
    const boot = (yield* fs.readFileString("/proc/sys/kernel/random/boot_id")).trim();
    return `${boot}:${started}`;
  });

  const recordProcess = Effect.fn("ProviderWorker.Registry.recordProcess")(function* (
    record: WorkerRecord,
    pid: number,
  ) {
    const prefix = scopePrefix(yield* fs.realPath(stateDir));
    const { workerIncarnationId } = record.identity;
    if (
      !ownsScope(prefix, record.unit) ||
      record.unit !== `${prefix}${workerIncarnationId}.scope` ||
      !Number.isSafeInteger(pid) ||
      pid < 2
    )
      return yield* new WorkerScopeError({ operation: "launch", unit: record.unit });
    const start = yield* readProcessStart(pid);
    if (start === undefined)
      return yield* new WorkerScopeError({ operation: "launch", unit: record.unit });
    const updated = { ...record, process: { pid, start } };
    const location = recordPath(workerIncarnationId);
    const temporary = `${location}.started`;
    const encoded = yield* encodeRecord(updated);
    yield* validateDirectory();
    yield* fs.lstat(location);
    yield* writePrivate(temporary, Buffer.from(encoded));
    yield* fs
      .rename(temporary, location)
      .pipe(Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore)));
    return updated;
  });

  const fence = Effect.fn("ProviderWorker.Registry.fence")(function* (input: {
    readonly unit: string;
    readonly incarnation: string;
    readonly endpoint?: string;
    readonly controlGroup?: string;
  }) {
    // Invalidate a launch that systemd has not registered yet before checking scope emptiness.
    yield* missing(fs.remove(launchSecret(input.incarnation)), undefined);
    yield* scopes.fence(input.unit, input.controlGroup);
    if (input.endpoint !== undefined)
      yield* provideFileSystem(Identity.unlinkWorkerSocket(input.endpoint));
    yield* secrets.remove(keyFor(input.incarnation));
    yield* missing(fs.remove(recordPath(input.incarnation)), undefined);
    yield* missing(fs.remove(`${recordPath(input.incarnation)}.started`), undefined);
    const journal = path.join(directory, `journal-${input.incarnation}`);
    const info = yield* missing(fs.lstat(journal), undefined);
    if (
      info?.type === "Directory" &&
      Option.getOrUndefined(info.uid) === uid &&
      (info.mode & 0o777) === 0o700
    ) {
      yield* fs.remove(journal, { recursive: true });
    }
  });

  const fenceLeftovers = (
    adopt?: (record: WorkerRecord, secret: Uint8Array) => Effect.Effect<boolean>,
  ) =>
    launchLock.withPermit(
      Effect.gen(function* () {
        discoveryComplete = false;
        if (platform !== "linux") return;
        const prefix = scopePrefix(yield* fs.realPath(stateDir));
        const entries = yield* missing(fs.readDirectory(directory), []);
        if (entries.length > 0) yield* validateDirectory();
        const candidates = new Map<string, WorkerRecord>();
        for (const name of entries) {
          const incarnation = recordPattern.exec(name)?.[1];
          if (incarnation === undefined) continue;
          const file = recordPath(incarnation);
          const info = yield* fs.lstat(file);
          if (
            info.type !== "File" ||
            Option.getOrUndefined(info.uid) !== uid ||
            (info.mode & 0o777) !== 0o600
          ) {
            return yield* new Identity.WorkerIdentityError({ operation: "secret" });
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
          !enabled &&
          candidates.size === 0 &&
          environment.XDG_RUNTIME_DIR === undefined &&
          environment.DBUS_SESSION_BUS_ADDRESS === undefined
        )
          return;
        const discovered = yield* scopes.list(prefix).pipe(
          Effect.catchTags({
            WorkerScopeError: (error) =>
              !enabled && candidates.size === 0 ? Effect.succeed([]) : Effect.fail(error),
          }),
        );
        const discoveredUnits = new Set(discovered);
        for (const unit of new Set([...candidates.keys(), ...discoveredUnits])) {
          if (!ownsScope(prefix, unit)) continue;
          if (hasOtherLiveOwner) return yield* new WorkerScopeError({ operation: "fence", unit });
          const incarnation = unit.slice(prefix.length, -".scope".length);
          const record = candidates.get(unit);
          if (record !== undefined) live.set(record.identity.providerInstanceId, record);
          let endpoint: string | undefined;
          if (record !== undefined && environment.XDG_RUNTIME_DIR !== undefined) {
            const runtime = yield* provideFileSystem(
              Identity.socketDirectory(environment.XDG_RUNTIME_DIR),
            ).pipe(Effect.option);
            if (Option.isSome(runtime)) {
              const expected = yield* provideFileSystem(
                Identity.workerSocketPath(runtime.value, incarnation),
              );
              if (expected === record.endpoint) endpoint = expected;
            }
          }
          if (
            enabled &&
            adopt !== undefined &&
            record?.identity.version === Identity.protocolVersion &&
            record.process !== undefined &&
            endpoint !== undefined &&
            discoveredUnits.has(unit) &&
            (yield* readProcessStart(record.process.pid).pipe(
              Effect.orElseSucceed(() => undefined),
            )) === record.process.start
          ) {
            const secret = yield* secrets.get(keyFor(incarnation));
            if (Option.isSome(secret) && (yield* adopt(record, secret.value))) {
              continue;
            }
          }
          yield* fence({
            unit,
            incarnation,
            ...(endpoint === undefined ? {} : { endpoint }),
            ...(record?.controlGroup === undefined ? {} : { controlGroup: record.controlGroup }),
          });
          if (record !== undefined) fenced.add(record.identity.providerInstanceId);
          if (record !== undefined && live.get(record.identity.providerInstanceId)?.unit === unit) {
            live.delete(record.identity.providerInstanceId);
          }
        }
        discoveryComplete = true;
      }).pipe(Effect.withSpan("ProviderWorker.Registry.fenceLeftovers")),
    );

  const prepareLaunch = Effect.fn("ProviderWorker.Registry.prepareLaunch")(function* (
    providerInstanceId: Identity.WorkerIdentity["providerInstanceId"],
    testRuntimeDir?: string,
  ) {
    if (!enabled || platform !== "linux" || hasOtherLiveOwner) {
      return yield* new WorkerScopeError({ operation: "launch", unit: "" });
    }
    const hobotnicaHome = yield* fs.realPath(baseDir);
    const canonicalStateDir = yield* fs.realPath(stateDir);
    const runtime = yield* provideFileSystem(
      Identity.socketDirectory(testRuntimeDir ?? environment.XDG_RUNTIME_DIR),
    );
    const incarnation = Buffer.from(yield* random.randomBytes(8)).toString("hex");
    const endpoint = yield* provideFileSystem(Identity.workerSocketPath(runtime, incarnation));
    const identity = {
      version: Identity.protocolVersion,
      hobotnicaHome,
      providerInstanceId,
      workerIncarnationId: incarnation,
    } satisfies Identity.WorkerIdentity;
    const unit = `${scopePrefix(canonicalStateDir)}${incarnation}.scope`;
    const controlGroup = yield* scopes.expectedControlGroup(unit);
    const record = {
      identity,
      endpoint,
      ...(journalLimits === undefined ? {} : { journalLimits }),
      unit,
      controlGroup,
    };
    yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );
    yield* validateDirectory();
    yield* writePrivate(recordPath(incarnation), Buffer.from(yield* encodeRecord(record)));
    const secret = yield* secrets.getOrCreateRandom(keyFor(incarnation), 32);
    yield* writePrivate(launchSecret(incarnation), secret);
    return {
      record,
      recordPath: recordPath(incarnation),
      launchSecret: launchSecret(incarnation),
      secret,
    };
  });

  const stop = Effect.fn("ProviderWorker.Registry.stop")(function* (record: WorkerRecord) {
    const prefix = scopePrefix(yield* fs.realPath(stateDir));
    const { workerIncarnationId } = record.identity;
    if (
      !ownsScope(prefix, record.unit) ||
      record.unit !== `${prefix}${workerIncarnationId}.scope`
    ) {
      return yield* new WorkerScopeError({ operation: "fence", unit: record.unit });
    }
    const runtime = yield* provideFileSystem(
      Identity.socketDirectory(environment.XDG_RUNTIME_DIR),
    ).pipe(Effect.option);
    const endpoint = Option.isSome(runtime)
      ? yield* provideFileSystem(Identity.workerSocketPath(runtime.value, workerIncarnationId))
      : undefined;
    yield* fence({
      unit: record.unit,
      incarnation: workerIncarnationId,
      ...(record.controlGroup === undefined ? {} : { controlGroup: record.controlGroup }),
      ...(endpoint !== undefined && endpoint === record.endpoint ? { endpoint } : {}),
    });
    if (live.get(record.identity.providerInstanceId)?.unit === record.unit) {
      live.delete(record.identity.providerInstanceId);
    }
  });

  const launch = Effect.fn("ProviderWorker.Registry.launch")(function* (
    instanceId: Identity.WorkerIdentity["providerInstanceId"],
  ) {
    if (!discoveryComplete) return yield* new WorkerScopeError({ operation: "list", unit: "" });
    const active = live.get(instanceId);
    if (active !== undefined)
      return yield* new WorkerScopeError({ operation: "fence", unit: active.unit });
    const prepared = yield* prepareLaunch(instanceId);
    live.set(instanceId, prepared.record);
    yield* scopes
      .launch({
        unit: prepared.record.unit,
        command: invocation.command,
        args: selfInvocationArgs(invocation, [
          "__provider-worker",
          prepared.recordPath,
          prepared.launchSecret,
        ]),
        cwd: baseDir,
      })
      .pipe(Effect.onError(() => stop(prepared.record).pipe(Effect.ignore)));
    return prepared;
  }, launchLock.withPermit);

  return {
    enabled,
    fenceLeftovers,
    prepareLaunch,
    recordProcess,
    launch,
    stop,
    random,
    trafficReady,
    fencedInstances: Effect.sync(() => new Set(fenced)),
  };
});

export const layerWithScope = Layer.effect(WorkerRegistry, make());
export const layer = layerWithScope.pipe(Layer.provide(scopeLayer));
