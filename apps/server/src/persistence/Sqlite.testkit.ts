import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { inject } from "vite-plus/test";

import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import {
  buildSqliteTemplateBytes,
  SQLITE_TEMPLATE_PATH_PROVIDE_KEY,
} from "../testUtils/globalSetupSqliteTemplate.ts";
import * as SqlitePersistence from "./Sqlite.ts";

export const layerMemoryFreshMigrations = Layer.provideMerge(
  SqlitePersistence.layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

// Serialized bytes carry schema, page settings, and user_version; connection state must be reapplied.
// Keep this pragma list aligned with SqlitePersistence.layerSetup in Sqlite.ts (verified in Sqlite.test.ts).
const connectionPragmasLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    yield* sql`PRAGMA journal_size_limit = 67108864;`;
  }),
);

let cachedTemplateBytes: Uint8Array | undefined;

const readInjectedTemplatePath = (): string | undefined => {
  try {
    const templatePath = inject(SQLITE_TEMPLATE_PATH_PROVIDE_KEY);
    return typeof templatePath === "string" && templatePath.length > 0 ? templatePath : undefined;
  } catch {
    return undefined;
  }
};

const loadTemplateBytes = Effect.suspend(() => {
  const cached = cachedTemplateBytes;
  if (cached !== undefined) return Effect.succeed(cached);
  const templatePath = readInjectedTemplatePath();
  if (templatePath !== undefined) {
    // Surface read failures on an injected template instead of silently rebuilding.
    const bytes = new Uint8Array(NodeFS.readFileSync(templatePath));
    cachedTemplateBytes = bytes;
    return Effect.succeed(bytes);
  }
  return buildSqliteTemplateBytes.pipe(
    Effect.tap((bytes) =>
      Effect.sync(() => {
        cachedTemplateBytes = bytes;
      }),
    ),
  );
});

export const layerMemory = Layer.unwrap(
  loadTemplateBytes.pipe(
    Effect.map((initialBytes) =>
      Layer.provideMerge(
        connectionPragmasLayer,
        NodeSqliteClient.layer({ filename: ":memory:", initialBytes }),
      ),
    ),
  ),
);
