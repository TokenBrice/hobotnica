import * as Layer from "effect/Layer";

import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import * as SqlitePersistence from "./Sqlite.ts";

export const layerMemory = Layer.provideMerge(
  SqlitePersistence.layerSetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);
