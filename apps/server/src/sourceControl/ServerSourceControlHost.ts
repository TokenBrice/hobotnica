import * as SourceControlHost from "@hobotnica/source-control-core/server/SourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export const layer = Layer.effect(
  SourceControlHost.SourceControlHost,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const process = yield* VcsProcess.VcsProcess;
    const git = yield* GitVcsDriver.GitVcsDriver;
    return SourceControlHost.SourceControlHost.of({
      settings: {
        get: serverSettings.getSourceControlSettings,
        getWithSecrets: (kind) =>
          kind === "github" ? serverSettings.getSourceControlSettings : serverSettings.getSettings,
        update: serverSettings.updateSettings,
        mutate: serverSettings.mutateSettings,
      },
      process: { run: process.run },
      git: {
        execute: git.execute,
        writeConfigValue: git.writeConfigValue,
      },
    });
  }),
);
