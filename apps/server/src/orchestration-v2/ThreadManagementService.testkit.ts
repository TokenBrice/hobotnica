import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqliteTestkit from "../persistence/Sqlite.testkit.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import type * as CommandReceiptStore from "./CommandReceiptStore.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const layerThreadWorktreeRestoreNoop = Layer.succeed(ThreadWorktreeRestore, {
  restore: Effect.fn("ThreadWorktreeRestore.restore")(function () {
    return Effect.void;
  }),
  takeRecreated: Effect.fn("ThreadWorktreeRestore.takeRecreated")(function () {
    return Effect.undefined;
  }),
});

export const layer: Layer.Layer<
  ThreadManagementService.ThreadManagementService,
  never,
  | Orchestrator.OrchestratorV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | ServerSettings.ServerSettingsService
  | CommandReceiptStore.CommandReceiptStoreV2
> = ThreadManagementService.layerWithWorktreeRestore.pipe(
  Layer.provide(layerThreadWorktreeRestoreNoop),
  Layer.provide(SqliteTestkit.layerMemory.pipe(Layer.orDie)),
);
