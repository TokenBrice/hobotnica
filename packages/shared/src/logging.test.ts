// @effect-diagnostics nodeBuiltinImport:off -- inspects log files, permissions and symlinks on disk
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { RotatingFileSink, makeAsyncRotatingFileSink } from "./logging.ts";
import * as HostProcess from "./HostProcess.ts";
import { symlinksSupported } from "./testing/symlinks.ts";

const tempDirectories: string[] = [];

const makeTempDirectory = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-logging-"));
  tempDirectories.push(directory);
  return directory;
};

const captureError = (run: () => unknown): unknown => {
  try {
    run();
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected operation to throw");
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

effectIt.layer(NodeServices.layer)("rotating file sinks", (it) => {
  it.effect.each(["synchronous", "asynchronous"] as const)(
    "%s startup prunes only canonical rotation suffixes",
    (mode) =>
      Effect.gen(function* () {
        const directory = makeTempDirectory();
        const filePath = NodePath.join(directory, "debug.log");
        const retained = ["1", "3", "04", "4.0", "4e0", "0x4", "+4", "notes"];
        for (const suffix of [...retained, "4", "50"]) {
          NodeFS.writeFileSync(`${filePath}.${suffix}`, suffix);
        }
        const options = { filePath, maxBytes: 100, maxFiles: 3 };

        const sink =
          mode === "synchronous"
            ? new RotatingFileSink(options)
            : yield* makeAsyncRotatingFileSink(options);
        if (sink instanceof RotatingFileSink) sink.write("current");
        else yield* sink.write("current");

        expect(NodeFS.readdirSync(directory).sort()).toEqual(
          ["debug.log", ...retained.map((suffix) => `debug.log.${suffix}`)].sort(),
        );
        expect(NodeFS.readFileSync(filePath, "utf8")).toBe("current");
        for (const suffix of retained) {
          expect(NodeFS.readFileSync(`${filePath}.${suffix}`, "utf8")).toBe(suffix);
        }
      }),
  );

  it.effect("serializes concurrent appends across rotation and resumes an existing file", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "async.log");
      NodeFS.writeFileSync(`${filePath}.50`, "obsolete");
      const lines = Array.from(
        { length: 100 },
        (_, index) => `${index.toString().padStart(3, "0")}\n`,
      );
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* Effect.forEach(lines, (line) => sink.write(line), {
        concurrency: "unbounded",
        discard: true,
      });
      const resumed = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* resumed.write("100\n");
      expect(NodeFS.existsSync(`${filePath}.50`)).toBe(false);
      const backups = NodeFS.readdirSync(directory)
        .filter((name) => name.startsWith("async.log."))
        .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)));
      const contents = [...backups, "async.log"].map((name) =>
        NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      );
      expect(contents.every((chunk) => Buffer.byteLength(chunk) <= 32)).toBe(true);
      expect(contents.join("")).toBe(lines.join("") + "100\n");
    }),
  );

  it.effect("reports a failed rotation and recovers the active file size", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "recovery.log");
      NodeFS.writeFileSync(filePath, "old\n");
      const fs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 8, maxFiles: 2 }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (source, destination) =>
            ++attempts === 1
              ? fs.rename(source, NodePath.join(directory, "missing", "backup"))
              : fs.rename(source, destination),
        }),
      );
      NodeFS.writeFileSync(filePath, "x\n");
      const failed = yield* sink.write("longer\n").pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") expect(failed.failure.operation).toBe("rotate");
      yield* sink.write("newer\n");
      yield* sink.write("end\n");
      expect(NodeFS.readFileSync(`${filePath}.1`, "utf8")).toBe("x\nnewer\n");
      expect(NodeFS.readFileSync(filePath, "utf8")).toBe("end\n");
    }),
  );

  it.effect.each(["synchronous", "asynchronous"] as const)(
    "%s keeps custom logs private across rotation and refuses symlinks",
    (mode) =>
      Effect.gen(function* () {
        const directory = makeTempDirectory();
        NodeFS.chmodSync(directory, 0o755);
        const filePath = NodePath.join(directory, "custom.trace.ndjson");
        const sentinelPath = NodePath.join(directory, "sentinel");
        const permissions = (file: string) => NodeFS.statSync(file).mode & 0o777;
        NodeFS.writeFileSync(filePath, "old");
        NodeFS.chmodSync(filePath, 0o644);
        NodeFS.writeFileSync(sentinelPath, "sentinel");
        NodeFS.chmodSync(sentinelPath, 0o644);
        const options = { filePath, maxBytes: 3, maxFiles: 2, throwOnError: true };
        const open = () =>
          mode === "synchronous"
            ? Effect.sync(() => new RotatingFileSink(options)).pipe(Effect.exit)
            : makeAsyncRotatingFileSink(options).pipe(Effect.exit);
        const opened = yield* open();
        if (opened._tag === "Failure")
          throw new Error("Expected a log sink", { cause: opened.cause });
        const sink = opened.value;
        const write = (contents: string) =>
          sink instanceof RotatingFileSink
            ? Effect.sync(() => sink.write(contents))
            : sink.write(contents);
        const checkPermissions = (yield* HostProcess.Platform) !== "win32";
        if (checkPermissions) expect(permissions(filePath)).toBe(0o600);
        yield* write("new");
        if (checkPermissions) {
          expect(permissions(filePath)).toBe(0o600);
          expect(permissions(`${filePath}.1`)).toBe(0o600);
        }
        expect(NodeFS.readFileSync(`${filePath}.1`, "utf8")).toBe("old");
        if (!symlinksSupported) return;
        NodeFS.unlinkSync(filePath);
        NodeFS.symlinkSync(sentinelPath, filePath);
        expect((yield* Effect.exit(write("abc")))._tag).toBe("Failure");
        expect((yield* open())._tag).toBe("Failure");
        expect(NodeFS.lstatSync(filePath).isSymbolicLink()).toBe(true);
        if (checkPermissions) expect(permissions(sentinelPath)).toBe(0o644);
        expect(NodeFS.readFileSync(sentinelPath, "utf8")).toBe("sentinel");
      }),
  );
});

describe("RotatingFileSink", () => {
  it("never reports a rotation failure after successfully appending a chunk", () => {
    const directory = makeTempDirectory();
    const filePath = NodePath.join(directory, "log.ndjson");
    NodeFS.mkdirSync(`${filePath}.1`);
    const sink = new RotatingFileSink({
      filePath,
      maxBytes: 1,
      maxFiles: 1,
      throwOnError: true,
    });

    sink.write("oversized");

    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
    const thrown = captureError(() => sink.write("next"));
    expect(thrown).toMatchObject({ operation: "rotate", filePath });
    expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
  });
});
