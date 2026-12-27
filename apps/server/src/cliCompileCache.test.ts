import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { ACP_MCP_AUTHORIZATION_ENV, ACP_MCP_ENDPOINT_ENV } from "@hobotnica/shared/mcpIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

it.live("loads the CLI with its cache settings only when the command needs it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-cache-test-" });
    const report = `
      import { getCompileCacheDir, registerHooks } from 'node:module';
      registerHooks({ resolve(specifier, context, nextResolve) {
        if (specifier === './binMain.ts') console.error('LOADED_CLI_MAIN');
        if (specifier === './binCli.ts') console.error('CACHE=' + (getCompileCacheDir() ?? 'disabled'));
        if (specifier === './mcp/AcpMcpStdioBridge.ts') console.error('ACP_CACHE=' + (getCompileCacheDir() ?? 'disabled'));
        return nextResolve(specifier, context);
      } });
    `;
    const run = Effect.fn("cliCompileCache.test.run")(function* (
      env: Record<string, string>,
      args: ReadonlyArray<string> = ["--help"],
    ) {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--experimental-strip-types",
            "--import",
            `data:text/javascript,${encodeURIComponent(report)}`,
            NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)),
            ...args,
          ],
          {
            cwd: root,
            env: {
              [ACP_MCP_AUTHORIZATION_ENV]: undefined,
              [ACP_MCP_ENDPOINT_ENV]: undefined,
              XDG_CACHE_HOME: `${root}/cache`,
              HOBOTNICA_HOME: `${root}/home`,
              NODE_COMPILE_CACHE: undefined,
              NODE_DISABLE_COMPILE_CACHE: undefined,
              APPIMAGE: "",
              ...env,
            },
          },
        ),
      );
      return yield* Effect.all(
        {
          stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          exitCode: child.exitCode.pipe(Effect.map(Number)),
        },
        { concurrency: "unbounded" },
      );
    }, Effect.scoped);
    const [normal, call, bridge] = yield* Effect.all(
      [run({}), run({}, ["acp-mcp-call"]), run({}, ["acp-mcp-bridge"])],
      { concurrency: 2 },
    );
    expect(normal.exitCode).toBe(0);
    expect(normal.stderr).toContain("LOADED_CLI_MAIN");
    expect(normal.stderr.replaceAll("\\", "/")).toContain(
      `CACHE=${root}/cache/hobotnica/compile-cache`.replaceAll("\\", "/"),
    );
    const cacheDir = `${root}/cache/hobotnica/compile-cache`;
    for (const fastPath of [call, bridge]) {
      expect(fastPath.exitCode).toBe(2);
      expect(fastPath.stderr).toContain("LOADED_CLI_MAIN");
      expect(fastPath.stderr).not.toMatch(/^CACHE=/m);
      expect(fastPath.stderr.replaceAll("\\", "/")).toContain(
        `ACP_CACHE=${cacheDir}`.replaceAll("\\", "/"),
      );
    }
    if ((yield* HostProcess.Platform) === "linux") {
      const relative = yield* run({ XDG_CACHE_HOME: "relative", HOME: `${root}/home` }, [
        "acp-mcp-call",
      ]);
      expect(relative.stderr).toContain(`ACP_CACHE=${root}/home/.cache/hobotnica/compile-cache`);
      expect(yield* fs.exists(`${root}/relative`)).toBe(false);
    }
    yield* fs.makeDirectory(`${cacheDir}/v24.0.0-x64-legacy-1000`, { recursive: true });
    yield* fs.writeFileString(`${cacheDir}/v24.0.0-x64-legacy-1000/0123abcd`, "stale");
    yield* fs.makeDirectory(`${cacheDir}/server`, { recursive: true });
    yield* fs.writeFileString(`${root}/blocked`, "not a directory");
    const [appImage, existing, disabled, unavailable] = yield* Effect.all(
      [
        run({ APPIMAGE: `${root}/T3Code.AppImage` }),
        run({ NODE_COMPILE_CACHE: `${root}/explicit` }),
        run({ NODE_DISABLE_COMPILE_CACHE: "1" }),
        run({ XDG_CACHE_HOME: `${root}/blocked` }),
      ],
      { concurrency: 4 },
    );
    expect(appImage.exitCode).toBe(0);
    expect(appImage.stderr).toContain("CACHE=disabled");
    expect((yield* fs.readDirectory(cacheDir)).toSorted()).toEqual(["server"]);
    expect(existing.exitCode).toBe(0);
    expect(existing.stderr.replaceAll("\\", "/")).toContain(
      `${root}/explicit`.replaceAll("\\", "/"),
    );
    expect(disabled.exitCode).toBe(0);
    expect(disabled.stderr).toContain("CACHE=disabled");
    expect(unavailable.exitCode).toBe(0);
    expect(unavailable.stderr).toContain("CACHE=disabled");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
