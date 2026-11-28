// @effect-diagnostics nodeBuiltinImport:off -- Coexistence proof snapshots a synthetic ~/.t3 tree on disk and verifies byte-for-byte immutability.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NetService from "@hobotnica/shared/Net";
import {
  assertNotStockT3Home,
  resolveWorktreeHobotnicaHome,
  StockT3HomeForbiddenError,
} from "@hobotnica/shared/devHome";
import { DEFAULT_SIGNAL_EXPORT } from "@hobotnica/shared/observability";
import * as OtelEnvironment from "@hobotnica/shared/otelEnvironment";
import { symlinksSupported } from "@hobotnica/shared/testing/symlinks";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ServerSecretStore from "./security/ServerSecretStore.ts";
import { resolveServerConfig } from "./cli/config.ts";
import * as ServerConfig from "./config.ts";
import { resolveBaseDir } from "./os-jank.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ProviderProcesses from "./process/providerProcesses.ts";
import {
  importAgyCliTokenToProfile,
  inspectAgyCliTokenFile,
  resolveAgyCliTokenPath,
} from "./provider/antigravityAuthSupport.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";

const isStockT3HomeForbiddenError = Schema.is(StockT3HomeForbiddenError);

interface TreeEntrySnapshot {
  readonly relativePath: string;
  readonly kind: "dir" | "file" | "symlink";
  readonly mode: number;
  readonly mtimeMs: number;
  readonly sha256?: string;
}

function snapshotTree(root: string): ReadonlyArray<TreeEntrySnapshot> {
  const entries: TreeEntrySnapshot[] = [];
  const walk = (current: string, prefix: string): void => {
    const stat = NodeFS.lstatSync(current);
    const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : "file";
    const entry: TreeEntrySnapshot = {
      relativePath: prefix,
      kind,
      mode: stat.mode & 0o777,
      mtimeMs: Math.trunc(stat.mtimeMs),
      ...(kind === "file"
        ? {
            sha256: NodeCrypto.createHash("sha256")
              .update(NodeFS.readFileSync(current))
              .digest("hex"),
          }
        : {}),
    };
    entries.push(entry);
    if (kind === "dir") {
      for (const child of NodeFS.readdirSync(current).toSorted()) {
        walk(NodePath.join(current, child), prefix ? `${prefix}/${child}` : child);
      }
    }
  };
  walk(root, "");
  return entries;
}

function createSyntheticStockT3Tree(homeDir: string): {
  readonly stockT3Dir: string;
  readonly initialSnapshot: ReadonlyArray<TreeEntrySnapshot>;
} {
  const stockT3Dir = NodePath.join(homeDir, ".t3");
  const userdataDir = NodePath.join(stockT3Dir, "userdata");
  const secretsDir = NodePath.join(userdataDir, "secrets");
  NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(userdataDir, "statev2.sqlite"),
    "synthetic-stock-t3-sqlite-sentinel-bytes",
    { mode: 0o640 },
  );
  NodeFS.writeFileSync(
    NodePath.join(userdataDir, "settings.json"),
    JSON.stringify({ theme: "dark", sentinel: "untouched" }),
    { mode: 0o644 },
  );
  NodeFS.writeFileSync(NodePath.join(secretsDir, "owner.key"), "secret-sentinel", { mode: 0o600 });
  // Use non-0o700 modes on secrets and userdata so any accidental chmod(0o700) is detected.
  NodeFS.chmodSync(secretsDir, 0o755);
  NodeFS.chmodSync(userdataDir, 0o755);
  NodeFS.chmodSync(stockT3Dir, 0o755);

  const fixedEpochSeconds = 1_768_478_400;
  for (const target of [
    NodePath.join(secretsDir, "owner.key"),
    NodePath.join(userdataDir, "settings.json"),
    NodePath.join(userdataDir, "statev2.sqlite"),
    secretsDir,
    userdataDir,
    stockT3Dir,
  ]) {
    NodeFS.utimesSync(target, fixedEpochSeconds, fixedEpochSeconds);
  }

  return {
    stockT3Dir,
    initialSnapshot: snapshotTree(stockT3Dir),
  };
}

describe("Stage 0.1 hard coexistence isolation", () => {
  it.effect(
    "leaves synthetic ~/.t3 byte-for-byte untouched across prod/dev resolution, dir setup, lock lifecycle, and SQLite boot",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        const worktreeDir = NodePath.join(tempRoot, "worktree");
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(worktreeDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(worktreeDir, ".git"),
          "gitdir: /elsewhere/.git/worktrees/feature-01\n",
        );

        const { stockT3Dir, initialSnapshot } = createSyntheticStockT3Tree(homeDir);

        // 1. Default prod baseDir resolves to ~/.local/share/hobotnica, never ~/.t3.
        const prodBaseDir = yield* resolveBaseDir(undefined).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );
        expect(prodBaseDir).toBe(NodePath.join(homeDir, ".local", "share", "hobotnica"));

        // 2. Ambient T3CODE_* vars never leak stock ~/.t3 home, port, or host into resolveServerConfig.
        const resolvedConfig = yield* resolveServerConfig(
          {
            mode: Option.some("web"),
            port: Option.none(),
            host: Option.none(),
            baseDir: Option.none(),
            cwd: Option.some(worktreeDir),
            devUrl: Option.none(),
            noBrowser: Option.some(true),
            bootstrapFd: Option.none(),
            autoBootstrapProjectFromCwd: Option.some(false),
            logWebSocketEvents: Option.none(),
          },
          Option.none(),
          {
            selectAutomaticPort: (preferred) => Effect.succeed(preferred),
          },
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T3CODE_HOME: stockT3Dir,
                    T3CODE_PORT: "3773",
                    T3CODE_HOST: "0.0.0.0",
                  },
                }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.WorkingDirectory, worktreeDir),
        );

        expect(resolvedConfig.baseDir).toBe(prodBaseDir);
        expect(resolvedConfig.port).toBe(ServerConfig.DEFAULT_PORT);
        expect(ServerConfig.DEFAULT_PORT).toBe(3873);
        expect(resolvedConfig.host).toBe("127.0.0.1");

        // 3. Acquire ownership lock, boot real SQLite DB in prod home, then cleanly release.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ServerOwnership.acquireServerOwnership(resolvedConfig.serverRuntimeStatePath);
            yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{ readonly ok: number }>`SELECT 1 AS ok`;
              expect(rows).toEqual([{ ok: 1 }]);
            }).pipe(Effect.provide(SqlitePersistence.layerFromPath(resolvedConfig.dbPath)));
          }).pipe(
            Effect.provide(Layer.merge(ProcessRunner.layer, NodeCryptoLayer.layer)),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, worktreeDir),
          ),
        );
        expect(NodeFS.existsSync(resolvedConfig.dbPath)).toBe(true);

        // 4. Worktree dev home resolves to .hobotnica/dev, sets up dirs, locks & releases cleanly.
        const devBaseDir = yield* resolveWorktreeHobotnicaHome(worktreeDir);
        expect(devBaseDir).toBe(NodePath.join(worktreeDir, ".hobotnica", "dev"));
        const devPaths = yield* ServerConfig.deriveServerPaths(
          devBaseDir!,
          new URL("http://localhost:5833"),
          { baseDirIsExplicit: true },
        );
        yield* ServerConfig.ensureServerDirectories(devPaths).pipe(
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.WorkingDirectory, worktreeDir),
        );
        yield* Effect.scoped(
          ServerOwnership.acquireServerOwnership(devPaths.serverRuntimeStatePath).pipe(
            Effect.provide(Layer.merge(ProcessRunner.layer, NodeCryptoLayer.layer)),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, worktreeDir),
          ),
        );
        expect(NodeFS.existsSync(NodePath.join(devPaths.stateDir, "server-owner.sqlite"))).toBe(
          true,
        );

        // 5. Synthetic ~/.t3 MUST be byte-for-byte, mode-for-mode, mtime-for-mtime untouched.
        expect(snapshotTree(stockT3Dir)).toEqual(initialSnapshot);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects explicit, nested, relative, direct symlink, nested-in-symlink, and dangling symlink paths to ~/.t3 before any mkdir or chmod",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-reject-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        NodeFS.mkdirSync(homeDir, { recursive: true });
        const { stockT3Dir, initialSnapshot } = createSyntheticStockT3Tree(homeDir);

        const candidates: Array<{
          readonly label: string;
          readonly value: string;
          readonly cwd?: string;
        }> = [
          { label: "explicit tilde ~/.t3", value: "~/.t3" },
          { label: "explicit absolute ~/.t3", value: stockT3Dir },
          { label: "explicit ~/.t3/userdata", value: NodePath.join(stockT3Dir, "userdata") },
          {
            label: "explicit non-existent nested inside ~/.t3",
            value: NodePath.join(stockT3Dir, "new-dir", "leaf"),
          },
          { label: "relative path to ~/.t3", value: ".t3", cwd: homeDir },
          {
            label: "relative traversal to ~/.t3/userdata",
            value: "../.t3/userdata",
            cwd: NodePath.join(homeDir, "sub"),
          },
        ];

        if (symlinksSupported) {
          const directLink = NodePath.join(tempRoot, "link-to-t3");
          NodeFS.symlinkSync(stockT3Dir, directLink);
          candidates.push(
            { label: "direct symlink to ~/.t3", value: directLink },
            {
              label: "nested non-existent path inside symlink to ~/.t3",
              value: NodePath.join(directLink, "nonexistent", "sub"),
            },
          );
        }

        for (const entry of candidates) {
          const cwd = entry.cwd ?? tempRoot;
          const provideHost = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
            eff.pipe(
              Effect.provideService(HostProcess.HomeDirectory, homeDir),
              Effect.provideService(HostProcess.WorkingDirectory, cwd),
            );

          // 1. Direct guard rejects.
          const guardError = yield* provideHost(assertNotStockT3Home(entry.value)).pipe(
            Effect.flip,
          );
          expect(guardError._tag, entry.label).toBe("StockT3HomeForbiddenError");

          // 2. resolveBaseDir rejects.
          const resolveError = yield* provideHost(resolveBaseDir(entry.value)).pipe(Effect.flip);
          expect(resolveError._tag, entry.label).toBe("StockT3HomeForbiddenError");

          // 3. ensureServerDirectories rejects BEFORE mkdir/chmod.
          const derived = yield* ServerConfig.deriveServerPaths(
            NodePath.resolve(cwd, entry.value.replace(/^~(?=\/|\\|$)/, homeDir)),
            undefined,
            { baseDirIsExplicit: true },
          );
          const ensureError = yield* provideHost(
            ServerConfig.ensureServerDirectories(derived),
          ).pipe(Effect.flip);
          expect(ensureError._tag, entry.label).toBe("StockT3HomeForbiddenError");

          // 4. acquireServerOwnership rejects BEFORE mkdir/lock file creation.
          const lockError = yield* provideHost(
            Effect.scoped(ServerOwnership.acquireServerOwnership(derived.serverRuntimeStatePath)),
          ).pipe(
            Effect.provide(Layer.merge(ProcessRunner.layer, NodeCryptoLayer.layer)),
            Effect.flip,
          );
          expect(lockError._tag, entry.label).toBe("StockT3HomeForbiddenError");
        }

        // Also test dangling symlink when ~/.t3 does not exist yet!
        if (symlinksSupported) {
          const emptyHome = NodePath.join(tempRoot, "empty-home");
          NodeFS.mkdirSync(emptyHome, { recursive: true });
          const missingStockT3 = NodePath.join(emptyHome, ".t3");
          const danglingLink = NodePath.join(tempRoot, "dangling-to-missing-t3");
          NodeFS.symlinkSync(missingStockT3, danglingLink);

          for (const candidate of [danglingLink, NodePath.join(danglingLink, "userdata", "deep")]) {
            const err = yield* resolveBaseDir(candidate).pipe(
              Effect.provideService(HostProcess.HomeDirectory, emptyHome),
              Effect.flip,
            );
            expect(err._tag).toBe("StockT3HomeForbiddenError");
          }
          expect(NodeFS.existsSync(missingStockT3)).toBe(false);
        }

        // Synthetic ~/.t3 MUST remain 100% untouched (no mkdir, no chmod, no lock files created).
        expect(snapshotTree(stockT3Dir)).toEqual(initialSnapshot);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects leaf-path symlink and hardlink attacks inside a valid Hobotnica home before SQLite open, chmod 0o700, or ownership lock",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-leaf-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        NodeFS.mkdirSync(homeDir, { recursive: true });
        const { stockT3Dir, initialSnapshot } = createSyntheticStockT3Tree(homeDir);
        const stockUserdata = NodePath.join(stockT3Dir, "userdata");

        const provideHost = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
          eff.pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, tempRoot),
          );

        const makeHobotnicaHome = (name: string) =>
          Effect.gen(function* () {
            const baseDir = NodePath.join(tempRoot, name);
            const derived = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
              baseDirIsExplicit: true,
            });
            NodeFS.mkdirSync(derived.stateDir, { recursive: true });
            return { baseDir, derived };
          });

        // 1. Hardlinked userdata/statev2.sqlite sharing inode with synthetic ~/.t3/userdata/statev2.sqlite.
        {
          const { derived } = yield* makeHobotnicaHome("hardlink-db-home");
          NodeFS.linkSync(NodePath.join(stockUserdata, "statev2.sqlite"), derived.dbPath);

          const ensureErr = yield* provideHost(ServerConfig.ensureServerDirectories(derived)).pipe(
            Effect.flip,
          );
          expect(ensureErr._tag).toBe("StockT3HomeForbiddenError");

          const sqliteErr = yield* provideHost(
            Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(derived.dbPath))),
          ).pipe(Effect.flip);
          assert(SqlError.isSqlError(sqliteErr));
          assert.isTrue(isStockT3HomeForbiddenError(sqliteErr.reason.cause));
        }

        if (symlinksSupported) {
          // 2. Symlinked userdata/statev2.sqlite pointing to synthetic ~/.t3/userdata/statev2.sqlite.
          {
            const { derived } = yield* makeHobotnicaHome("symlink-db-home");
            NodeFS.symlinkSync(NodePath.join(stockUserdata, "statev2.sqlite"), derived.dbPath);

            const ensureErr = yield* provideHost(
              ServerConfig.ensureServerDirectories(derived),
            ).pipe(Effect.flip);
            expect(ensureErr._tag).toBe("StockT3HomeForbiddenError");

            const sqliteErr = yield* provideHost(
              Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(derived.dbPath))),
            ).pipe(Effect.flip);
            assert(SqlError.isSqlError(sqliteErr));
            assert.isTrue(isStockT3HomeForbiddenError(sqliteErr.reason.cause));
          }

          // 3. Symlinked userdata/secrets pointing to synthetic ~/.t3/userdata/secrets (before chmod 0o700!).
          {
            const { baseDir, derived } = yield* makeHobotnicaHome("symlink-secrets-home");
            NodeFS.symlinkSync(NodePath.join(stockUserdata, "secrets"), derived.secretsDir);

            const ensureErr = yield* provideHost(
              ServerConfig.ensureServerDirectories(derived),
            ).pipe(Effect.flip);
            expect(ensureErr._tag).toBe("StockT3HomeForbiddenError");

            const secretStoreConfig = ServerConfig.layer({
              logLevel: "Error",
              traceMinLevel: "Info",
              traceTimingEnabled: false,
              traceBatchWindowMs: 200,
              traceMaxBytes: 1024 * 1024,
              traceMaxFiles: 2,
              otlpTracesUrl: undefined,
              otlpMetricsUrl: undefined,
              otlpLogsUrl: undefined,
              otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
              otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
              otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
              otelEnvironment: OtelEnvironment.none,
              mode: "web",
              port: 0,
              host: undefined,
              cwd: tempRoot,
              baseDir,
              ...derived,
              staticDir: undefined,
              devUrl: undefined,
              devAllowedOrigins: [],
              noBrowser: true,
              startupPresentation: "headless",
              desktopBootstrapToken: undefined,
              autoBootstrapProjectFromCwd: false,
              logWebSocketEvents: false,
            });
            const secretErr = yield* provideHost(
              Effect.void.pipe(
                Effect.provide(
                  ServerSecretStore.layer.pipe(
                    Layer.provide(Layer.merge(secretStoreConfig, NodeCryptoLayer.layer)),
                  ),
                ),
              ),
            ).pipe(Effect.flip);
            expect(secretErr._tag).toBe("StockT3HomeForbiddenError");
          }

          // 4. Symlinked userdata/server-owner.sqlite pointing to synthetic ~/.t3/userdata/server-owner.sqlite.
          {
            const { derived } = yield* makeHobotnicaHome("symlink-owner-home");
            NodeFS.symlinkSync(
              NodePath.join(stockUserdata, "server-owner.sqlite"),
              NodePath.join(derived.stateDir, "server-owner.sqlite"),
            );

            const ensureErr = yield* provideHost(
              ServerConfig.ensureServerDirectories(derived),
            ).pipe(Effect.flip);
            expect(ensureErr._tag).toBe("StockT3HomeForbiddenError");

            const ownerErr = yield* provideHost(
              Effect.scoped(ServerOwnership.acquireServerOwnership(derived.serverRuntimeStatePath)),
            ).pipe(
              Effect.provide(Layer.merge(ProcessRunner.layer, NodeCryptoLayer.layer)),
              Effect.flip,
            );
            expect(ownerErr._tag).toBe("StockT3HomeForbiddenError");
            expect(NodeFS.existsSync(NodePath.join(stockUserdata, "server-owner.sqlite"))).toBe(
              false,
            );
          }

          // 5. Symlinked cwd and symlinked settings.json rejected in resolveServerConfig.
          {
            const { baseDir, derived } = yield* makeHobotnicaHome("symlink-settings-home");
            NodeFS.symlinkSync(NodePath.join(stockUserdata, "settings.json"), derived.settingsPath);
            const settingsErr = yield* resolveServerConfig(
              {
                mode: Option.some("web"),
                port: Option.some(3873),
                host: Option.none(),
                baseDir: Option.some(baseDir),
                cwd: Option.some(tempRoot),
                devUrl: Option.none(),
                noBrowser: Option.some(true),
                bootstrapFd: Option.none(),
                autoBootstrapProjectFromCwd: Option.some(false),
                logWebSocketEvents: Option.none(),
              },
              Option.none(),
            ).pipe(
              Effect.provide(
                Layer.merge(
                  NetService.layer,
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                ),
              ),
              provideHost,
              Effect.flip,
            );
            expect(settingsErr._tag).toBe("StockT3HomeForbiddenError");

            const { baseDir: cleanBaseDir } = yield* makeHobotnicaHome("clean-base-for-bad-cwd");
            const cwdErr = yield* resolveServerConfig(
              {
                mode: Option.some("web"),
                port: Option.some(3873),
                host: Option.none(),
                baseDir: Option.some(cleanBaseDir),
                cwd: Option.some(NodePath.join(stockT3Dir, "cwd-should-not-be-created")),
                devUrl: Option.none(),
                noBrowser: Option.some(true),
                bootstrapFd: Option.none(),
                autoBootstrapProjectFromCwd: Option.some(false),
                logWebSocketEvents: Option.none(),
              },
              Option.none(),
            ).pipe(
              Effect.provide(
                Layer.merge(
                  NetService.layer,
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                ),
              ),
              provideHost,
              Effect.flip,
            );
            expect(cwdErr._tag).toBe("StockT3HomeForbiddenError");
          }

          // 6. POSIX filename containing literal backslash targeting ~/.t3.
          if (HostProcess.Platform.defaultValue() !== "win32") {
            const backslashLink = NodePath.join(tempRoot, "a\\b");
            NodeFS.symlinkSync(stockT3Dir, backslashLink);
            const backslashErr = yield* provideHost(resolveBaseDir(backslashLink)).pipe(
              Effect.flip,
            );
            expect(backslashErr._tag).toBe("StockT3HomeForbiddenError");
          }
        }

        // Synthetic ~/.t3 MUST remain 100% untouched (bytes, modes, mtimes, and no new files).
        expect(snapshotTree(stockT3Dir)).toEqual(initialSnapshot);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects a second acquireServerOwnership on the same stateDir with ServerAlreadyRunningError without modifying the first lock",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-lock-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        const baseDir = NodePath.join(homeDir, ".local", "share", "hobotnica");
        const derived = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
          baseDirIsExplicit: true,
        });

        const provideOwnership = Layer.merge(ProcessRunner.layer, NodeCryptoLayer.layer);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const firstOwner = yield* ServerOwnership.acquireServerOwnership(
              derived.serverRuntimeStatePath,
            );
            yield* firstOwner.publish({
              version: 1,
              pid: process.pid,
              port: 3873,
              origin: "http://127.0.0.1:3873",
              startedAt: "2026-11-26T00:00:00.000Z",
            });

            const lockFile = NodePath.join(derived.stateDir, "server-owner.sqlite");
            const lockStatBefore = NodeFS.statSync(lockFile, { bigint: true });
            const runtimeBefore = NodeFS.readFileSync(derived.serverRuntimeStatePath, "utf8");

            const secondError = yield* ServerOwnership.acquireServerOwnership(
              derived.serverRuntimeStatePath,
            ).pipe(Effect.flip);
            expect(secondError._tag).toBe("ServerAlreadyRunningError");

            const lockStatAfter = NodeFS.statSync(lockFile, { bigint: true });
            expect(lockStatAfter.dev).toBe(lockStatBefore.dev);
            expect(lockStatAfter.ino).toBe(lockStatBefore.ino);
            expect(NodeFS.readFileSync(derived.serverRuntimeStatePath, "utf8")).toBe(runtimeBefore);
          }).pipe(
            Effect.provide(provideOwnership),
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, tempRoot),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses app-hobotnica*.slice / hobotnica-*.scope in agentScope and refuses to stop t3code-*.scope",
    () =>
      Effect.gen(function* () {
        const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-scope-proof-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true })),
        );
        for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
          NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
        }
        const calls: Array<ReadonlyArray<string>> = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: ({ args }) =>
            Effect.sync(() => {
              calls.push(args);
              const [, verb] = args;
              return {
                stdout:
                  verb === "show"
                    ? "LoadState=loaded\nActiveState=active\nResult=success\nControlGroup=\n"
                    : "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });

        const { stateDir } = yield* ServerConfig.ServerConfig;
        const ownedSlice = AgentScopeLive.ownedAgentSlice(stateDir);
        expect(ownedSlice).toMatch(/^app-hobotnica-agents-[a-f0-9]{12}\.slice$/);

        const scope = yield* AgentScopeLive.make.pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: bin,
            XDG_RUNTIME_DIR: "/run/user/1000",
          }),
        );

        const wrapped = yield* scope.wrap({
          command: "agent",
          args: ["--version"],
          name: "codex",
          threadId: "thread-1",
        });
        assert(wrapped.unit !== undefined);
        expect(wrapped.unit).toMatch(/^hobotnica-codex-[a-f0-9]{8}\.scope$/);
        expect(wrapped.args).toContain(`--slice=${ownedSlice}`);

        const surviving = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "helper",
          survivesRestart: true,
        });
        expect(surviving.args).toContain("--slice=app-hobotnica-agents.slice");

        const setPropSlices = calls
          .filter(([, verb]) => verb === "set-property")
          .map(([, , , slice]) => slice);
        expect(setPropSlices).toEqual(["app-hobotnica-agents.slice", "app-hobotnica.slice"]);

        // Host stock T3 Code scopes MUST never be touched or stopped!
        const callsBefore = calls.length;
        yield* scope.stop("t3code-codex-deadbeef.scope");
        expect(calls.length).toBe(callsBefore);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "hobotnica-scope-proof-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provide(
              Layer.succeed(
                HostProcess.HomeDirectory,
                NodePath.join(NodeOS.tmpdir(), "hobotnica-synthetic-scope-home"),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "refuses Antigravity agy CLI token inspection/import from ~/.t3 or via symlinks into ~/.t3 and leaves ~/.t3 byte-identical",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-agy-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        const profileDirectory = NodePath.join(tempRoot, "hobotnica-profile");
        NodeFS.mkdirSync(homeDir, { recursive: true });
        const { stockT3Dir } = createSyntheticStockT3Tree(homeDir);

        // Place a valid-shaped 0600 fake token inside synthetic ~/.t3 with a fixed mtime.
        const stockSecretsDir = NodePath.join(stockT3Dir, "userdata", "secrets");
        const stockFakeToken = NodePath.join(stockSecretsDir, "antigravity-oauth-token");
        const fakeTokenPayload = JSON.stringify({
          token: {
            access_token: "ya29.fake-stock-t3-token",
            refresh_token: "1//fake-stock-t3-refresh",
          },
          id_token_email: "stock-t3@example.com",
          auth_method: "oauth-personal",
        });
        NodeFS.writeFileSync(stockFakeToken, fakeTokenPayload, { mode: 0o600 });
        NodeFS.chmodSync(stockFakeToken, 0o600);
        const fixedEpochSeconds = 1_768_478_400;
        NodeFS.utimesSync(stockFakeToken, fixedEpochSeconds, fixedEpochSeconds);
        NodeFS.utimesSync(stockSecretsDir, fixedEpochSeconds, fixedEpochSeconds);
        const initialSnapshot = snapshotTree(stockT3Dir);

        const provideHost = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
          eff.pipe(
            Effect.provideService(HostProcess.HomeDirectory, homeDir),
            Effect.provideService(HostProcess.WorkingDirectory, tempRoot),
          );

        // 1. Direct path inside <home>/.t3/... must be refused.
        expect(yield* provideHost(inspectAgyCliTokenFile(stockFakeToken, { homeDir }))).toEqual({
          available: false,
        });
        const directErr = yield* provideHost(
          importAgyCliTokenToProfile({
            sourcePath: stockFakeToken,
            profileDirectory,
            homeDir,
          }),
        ).pipe(Effect.flip);
        expect(directErr._tag).toBe("StockT3HomeForbiddenError");
        expect(NodeFS.existsSync(profileDirectory)).toBe(false);

        if (symlinksSupported) {
          // 2. ~/.gemini/antigravity-cli/antigravity-oauth-token symlink pointing into <home>/.t3/... must be refused.
          const defaultTokenPath = resolveAgyCliTokenPath(homeDir);
          NodeFS.mkdirSync(NodePath.dirname(defaultTokenPath), { recursive: true, mode: 0o700 });
          NodeFS.symlinkSync(stockFakeToken, defaultTokenPath);

          expect(yield* provideHost(inspectAgyCliTokenFile(defaultTokenPath, { homeDir }))).toEqual(
            { available: false },
          );
          const symlinkErr = yield* provideHost(
            importAgyCliTokenToProfile({
              sourcePath: defaultTokenPath,
              profileDirectory,
              homeDir,
            }),
          ).pipe(Effect.flip);
          expect(symlinkErr._tag).toBe("StockT3HomeForbiddenError");
          expect(NodeFS.existsSync(profileDirectory)).toBe(false);

          // 3. Symlinked parent dir ~/.gemini/antigravity-cli -> ~/.t3/userdata/secrets must also be refused.
          NodeFS.rmSync(NodePath.dirname(defaultTokenPath), { recursive: true, force: true });
          NodeFS.symlinkSync(stockSecretsDir, NodePath.dirname(defaultTokenPath));

          expect(yield* provideHost(inspectAgyCliTokenFile(defaultTokenPath, { homeDir }))).toEqual(
            { available: false },
          );
          const parentLinkErr = yield* provideHost(
            importAgyCliTokenToProfile({
              sourcePath: defaultTokenPath,
              profileDirectory,
              homeDir,
            }),
          ).pipe(Effect.flip);
          expect(parentLinkErr._tag).toBe("StockT3HomeForbiddenError");
          expect(NodeFS.existsSync(profileDirectory)).toBe(false);
        }

        // 4. Destination profile inside <home>/.t3/... must also be refused before any mkdir/write.
        const outsideToken = NodePath.join(tempRoot, "valid-outside-token");
        NodeFS.writeFileSync(outsideToken, fakeTokenPayload, { mode: 0o600 });
        NodeFS.chmodSync(outsideToken, 0o600);
        const destErr = yield* provideHost(
          importAgyCliTokenToProfile({
            sourcePath: outsideToken,
            profileDirectory: NodePath.join(stockT3Dir, "userdata", "antigravity-profile"),
            homeDir,
          }),
        ).pipe(Effect.flip);
        expect(destErr._tag).toBe("StockT3HomeForbiddenError");

        // Synthetic ~/.t3 tree MUST remain byte-for-byte, mode-for-mode, mtime-for-mtime identical.
        expect(snapshotTree(stockT3Dir)).toEqual(initialSnapshot);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects cloning into <home>/.t3/nested/repo (and symlinked ~/.t3) before mkdir and leaves ~/.t3 byte-identical",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "hobotnica-coexistence-clone-"),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tempRoot, { recursive: true, force: true })),
        );

        const homeDir = NodePath.join(tempRoot, "home");
        NodeFS.mkdirSync(homeDir, { recursive: true });
        const { stockT3Dir, initialSnapshot } = createSyntheticStockT3Tree(homeDir);

        const candidates = [NodePath.join(stockT3Dir, "nested", "repo"), "~/.t3/nested/repo"];
        if (symlinksSupported) {
          const linkToT3 = NodePath.join(tempRoot, "link-to-stock-t3");
          NodeFS.symlinkSync(stockT3Dir, linkToT3);
          candidates.push(NodePath.join(linkToT3, "nested", "repo"));
        }

        let gitInvocations = 0;
        const cloneServiceLayer = SourceControlRepositoryService.layer.pipe(
          Layer.provide(
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => undefined,
              get: () => Effect.die("unexpected provider lookup"),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: () =>
                Effect.sync(() => {
                  gitInvocations += 1;
                  return {
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }),
              invalidateRefs: () => Effect.void,
            }),
          ),
          Layer.provide(ServerConfig.layerTest(tempRoot, { prefix: "hobotnica-clone-guard-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
        );

        yield* Effect.gen(function* () {
          const repositories = yield* SourceControlRepositoryService.SourceControlRepositoryService;
          for (const destinationPath of candidates) {
            const prepareErr = yield* repositories
              .prepareClone({
                remoteUrl: "https://github.com/octocat/t3code.git",
                destinationPath,
              })
              .pipe(Effect.flip);
            expect(prepareErr._tag).toBe("SourceControlRepositoryError");
            assert.isTrue(isStockT3HomeForbiddenError(prepareErr.cause));

            const cloneErr = yield* repositories
              .cloneRepository({
                remoteUrl: "https://github.com/octocat/t3code.git",
                destinationPath,
              })
              .pipe(Effect.flip);
            expect(cloneErr._tag).toBe("SourceControlRepositoryError");
            assert.isTrue(isStockT3HomeForbiddenError(cloneErr.cause));
          }
        }).pipe(
          Effect.provide(cloneServiceLayer),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.WorkingDirectory, tempRoot),
        );

        expect(gitInvocations).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(stockT3Dir, "nested"))).toBe(false);
        expect(snapshotTree(stockT3Dir)).toEqual(initialSnapshot);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
