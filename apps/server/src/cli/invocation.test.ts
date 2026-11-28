import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import {
  hostShellWord,
  resolveHostCliCommand,
  resolveRootCliCommand,
  resolveServerInstallation,
} from "./invocation.ts";

it.layer(NodeServices.layer)("root CLI commands", (it) => {
  const rootCommand = (input: {
    readonly node: string;
    readonly entry: string;
    readonly path?: string;
    readonly env?: Record<string, string>;
    readonly executable?: boolean;
    readonly args?: ReadonlyArray<string>;
  }) =>
    resolveRootCliCommand("browser setup", input.args).pipe(
      Effect.provideService(HostProcess.ExecutablePath, input.node),
      Effect.provideService(HostProcess.Arguments, [input.node, input.entry]),
      Effect.provideService(HostProcess.IsExecutable, input.executable ?? false),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: input.path ?? "", ...input.env }),
    );

  const pathWithHobotnica = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(bin, "hobotnica"), "#!/bin/sh\n", { mode: 0o755 });
    return bin;
  });

  it.effect("keeps a user-installed Node reachable when the command runs under sudo", () =>
    Effect.gen(function* () {
      const npx = "/home/theo/.npm/_npx/abc/node_modules/hobotnica/dist/bin.mjs";
      expect(yield* rootCommand({ node: "/usr/bin/node", entry: npx })).toBe(
        "sudo npx hobotnica browser setup",
      );
      expect(
        yield* rootCommand({ node: "/home/theo/.nvm/versions/node/v24/bin/node", entry: npx }),
      ).toBe('sudo env "PATH=$PATH" npx hobotnica browser setup');
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/hobotnica/dist/bin.mjs",
          path: yield* pathWithHobotnica,
        }),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');
    }),
  );

  it.effect("keeps the arguments, so root runs setup on the same Hobotnica home", () =>
    Effect.gen(function* () {
      const args = ["--base-dir", "/srv/hobotnica home"];
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/hobotnica/dist/bin.mjs",
          path: yield* pathWithHobotnica,
          args,
        }),
      ).toBe(`sudo env "PATH=$PATH" hobotnica browser setup --base-dir '/srv/hobotnica home'`);
      expect(
        yield* rootCommand({
          node: "/opt/hobotnica/hobotnica",
          entry: "/opt/hobotnica/hobotnica",
          executable: true,
          args,
        }),
      ).toBe("sudo /opt/hobotnica/hobotnica browser setup --base-dir '/srv/hobotnica home'");
    }),
  );

  it.effect("names this install's launcher when hobotnica is not on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, ".local bin", "hobotnica");
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, "#!/bin/sh\n", { mode: 0o755 });
      const desktop = {
        node: "/tmp/.mount_Hobotnica/hobotnica",
        entry: "/tmp/.mount_Hobotnica/resources/app.asar/apps/server/dist/bin.mjs",
        env: { HOBOTNICA_CLI_PATH: shim },
      };

      expect(yield* rootCommand(desktop)).toBe(`sudo '${shim}' browser setup`);

      // An unrelated `hobotnica` on PATH, such as an older npm global, is another install's CLI.
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithHobotnica })).toBe(
        `sudo '${shim}' browser setup`,
      );

      // The link the app installs onto PATH leads to its own launcher, so plain `hobotnica` is right.
      const linked = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink(shim, path.join(linked, "hobotnica"));
      expect(yield* rootCommand({ ...desktop, path: linked })).toBe(
        'sudo env "PATH=$PATH" hobotnica browser setup',
      );

      expect(
        yield* rootCommand({
          node: "/opt/hobotnica/hobotnica",
          entry: "/opt/hobotnica/hobotnica",
          executable: true,
        }),
      ).toBe("sudo /opt/hobotnica/hobotnica browser setup");

      // A standalone executable started directly (systemd, no launcher) is still this install.
      expect(
        yield* rootCommand({
          node: "/opt/hobotnica/hobotnica",
          entry: "/opt/hobotnica/hobotnica",
          executable: true,
          path: yield* pathWithHobotnica,
        }),
      ).toBe("sudo /opt/hobotnica/hobotnica browser setup");

      // A global npm launcher runs the downloaded executable; PATH's `hobotnica` is that launcher.
      const prefix = path.join(home, "npm");
      const npmLauncher = path.join(prefix, "lib/node_modules/hobotnica/bin/hobotnica.mjs");
      yield* fs.makeDirectory(path.dirname(npmLauncher), { recursive: true });
      yield* fs.makeDirectory(path.join(prefix, "bin"));
      yield* fs.writeFileString(npmLauncher, "", { mode: 0o755 });
      yield* fs.writeFileString(
        path.join(prefix, "lib/node_modules/hobotnica/package.json"),
        `{"name":"hobotnica","version":"${packageJson.version}"}`,
      );
      yield* fs.symlink(npmLauncher, path.join(prefix, "bin/hobotnica"));
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/share/hobotnica/runtime/versions/1.0.0/hobotnica",
          entry: "/home/theo/.local/share/hobotnica/runtime/versions/1.0.0/hobotnica",
          executable: true,
          path: path.join(prefix, "bin"),
          env: { HOBOTNICA_NPM_LAUNCHER_PATH: npmLauncher },
        }),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');

      expect(
        yield* rootCommand({ ...desktop, env: { HOBOTNICA_CLI_PATH: path.join(home, "gone") } }),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');
    }),
  );

  it.effect("ignores ambient T3CODE_CLI_PATH and rejects any launcher inside ~/.t3", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fakeHome = yield* fs.makeTempDirectoryScoped();
      const stockShim = path.join(fakeHome, ".t3", "bin", "t3");
      yield* fs.makeDirectory(path.dirname(stockShim), { recursive: true });
      yield* fs.writeFileString(stockShim, "#!/bin/sh\n", { mode: 0o755 });

      const desktop = {
        node: "/tmp/.mount_T3abc/t3code",
        entry: "/tmp/.mount_T3abc/resources/app.asar/apps/server/dist/bin.mjs",
      };

      // Ambient stock T3CODE_CLI_PATH must be completely ignored.
      expect(
        yield* rootCommand({ ...desktop, env: { T3CODE_CLI_PATH: stockShim } }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
        ),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');

      // Even HOBOTNICA_CLI_PATH pointing inside ~/.t3 (or via symlink) must be rejected.
      expect(
        yield* rootCommand({ ...desktop, env: { HOBOTNICA_CLI_PATH: stockShim } }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
        ),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');

      const linkToStock = path.join(fakeHome, "bin", "hobotnica");
      yield* fs.makeDirectory(path.dirname(linkToStock), { recursive: true });
      yield* fs.symlink(stockShim, linkToStock);
      expect(
        yield* rootCommand({ ...desktop, env: { HOBOTNICA_CLI_PATH: linkToStock } }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHome),
        ),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');

      // A standalone executable inside ~/.t3 is never emitted as a launcher either.
      expect(
        yield* rootCommand({
          node: stockShim,
          entry: stockShim,
          executable: true,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, fakeHome)),
      ).toBe('sudo env "PATH=$PATH" hobotnica browser setup');
    }),
  );
});

it.layer(NodeServices.layer)("host CLI commands", (it) => {
  it.effect("renders a PowerShell command line on Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, "hobotnica.cmd");
      yield* fs.writeFileString(shim, "@echo off\r\n");
      const hostCommand = (platform: NodeJS.Platform, env: Record<string, string>) =>
        resolveHostCliCommand("doctor", ["--base-dir", "C:\\Users\\Jane Doe\\.hobotnica"]).pipe(
          Effect.provideService(
            HostProcess.ExecutablePath,
            "C:\\Program Files\\Hobotnica\\hobotnica.exe",
          ),
          Effect.provideService(HostProcess.Arguments, [
            "C:\\Program Files\\Hobotnica\\hobotnica.exe",
            "C:\\Program Files\\Hobotnica\\resources\\app.asar\\apps\\server\\dist\\bin.mjs",
          ]),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Environment, { PATH: "", ...env }),
        );
      expect((yield* hostCommand("win32", { HOBOTNICA_CLI_PATH: shim })).command).toBe(
        `& "${shim}" doctor "--base-dir" "C:\\Users\\Jane Doe\\.hobotnica"`,
      );
      expect((yield* hostCommand("win32", {})).command).toBe(
        'hobotnica doctor "--base-dir" "C:\\Users\\Jane Doe\\.hobotnica"',
      );
      expect(
        (yield* resolveHostCliCommand("doctor", [
          "--base-dir",
          "C:\\Hobotnica\\\u201CArchive\u201D",
        ]).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
          Effect.provideService(HostProcess.ExecutablePath, "C:\\hobotnica.exe"),
          Effect.provideService(HostProcess.Arguments, ["C:\\hobotnica.exe", "C:\\bin.mjs"]),
          Effect.provideService(HostProcess.IsExecutable, false),
        )).command,
      ).toBe('hobotnica doctor "--base-dir" "C:\\Hobotnica\\\u201C\u201CArchive\u201D\u201D"');
      expect((yield* hostCommand("linux", { HOBOTNICA_CLI_PATH: shim })).command).toMatch(
        / doctor --base-dir 'C:\\Users\\Jane Doe\\\.hobotnica'$/,
      );
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "names the absolute path of a hobotnica found through a relative PATH entry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bin = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(path.join(bin, "hobotnica"), "#!/bin/sh\n", { mode: 0o755 });
        const hostCommand = (searchPath: string) =>
          resolveHostCliCommand("doctor").pipe(
            Effect.provideService(HostProcess.ExecutablePath, "/usr/bin/node"),
            Effect.provideService(HostProcess.Arguments, [
              "/usr/bin/node",
              "/opt/hobotnica/lib/node_modules/hobotnica/dist/bin.mjs",
            ]),
            Effect.provideService(HostProcess.IsExecutable, false),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, { PATH: searchPath }),
          );

        // A relative entry was searched from this process's directory, unlike the user's shell.
        expect(yield* hostCommand(path.relative(process.cwd(), bin))).toEqual({
          command: `${hostShellWord("linux", path.join(bin, "hobotnica"))} doctor`,
          launcher: false,
        });
        // An empty entry makes the shell search its own directory first, wherever that is.
        expect(yield* hostCommand(`:${bin}`)).toEqual({
          command: `${hostShellWord("linux", path.join(bin, "hobotnica"))} doctor`,
          launcher: false,
        });
        expect(yield* hostCommand(bin)).toEqual({ command: "hobotnica doctor", launcher: false });
      }),
  );
});

it.layer(NodeServices.layer)("manual server installation ownership", (it) => {
  it.effect("recognizes runner caches for script packages and the npm launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const executable = path.join(root, ".local/share/hobotnica/runtime/versions/1.0.0/hobotnica");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "");
      for (const [relative, kind] of [
        ["npm/_npx/hash/node_modules/hobotnica/dist/bin.mjs", "npx"],
        ["npm/_npx/hash/node_modules/hobotnica/bin/hobotnica.mjs", "npx"],
        ["pnpm/dlx/hash/node_modules/hobotnica/dist/bin.mjs", "pnpm-dlx"],
        [".bun/install/cache/hobotnica/dist/bin.mjs", "bunx"],
      ] as const) {
        const entry = path.join(root, relative);
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.writeFileString(entry, "");
        yield* fs.writeFileString(
          path.join(path.dirname(entry), "../package.json"),
          `{"name":"hobotnica","version":"${packageJson.version}","bin":{"hobotnica":"./bin/hobotnica.mjs"}}`,
        );
        const launchedBy = entry.endsWith("hobotnica.mjs");
        const installation = yield* resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Arguments, [launchedBy ? executable : "node", entry]),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.IsExecutable, launchedBy),
          Effect.provideService(
            HostProcess.Environment,
            launchedBy ? { HOBOTNICA_NPM_LAUNCHER_PATH: entry } : {},
          ),
        );
        expect(installation).toEqual({ kind });
      }
    }),
  );

  it.effect("requires the npm prefix's bin to point to the running package", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const prefix = path.join(root, "bunx-tools");
      const packageRoot = path.join(prefix, "lib/node_modules/hobotnica");
      const entry = path.join(packageRoot, "dist/bin.mjs");
      const globalBin = path.join(prefix, "bin/hobotnica");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.makeDirectory(path.dirname(globalBin), { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        path.join(packageRoot, "package.json"),
        '{"name":"hobotnica","version":"0.0.45","bin":{"hobotnica":"./dist/bin.mjs"}}',
      );
      const resolve = resolveServerInstallation.pipe(
        Effect.provideService(HostProcess.Arguments, ["node", entry]),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(yield* resolve).toBeNull();
      yield* fs.symlink(entry, globalBin);
      expect(yield* resolve).toEqual({ kind: "npm-global", prefix });
      yield* fs.remove(globalBin);
      yield* fs.writeFileString(globalBin, "an unrelated hobotnica command");
      expect(yield* resolve).toBeNull();
      expect(yield* resolve.pipe(Effect.provideService(HostProcess.Platform, "win32"))).toBeNull();
    }),
  );

  it.effect("proves the downloaded executable was started by a global npm launcher", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const prefix = path.join(root, "bunx-tools");
      const packageRoot = path.join(prefix, "lib/node_modules/hobotnica");
      const launcher = path.join(packageRoot, "bin/hobotnica.mjs");
      const executable = path.join(root, ".local/share/hobotnica/runtime/versions/1.0.0/hobotnica");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.makeDirectory(path.join(prefix, "bin"));
      yield* fs.writeFileString(launcher, "");
      yield* fs.writeFileString(executable, "");
      yield* fs.symlink(launcher, path.join(prefix, "bin/hobotnica"));
      const resolve = resolveServerInstallation.pipe(
        Effect.provideService(HostProcess.ExecutablePath, executable),
        Effect.provideService(HostProcess.Arguments, [executable, executable]),
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { HOBOTNICA_NPM_LAUNCHER_PATH: launcher }),
      );
      for (const [version, expected] of [
        ["0.0.1", null],
        [packageJson.version, { kind: "npm-global", prefix }],
      ] as const) {
        yield* fs.writeFileString(
          path.join(packageRoot, "package.json"),
          `{"name":"hobotnica","version":"${version}","bin":{"hobotnica":"./bin/hobotnica.mjs"}}`,
        );
        expect(yield* resolve).toEqual(expected);
      }
    }),
  );

  it.effect("leaves local, standalone, missing and unreadable installs unknown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      for (const relative of [
        "project/node_modules/hobotnica/dist/bin.mjs",
        "project/apps/server/dist/bin.mjs",
        ".local/share/hobotnica/runtime/0.0.45/hobotnica",
        "missing/dist/bin.mjs",
      ]) {
        const entry = path.join(root, relative);
        if (!relative.startsWith("missing")) {
          yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
          yield* fs.writeFileString(entry, "");
        }
        expect(
          yield* resolveServerInstallation.pipe(
            Effect.provideService(HostProcess.Arguments, ["node", entry]),
            Effect.provideService(HostProcess.IsExecutable, false),
          ),
        ).toBeNull();
      }
    }),
  );
});
