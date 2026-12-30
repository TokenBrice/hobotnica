// @effect-diagnostics nodeBuiltinImport:off -- Vitest global setup and its in-worker fallback run outside server Effect services.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";

import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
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

export const buildSqliteTemplateBytes = Effect.scoped(
  Effect.gen(function* () {
    const db = new NodeSqlite.DatabaseSync(":memory:");
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()));
    yield* Layer.build(
      SqlitePersistence.layerSetup.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:", database: db })),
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
