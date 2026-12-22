// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

// Browser profiles hold cookies, and backups copy the database, settings, and secrets.
// Provider homes hold sign-ins, API keys, and session databases.
const STATE_FOLDERS = ["provider-processes", "providers", "push-hooks", "server-browser/profiles"];
const HOME_FOLDERS = ["backups", "chrome-profile", "desktop-webview"];
// The one provider folder people are shown files from: `<instance>/antigravity-acp/brain/<session>`.
const isAgentArtifact = (segments: ReadonlyArray<string>) =>
  segments.length > 5 &&
  segments[0] === "antigravity" &&
  segments[2] === "antigravity-acp" &&
  segments[3] === "brain" &&
  !segments.slice(4).some((segment) => segment.startsWith("."));

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  // Native realpath returns the on-disk letter case.
  const realPath = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  return Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
    const [file, stateDir, providersDir, ...privateDirs] = yield* Effect.forEach(
      [
        filePath,
        config.stateDir,
        path.join(config.stateDir, "providers"),
        config.secretsDir,
        ...STATE_FOLDERS.map((name) => path.join(config.stateDir, name)),
        ...HOME_FOLDERS.map((name) => path.join(config.baseDir, name)),
      ],
      realPath,
      { concurrency: "unbounded" },
    );
    if (isAgentArtifact(path.relative(providersDir!, file!).split(path.sep))) return false;
    // Every file directly in the state folder is server state (settings, sessions, runtime record,
    // control socket, databases and their WAL), so a new one is covered without being listed.
    return (
      path.dirname(file!) === stateDir ||
      privateDirs.some((directory) => isWithinRoot(path, file!, directory)) ||
      // macOS does not resolve `/dev/fd/N` to the open file's path.
      isWithinRoot(path, file!, "/dev/fd")
    );
  });
});
