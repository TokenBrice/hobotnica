// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem does not expose O_NOFOLLOW.
import * as NodeFS from "node:fs";

import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { assertNotStockT3Home } from "@hobotnica/shared/devHome";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { routineSpan } from "@hobotnica/shared/observability";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreNameError extends Schema.TaggedError<SecretStoreNameError>()(
  "SecretStoreNameError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Refused ${this.resource}: a secret name cannot contain a path separator.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreNameError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("hobotnica/security/ServerSecretStore") {}

const assertDirectSecretsDirectory = Effect.fnUntraced(function* (
  directory: string,
  options: { readonly allowMissing: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem
    .lstat(directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  if (info === undefined) {
    if (options.allowMissing) return false;
    return yield* new SecretStoreSecureError({
      resource: `secrets directory ${directory}`,
      cause: new Error("Secrets directory does not exist."),
    });
  }
  if (info.type !== "Directory") {
    return yield* new SecretStoreSecureError({
      resource: `secrets directory ${directory}`,
      cause: new Error(`Expected secrets directory to be a real directory, got ${info.type}.`),
    });
  }
  return true;
});

// Run under the server ownership lock, before starting any request-secret writers.
export const recoverRequestTemps = Effect.fn("ServerSecretStore.recoverRequestTemps")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* assertNotStockT3Home(directory);
  if (!(yield* assertDirectSecretsDirectory(directory, { allowMissing: true }))) return;
  for (const file of yield* fileSystem.readDirectory(directory)) {
    if (
      /^secret-request-[0-9a-f]{32}\.bin\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/.test(
        file,
      )
    ) {
      yield* fileSystem.remove(path.join(directory, file), { force: true });
    }
  }
});

// Some names carry text from outside the server; one with a separator would leave the directory.
const checkSecretName = (name: string): Effect.Effect<string, SecretStoreNameError> =>
  /[/\\\0]/.test(name)
    ? Effect.fail(new SecretStoreNameError({ resource: `secret ${JSON.stringify(name)}` }))
    : Effect.succeed(name);

/** @public */
export const makeAt = Effect.fn("ServerSecretStore.makeAt")(function* (secretsDir: string) {
  const crypto = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* assertNotStockT3Home(secretsDir);
  yield* assertDirectSecretsDirectory(secretsDir, { allowMissing: true });
  yield* fileSystem.makeDirectory(secretsDir, { recursive: true });
  yield* assertDirectSecretsDirectory(secretsDir, { allowMissing: false });
  yield* fileSystem.chmod(secretsDir, 0o700).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreSecureError({
          resource: `secrets directory ${secretsDir}`,
          cause,
        }),
    ),
  );

  const resolveSecretPath = (name: string) =>
    Effect.map(checkSecretName(name), (checked) => path.join(secretsDir, `${checked}.bin`));
  const emptySecretRepair = yield* Semaphore.make(1);
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.readFile(secretPath).pipe(
          Effect.map((bytes) => Option.some(Uint8Array.from(bytes))),
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeedNone
              : Effect.fail(
                  new SecretStoreReadError({
                    resource: `secret ${name}`,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.get", { attributes: routineSpan }),
    );

  const set: ServerSecretStore["Service"]["set"] = (name, value) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) => setAt(name, secretPath, value)),
      Effect.withSpan("ServerSecretStore.set"),
    );

  const setAt = (name: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: `secret ${name}`,
            cause,
          }),
      ),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.rename(tempPath, secretPath).pipe(Effect.uninterruptible);
        }).pipe(
          Effect.onError(() => fileSystem.remove(tempPath).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new SecretStorePersistError({
                resource: `secret ${name}`,
                cause,
              }),
          ),
        );
      }),
    );

  // `link` publishes the fully written temp file under the final name, or fails with
  // AlreadyExists, so a concurrent reader never observes a partially written secret.
  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    resolveSecretPath(name).pipe(Effect.flatMap((secretPath) => createAt(name, secretPath, value)));

  const createAt = (name: string, secretPath: string, value: Uint8Array) =>
    crypto.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new SecretStoreTemporaryPathError({
            resource: `secret ${name}`,
            cause,
          }),
      ),
      Effect.flatMap((uuid) => {
        const tempPath = `${secretPath}.${uuid}.tmp`;
        return Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(value);
              yield* file.sync;
            }),
          );
          yield* fileSystem.chmod(tempPath, 0o600);
          yield* fileSystem.link(tempPath, secretPath).pipe(Effect.uninterruptible);
        }).pipe(
          Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)),
          Effect.mapError(
            (cause) =>
              new SecretStorePersistError({
                resource: `secret ${name}`,
                cause,
              }),
          ),
        );
      }),
    );

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      // Older builds could persist a 0-byte secret, which is never a usable key. Re-read under
      // the permit, and keep it until an interrupted removal settles, so a caller that saw the
      // empty file cannot remove a key another caller created.
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    resolveSecretPath(name).pipe(
      Effect.flatMap((secretPath) =>
        fileSystem.remove(secretPath).pipe(
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : Effect.fail(
                  new SecretStoreRemoveError({
                    resource: `secret ${name}`,
                    cause,
                  }),
                ),
          ),
        ),
      ),
      Effect.withSpan("ServerSecretStore.remove"),
    );

  return ServerSecretStore.of({
    directory: secretsDir,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

const readExistingSecretFile = async (
  secretPath: string,
  bytes: number,
  uid: number | undefined,
): Promise<Uint8Array> => {
  // Windows lacks O_NOFOLLOW, and lstat names the problem better than ELOOP does.
  if (!(await NodeFS.promises.lstat(secretPath)).isFile()) throw new Error("not a regular file");
  const file = await NodeFS.promises.open(
    secretPath,
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    if (uid !== undefined && stat.uid !== uid) throw new Error("not owned by the current user");
    if (uid !== undefined && (stat.mode & 0o077) !== 0) {
      throw new Error("accessible to other users");
    }
    // One spare byte shows a file that grew after the stat.
    const buffer = new Uint8Array(bytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== bytes) throw new Error(`not exactly ${bytes} bytes long`);
    return buffer.slice(0, bytes);
  } finally {
    await file.close();
  }
};

/**
 * A store for clients of a running server. It reads secrets the server already created and never
 * changes the disk: a secret made here would differ from the one the server holds in memory.
 */
export const makeReadOnlyAt = Effect.fn("ServerSecretStore.makeReadOnlyAt")(function* (
  secretsDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  const readOnly = () => Effect.die(new Error("This secret store only reads existing secrets."));

  return ServerSecretStore.of({
    directory: secretsDir,
    get: readOnly,
    set: readOnly,
    create: readOnly,
    remove: readOnly,
    getOrCreateRandom: Effect.fn("ServerSecretStore.readExisting")(function* (name, bytes) {
      const secretPath = path.join(secretsDir, `${yield* checkSecretName(name)}.bin`);
      const readError = (reason: string, cause: unknown) =>
        new SecretStoreReadError({ resource: `${secretPath} (${reason})`, cause });
      yield* assertNotStockT3Home(secretsDir).pipe(
        Effect.andThen(assertDirectSecretsDirectory(secretsDir, { allowMissing: true })),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError((cause) => readError("unsafe secrets directory", cause)),
      );
      return yield* Effect.tryPromise({
        try: () => readExistingSecretFile(secretPath, bytes, uid),
        catch: (cause) =>
          Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"
            ? readError("missing", cause)
            : readError(cause instanceof Error ? cause.message : "unreadable", cause),
      });
    }),
  });
});

/** @public */
export const make = Effect.flatMap(ServerConfig.ServerConfig, (config) =>
  makeAt(config.secretsDir),
);
export const layer = Layer.effect(ServerSecretStore, make);
