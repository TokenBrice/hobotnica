import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";

import { makeAsyncRotatingFileSink, withLogRotationLock } from "./logging.ts";
import * as HostProcess from "./HostProcess.ts";
import { symlinksSupported } from "./testing/symlinks.ts";

const tempDirectories: string[] = [];

const makeTempDirectory = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-logging-"));
  tempDirectories.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

effectIt.layer(NodeServices.layer)("rotating file sinks", (it) => {
  it.effect("prunes only canonical rotation suffixes at startup", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "debug.log");
      const retained = ["1", "3", "04", "4.0", "4e0", "0x4", "+4", "notes"];
      for (const suffix of [...retained, "4", "50"]) {
        NodeFS.writeFileSync(`${filePath}.${suffix}`, suffix);
      }
      const options = { filePath, maxBytes: 100, maxFiles: 3 };

      const sink = yield* makeAsyncRotatingFileSink(options);
      yield* sink.write("current");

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

  it.effect("keeps cleanup out of an in-progress rotation", () =>
    Effect.gen(function* () {
      const filePath = NodePath.join(makeTempDirectory(), "server.log");
      NodeFS.writeFileSync(filePath, "old");
      NodeFS.writeFileSync(`${filePath}.1`, "expired");
      const fs = yield* FileSystem.FileSystem;
      const renaming = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 3, maxFiles: 1 }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          rename: (source, target) =>
            Deferred.succeed(renaming, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(fs.rename(source, target)),
            ),
        }),
      );
      const rotation = yield* sink.write("new").pipe(Effect.forkChild);
      yield* Deferred.await(renaming);
      const cleanup = yield* Effect.sync(() => NodeFS.readFileSync(`${filePath}.1`, "utf8")).pipe(
        withLogRotationLock,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(rotation);
      expect(yield* Fiber.join(cleanup)).toBe("old");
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

  it.effect("keeps custom logs private across rotation and refuses symlinks", () =>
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
      const open = () => makeAsyncRotatingFileSink({ filePath, maxBytes: 3, maxFiles: 2 });
      const sink = yield* open();
      const checkPermissions = (yield* HostProcess.Platform) !== "win32";
      if (checkPermissions) expect(permissions(filePath)).toBe(0o600);
      yield* sink.write("new");
      if (checkPermissions) {
        expect(permissions(filePath)).toBe(0o600);
        expect(permissions(`${filePath}.1`)).toBe(0o600);
      }
      expect(NodeFS.readFileSync(`${filePath}.1`, "utf8")).toBe("old");
      if (!symlinksSupported) return;
      NodeFS.unlinkSync(filePath);
      NodeFS.symlinkSync(sentinelPath, filePath);
      expect((yield* Effect.exit(sink.write("abc")))._tag).toBe("Failure");
      expect((yield* Effect.exit(open()))._tag).toBe("Failure");
      expect(NodeFS.lstatSync(filePath).isSymbolicLink()).toBe(true);
      if (checkPermissions) expect(permissions(sentinelPath)).toBe(0o644);
      expect(NodeFS.readFileSync(sentinelPath, "utf8")).toBe("sentinel");
    }),
  );

  it.effect("never reports a rotation failure after successfully appending a chunk", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "log.ndjson");
      // Not empty, since removing a file also removes an empty directory in its place.
      NodeFS.mkdirSync(`${filePath}.1/kept`, { recursive: true });
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 1, maxFiles: 1 });

      yield* sink.write("oversized");

      expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
      const result = yield* sink.write("next").pipe(Effect.result);
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "rotate", filePath } });
      expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
    }),
  );
});
