// @effect-diagnostics nodeBuiltinImport:off -- Vitest global setup and its in-worker fallback run outside server Effect services.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as References from "effect/References";
import * as Semaphore from "effect/Semaphore";
import * as Client from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";

export const SQLITE_TEMPLATE_PATH_PROVIDE_KEY = "hobotnicaSqliteTemplatePath";

declare module "vite-plus/test" {
  export interface ProvidedContext {
    [SQLITE_TEMPLATE_PATH_PROVIDE_KEY]: string;
  }
}

export interface SqliteTemplateGlobalSetupProject {
  readonly provide: (key: string, value: unknown) => void;
}

// node:sqlite supplies errcode; classifySqliteError expects errno.
const withErrno = (cause: unknown) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return cause;
};

const setupSqlError = (cause: unknown) =>
  new SqlError({
    reason: classifySqliteError(withErrno(cause), {
      message: "Failed to execute SQLite template setup statement",
      operation: "execute",
    }),
  });

const makeSetupConnection = (db: NodeSqlite.DatabaseSync): Connection => {
  const run = (
    sql: string,
    params: ReadonlyArray<unknown>,
    mode: "rows" | "raw" | "values",
  ): Effect.Effect<ReadonlyArray<any>, SqlError> =>
    Effect.try({
      try: () => {
        const statement = db.prepare(sql);
        // The SQLite compiler only emits values node:sqlite can bind.
        const bindings = params as ReadonlyArray<NodeSqlite.SQLInputValue>;
        if (statement.columns().length === 0) {
          if (mode === "raw") return [statement.run(...bindings)];
          statement.run(...bindings);
          return [];
        }
        if (mode === "values") statement.setReturnArrays(true);
        return statement.all(...bindings);
      },
      catch: setupSqlError,
    });
  const transform = (
    effect: Effect.Effect<ReadonlyArray<any>, SqlError>,
    rowTransform: ((rows: ReadonlyArray<any>) => ReadonlyArray<any>) | undefined,
  ) => (rowTransform === undefined ? effect : Effect.map(effect, rowTransform));
  const values = (
    sql: string,
    params: ReadonlyArray<unknown>,
  ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError> =>
    run(sql, params, "values").pipe(
      Effect.map((rows) =>
        rows.map((row) => (Array.isArray(row) ? row : Object.values(row as object))),
      ),
    );
  return {
    execute(sql, params, rowTransform) {
      return transform(run(sql, params, "rows"), rowTransform);
    },
    executeRaw(sql, params) {
      return run(sql, params, "raw");
    },
    executeValues(sql, params) {
      return values(sql, params);
    },
    executeValuesUnprepared(sql, params) {
      return values(sql, params);
    },
    executeUnprepared(sql, params, rowTransform) {
      return transform(run(sql, params, "rows"), rowTransform);
    },
    executeStream() {
      return Stream.die(new Error("SQLite template setup does not stream results"));
    },
  };
};

const makeSetupClient = Effect.fn("makeSqliteTemplateSetupClient")(function* (
  db: NodeSqlite.DatabaseSync,
) {
  const connection = makeSetupConnection(db);
  const semaphore = yield* Semaphore.make(1);
  const acquired = Client.makeSqliteAcquirers({
    connection: Effect.succeed(connection),
    semaphore,
  });
  return yield* Client.make({
    driver: "node:sqlite",
    acquirer: acquired.acquirer,
    borrower: acquired.borrower,
    compiler: Statement.makeCompilerSqlite(),
    transactionAcquirer: acquired.transactionAcquirer,
    onCommitFailure: acquired.onCommitFailure,
    isTransaction: acquired.isTransaction,
    beginTransaction: "BEGIN IMMEDIATE",
    spanAttributes: [],
  });
});

export const buildSqliteTemplateBytes = Effect.scoped(
  Effect.gen(function* () {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    yield* Layer.build(
      SqlitePersistence.layerSetup.pipe(
        Layer.provideMerge(
          Layer.effect(Client.SqlClient, makeSetupClient(db)).pipe(Layer.provide(Reactivity.layer)),
        ),
      ),
    );
    return db.serialize();
  }).pipe(Effect.provideService(References.MinimumLogLevel, "Error")),
);

const activeDirectories = new Set<string>();

export async function setup(project: SqliteTemplateGlobalSetupProject): Promise<void> {
  const bytes = await Effect.runPromise(buildSqliteTemplateBytes);
  const directory = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "hobotnica-sqlite-template-"),
  );
  const templatePath = NodePath.join(directory, "template.sqlite");
  try {
    await NodeFSP.writeFile(templatePath, bytes);
    project.provide(SQLITE_TEMPLATE_PATH_PROVIDE_KEY, templatePath);
  } catch (cause) {
    await NodeFSP.rm(directory, { recursive: true, force: true });
    throw cause;
  }
  activeDirectories.add(directory);
}

export async function teardown(): Promise<void> {
  const directories = [...activeDirectories];
  activeDirectories.clear();
  await Promise.all(
    directories.map((directory) => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
}
