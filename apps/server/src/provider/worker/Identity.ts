// @effect-diagnostics nodeBuiltinImport:off -- Mutual authentication uses HMAC and constant-time proof comparison.
import * as NodeCrypto from "node:crypto";
import { ProviderInstanceId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const protocolVersion = 2;
const MAX_SOCKET_BYTES = 100;
const hex = (length: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[a-f0-9]{${length}}$`, "u")));
export const Nonce = hex(64);
export const Incarnation = hex(16);
const isIncarnation = Schema.is(Incarnation);

export const WorkerIdentity = Schema.Struct({
  version: Schema.Literal(protocolVersion),
  hobotnicaHome: Schema.NonEmptyString,
  providerInstanceId: ProviderInstanceId,
  workerIncarnationId: Incarnation,
});
export type WorkerIdentity = typeof WorkerIdentity.Type;

export class WorkerIdentityError extends Schema.TaggedError<WorkerIdentityError>()(
  "WorkerIdentityError",
  { operation: Schema.Literals(["runtime-dir", "socket", "secret"]) },
) {
  override get message() {
    return `Unsafe provider worker ${this.operation}.`;
  }
}

export const codexWorkerEnabled = (value: string | undefined) =>
  value?.split(",").some((part) => part.trim() === "codex") === true;

export const authenticate = (
  secret: Uint8Array,
  peer: "server" | "worker",
  identity: WorkerIdentity,
  serverNonce: string,
  workerNonce: string,
) =>
  NodeCrypto.createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "hobotnica-provider-worker",
        identity.version,
        identity.hobotnicaHome,
        identity.providerInstanceId,
        identity.workerIncarnationId,
        peer,
        serverNonce,
        workerNonce,
      ]),
    )
    .digest("hex");

export const proofMatches = (actual: string, expected: string) =>
  /^[a-f0-9]{64}$/u.test(actual) &&
  NodeCrypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));

export const socketDirectory = Effect.fn("ProviderWorker.socketDirectory")(function* (
  runtimeDir: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  const invalid = new WorkerIdentityError({ operation: "runtime-dir" });
  if (runtimeDir === undefined || uid === undefined || !path.isAbsolute(runtimeDir))
    return yield* invalid;
  const root = yield* fs.realPath(runtimeDir);
  if (root !== path.normalize(runtimeDir) || root === "/tmp" || root.startsWith("/tmp/")) {
    return yield* invalid;
  }

  const app = path.join(root, "hobotnica");
  const workers = path.join(app, "workers");
  for (const directory of [root, app, workers]) {
    if (directory !== root) {
      yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
    }
    const info = yield* fs.lstat(directory);
    if (
      info.type !== "Directory" ||
      Option.getOrUndefined(info.uid) !== uid ||
      (info.mode & 0o777) !== 0o700
    )
      return yield* invalid;
  }
  return workers;
});

export const workerSocketPath = Effect.fn("ProviderWorker.socketPath")(function* (
  directory: string,
  incarnation: string,
) {
  const path = yield* Path.Path;
  const endpoint = path.join(directory, `${incarnation}.sock`);
  if (!isIncarnation(incarnation) || Buffer.byteLength(endpoint) > MAX_SOCKET_BYTES) {
    return yield* new WorkerIdentityError({ operation: "socket" });
  }
  return endpoint;
});

export const unlinkWorkerSocket = Effect.fn("ProviderWorker.unlinkSocket")(function* (
  endpoint: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const uid = yield* HostProcess.UserId;
  const info = yield* fs.lstat(endpoint).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );
  if (Option.isNone(info)) return;
  if (
    info.value.type !== "Socket" ||
    uid === undefined ||
    Option.getOrUndefined(info.value.uid) !== uid
  ) {
    return yield* new WorkerIdentityError({ operation: "socket" });
  }
  yield* fs.remove(endpoint);
});

export const readLaunchSecret = Effect.fn("ProviderWorker.readLaunchSecret")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const uid = yield* HostProcess.UserId;
  const stat = yield* fs.lstat(file);
  if (
    stat.type !== "File" ||
    uid === undefined ||
    Option.getOrUndefined(stat.uid) !== uid ||
    Option.getOrUndefined(stat.nlink) !== 1n ||
    stat.size !== 32n ||
    (stat.mode & 0o777) !== 0o600
  )
    return yield* new WorkerIdentityError({ operation: "secret" });
  const secret = yield* fs.readFile(file);
  yield* fs.remove(file);
  if (secret.byteLength !== 32) return yield* new WorkerIdentityError({ operation: "secret" });
  return secret;
});
