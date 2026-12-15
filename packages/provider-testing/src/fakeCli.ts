// @effect-diagnostics globalJsonInEffect:off -- synchronous fixture writer used from plain and Effect tests alike.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@hobotnica/shared/HostProcess";

export interface FakeCliOptions {
  readonly directory: string;
  readonly name: string;
  readonly source: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly platform?: NodeJS.Platform;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Returns a POSIX shell launcher or Windows .cmd shim; shebang files are not executable on Windows. */
export function writeFakeCli(options: FakeCliOptions): string {
  NodeFS.mkdirSync(options.directory, { recursive: true });
  // JSON sidecars avoid shell quoting failures for arbitrary environment values.
  const envPath = NodePath.join(options.directory, `${options.name}-env.json`);
  NodeFS.writeFileSync(envPath, JSON.stringify(options.env ?? {}), "utf8");
  const stubSource = [
    'import { readFileSync as readFakeCliEnv } from "node:fs";',
    `Object.assign(process.env, JSON.parse(readFakeCliEnv(${JSON.stringify(envPath)}, "utf8")));`,
    options.source,
  ].join("\n");

  if ((options.platform ?? HostProcess.Platform.defaultValue()) === "win32") {
    const stubPath = NodePath.join(options.directory, `${options.name}-stub.mjs`);
    NodeFS.writeFileSync(stubPath, stubSource, "utf8");
    const launcherPath = NodePath.join(options.directory, `${options.name}.cmd`);
    NodeFS.writeFileSync(
      launcherPath,
      ["@echo off", `node "%~dp0${options.name}-stub.mjs" %*`, "exit /b %ERRORLEVEL%", ""].join(
        "\r\n",
      ),
      "utf8",
    );
    return launcherPath;
  }

  const launcherPath = NodePath.join(options.directory, options.name);
  const nodePath = process.execPath;
  // Linux caps shebang lines at 255 bytes and splits the interpreter path on whitespace, so a
  // long or spaced node path falls back to a shell exec with no extra parent process.
  if (!/\s/.test(nodePath) && Buffer.byteLength(nodePath, "utf8") <= 120) {
    NodeFS.writeFileSync(launcherPath, `#!${nodePath}\n${stubSource}`, "utf8");
  } else {
    const stubPath = NodePath.join(options.directory, `${options.name}-stub.mjs`);
    NodeFS.writeFileSync(stubPath, stubSource, "utf8");
    NodeFS.writeFileSync(
      launcherPath,
      ["#!/bin/sh", `exec ${shellQuote(nodePath)} ${shellQuote(stubPath)} "$@"`, ""].join("\n"),
      "utf8",
    );
  }
  NodeFS.chmodSync(launcherPath, 0o755);
  return launcherPath;
}

export function execScriptSource(options: {
  readonly scriptPath: string;
  readonly expectedArgs?: ReadonlyArray<string>;
}): string {
  return [
    'import { pathToFileURL } from "node:url";',
    "const args = process.argv.slice(2);",
    `const expected = ${JSON.stringify(options.expectedArgs ?? [])};`,
    "if (expected.some((value, index) => args[index] !== value)) {",
    '  process.stderr.write(`unexpected args: ${args.join(" ")}\\n`);',
    "  process.exit(11);",
    "}",
    `await import(pathToFileURL(${JSON.stringify(options.scriptPath)}).href);`,
    "",
  ].join("\n");
}
