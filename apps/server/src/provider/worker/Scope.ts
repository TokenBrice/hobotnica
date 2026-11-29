// @effect-diagnostics nodeBuiltinImport:off -- Hash the canonical state directory into a systemd unit name.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../../processRunner.ts";

export class WorkerScopeError extends Schema.TaggedError<WorkerScopeError>()("WorkerScopeError", {
  operation: Schema.Literals(["list", "launch", "fence"]),
  unit: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Cannot ${this.operation} provider worker scope ${this.unit}.`;
  }
}

const isWorkerScopeError = Schema.is(WorkerScopeError);

export const scopePrefix = (canonicalStateDir: string) =>
  `hobotnica-worker-${NodeCrypto.createHash("sha256").update(canonicalStateDir).digest("hex").slice(0, 12)}-`;

export const ownsScope = (prefix: string, unit: string) =>
  unit.startsWith(prefix) && /^[a-f0-9]{16}\.scope$/u.test(unit.slice(prefix.length));

export class WorkerScope extends Context.Service<
  WorkerScope,
  {
    readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<string>, WorkerScopeError>;
    readonly launch: (input: {
      readonly unit: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
    }) => Effect.Effect<void, WorkerScopeError>;
    readonly expectedControlGroup: (unit: string) => Effect.Effect<string, WorkerScopeError>;
    readonly fence: (
      unit: string,
      expectedControlGroup?: string,
    ) => Effect.Effect<void, WorkerScopeError>;
  }
>()("hobotnica/provider/worker/Scope/WorkerScope") {}

const workerSlice = "app-hobotnica-provider-workers.slice";
const workerSlicePath = `app.slice/app-hobotnica.slice/app-hobotnica-provider.slice/${workerSlice}`;
const UNIT_PATTERN = /^hobotnica-worker-[a-f0-9]{12}-[a-f0-9]{16}\.scope$/u;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const environment = yield* HostProcess.Environment;

  const expectedControlGroup = Effect.fn("WorkerScope.expectedControlGroup")(function* (
    unit: string,
  ) {
    if (!UNIT_PATTERN.test(unit)) return yield* new WorkerScopeError({ operation: "fence", unit });
    const shown = yield* runner
      .run({
        command: "systemctl",
        args: ["--user", "show", "--property=ControlGroup", "--value"],
        timeout: "5 seconds",
      })
      .pipe(Effect.mapError((cause) => new WorkerScopeError({ operation: "fence", unit, cause })));
    const manager = shown.stdout.trim();
    if (
      shown.code !== 0 ||
      shown.stdoutTruncated ||
      shown.stdoutInvalidUtf8 ||
      !path.isAbsolute(manager) ||
      path.normalize(manager) !== manager ||
      manager.includes("\n") ||
      manager === "/"
    )
      return yield* new WorkerScopeError({ operation: "fence", unit });
    return path.join(manager, workerSlicePath, unit);
  });

  const show = Effect.fn("WorkerScope.show")(function* (unit: string) {
    const shown = yield* runner.run({
      command: "systemctl",
      args: ["--user", "show", "--property=LoadState,ActiveState,ControlGroup", unit],
      timeout: "5 seconds",
    });
    const fields = new Map(
      Array.from(shown.stdout.matchAll(/^([^=\n]+)=(.*)$/gmu), ([, key, value]) => [key, value]),
    );
    const loadState = fields.get("LoadState");
    const activeState = fields.get("ActiveState");
    const controlGroup = fields.get("ControlGroup") ?? "";
    if (
      shown.stdoutTruncated ||
      shown.stdoutInvalidUtf8 ||
      (shown.code !== 0 && loadState !== "not-found") ||
      (loadState !== "loaded" && loadState !== "not-found") ||
      activeState === undefined ||
      (controlGroup !== "" &&
        (!controlGroup.startsWith("/") ||
          path.normalize(controlGroup) !== controlGroup ||
          path.basename(controlGroup) !== unit))
    ) {
      return yield* new WorkerScopeError({ operation: "fence", unit });
    }
    return { loadState, activeState, controlGroup };
  });

  const isEmpty = Effect.fn("WorkerScope.isEmpty")(function* (controlGroup: string) {
    yield* fs.readFileString("/sys/fs/cgroup/cgroup.controllers");
    const directory = path.join("/sys/fs/cgroup", controlGroup);
    const events = yield* fs.readFileString(path.join(directory, "cgroup.events")).pipe(
      Effect.map((contents) => /^populated 0$/mu.test(contents)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          fs.lstat(directory).pipe(
            Effect.as(false),
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(true),
            ),
          ),
      ),
    );
    return events;
  });

  return WorkerScope.of({
    expectedControlGroup,
    list: Effect.fn("WorkerScope.list")(function* (prefix) {
      const result = yield* runner
        .run({
          command: "systemctl",
          args: [
            "--user",
            "list-units",
            "--all",
            "--plain",
            "--no-legend",
            "--no-pager",
            `${prefix}*.scope`,
          ],
          timeout: "5 seconds",
        })
        .pipe(
          Effect.mapError(
            (cause) => new WorkerScopeError({ operation: "list", unit: prefix, cause }),
          ),
        );
      if (result.code !== 0 || result.stdoutTruncated || result.stdoutInvalidUtf8) {
        return yield* new WorkerScopeError({ operation: "list", unit: prefix });
      }
      return result.stdout.split("\n").flatMap((line) => {
        const unit = line.trim().split(/\s+/u, 1)[0];
        return unit !== undefined && ownsScope(prefix, unit) ? [unit] : [];
      });
    }),
    launch: Effect.fn("WorkerScope.launch")(function* ({ unit, command, args, cwd }) {
      if (!UNIT_PATTERN.test(unit) || !path.isAbsolute(command)) {
        return yield* new WorkerScopeError({ operation: "launch", unit });
      }
      yield* Effect.callback<void, WorkerScopeError>((resume) => {
        const child = NodeChildProcess.spawn(
          "systemd-run",
          [
            "--user",
            "--scope",
            "--quiet",
            "--property=TimeoutStopSec=10s",
            `--slice=${workerSlice}`,
            `--unit=${unit}`,
            "--",
            command,
            ...args,
          ],
          { cwd, env: environment, stdio: "ignore", detached: true },
        );
        child.once("spawn", () => resume(Effect.void));
        child.on("error", (cause) =>
          resume(Effect.fail(new WorkerScopeError({ operation: "launch", unit, cause }))),
        );
        child.unref();
      });
    }),
    fence: Effect.fn("WorkerScope.fence")(
      function* (unit, recordedControlGroup) {
        if (!UNIT_PATTERN.test(unit)) {
          return yield* new WorkerScopeError({ operation: "fence", unit });
        }
        const before = yield* show(unit);
        if (before.loadState === "loaded") {
          const stopped = yield* runner.run({
            command: "systemctl",
            args: ["--user", "stop", unit],
            timeout: "15 seconds",
          });
          if (stopped.code !== 0) return yield* new WorkerScopeError({ operation: "fence", unit });
        }
        const after = yield* show(unit);
        if (after.activeState !== "inactive")
          return yield* new WorkerScopeError({ operation: "fence", unit });
        const knownGroups = new Set(
          [before.controlGroup, after.controlGroup, recordedControlGroup ?? ""].filter(Boolean),
        );
        if (knownGroups.size === 0) knownGroups.add(yield* expectedControlGroup(unit));
        for (const group of knownGroups) {
          if (
            !path.isAbsolute(group) ||
            path.normalize(group) !== group ||
            path.basename(group) !== unit ||
            !(yield* isEmpty(group))
          )
            return yield* new WorkerScopeError({ operation: "fence", unit });
        }
      },
      (effect, unit) =>
        effect.pipe(
          Effect.mapError((cause) =>
            isWorkerScopeError(cause)
              ? cause
              : new WorkerScopeError({ operation: "fence", unit, cause }),
          ),
        ),
    ),
  });
});

export const layerFromRunner = Layer.effect(WorkerScope, make);
export const layer = layerFromRunner.pipe(Layer.provide(ProcessRunner.layer));
