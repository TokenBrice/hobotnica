import * as HostProcess from "@hobotnica/shared/HostProcess";
import { beforeAll } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { GitCommandError } from "@hobotnica/contracts";
import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { layerNodePlatform } from "../testUtils/layers.ts";

export const originMain = { remoteName: "origin", branchName: "main" };
export const encodeGitCommandError = Schema.encodeEffect(Schema.fromJsonString(GitCommandError));

export const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-driver-test-",
});
export const makeLayerTest = () =>
  GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerServerConfig),
    Layer.provideMerge(layerNodePlatform),
  );

export const makeNonRepositoryHandle = () =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(128)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(128) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.encodeText(Stream.make("fatal: not a git repository")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

export const makeSuccessfulHandle = (stdout: string) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

export const makeFailedHandle = (stderr: string) =>
  ChildProcessSpawner.makeHandle({
    ...makeNonRepositoryHandle(),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    stderr: Stream.encodeText(Stream.make(stderr)),
  });

// Releases the lock as soon as a matching git command fails on it, before the driver retries.
export const makeDriverReleasingLock = (
  matches: (args: ReadonlyArray<string>) => boolean,
  lockPath: string,
) =>
  Effect.gen(function* () {
    const failures = yield* Ref.make(0);
    const fileSystem = yield* FileSystem.FileSystem;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* delegate.spawn(command);
        if (!ChildProcess.isStandardCommand(command) || !matches(command.args.map(String)))
          return handle;
        return ChildProcessSpawner.makeHandle({
          ...handle,
          exitCode: handle.exitCode.pipe(
            Effect.tap((exitCode) =>
              exitCode === 0
                ? Effect.void
                : Ref.update(failures, (count) => count + 1).pipe(
                    Effect.andThen(fileSystem.remove(lockPath, { force: true })),
                    Effect.orDie,
                  ),
            ),
          ),
        });
      }),
    );
    const driver = yield* makeGitVcsDriverCore().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provide(layerServerConfig),
    );
    return { driver, failures };
  });

export const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

export const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

export const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

export const gitWithStdin = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin: string,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.execute({ operation: "GitVcsDriver.test.git", cwd, args, stdin, timeoutMs: 10_000 }),
  ).pipe(Effect.map((result) => result.stdout.trim()));

// Git blocks file submodule transports (CVE-2022-39253) despite repo config; local fixtures need env permission.
export const withGitFileProtocol = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(HostProcess.Environment, (env) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
    ),
  );

export const initRepoWithCommit = (
  cwd: string,
): Effect.Effect<
  { readonly initialBranch: string },
  GitCommandError | PlatformError.PlatformError,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // Git commits whatever already sits in cwd, so only an empty one can take the shared copy.
    const empty =
      !(yield* fileSystem.exists(cwd)) || (yield* fileSystem.readDirectory(cwd)).length === 0;
    if (empty) {
      if (repoTemplate === undefined) {
        return yield* Effect.die(
          "useGitVcsDriverTestkit() must be called before initRepoWithCommit()",
        );
      }
      yield* fileSystem.copy(repoTemplate, cwd);
    } else {
      yield* commitInitialRepo(cwd);
    }
    const head = yield* fileSystem.readFileString(pathService.join(cwd, ".git", "HEAD"));
    return { initialBranch: head.trim().replace(/^ref: refs\/heads\//, "") };
  });

export const commitAll = (cwd: string, subject: string) =>
  Effect.gen(function* () {
    yield* git(cwd, ["add", "-A"]);
    yield* git(cwd, ["commit", "-q", "-m", subject]);
    return { commitSha: yield* git(cwd, ["rev-parse", "HEAD"]) };
  });

export const commitInitialRepo = (cwd: string, initArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* git(cwd, ["init", ...initArgs]);
    // Newer Git detaches auto-maintenance after commit; its lock file would race the template copy.
    yield* fileSystem.writeFileString(
      pathService.join(cwd, ".git", "config"),
      "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });

// Each test owns a full copy, including the refs and object database.
let repoTemplate: string | undefined;

export const useGitVcsDriverTestkit = () => {
  beforeAll(() =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const template = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "git-vcs-driver-template-",
      });
      yield* commitInitialRepo(template, ["--template="]);
      yield* fileSystem.makeDirectory(path.join(template, ".git", "hooks"));
      repoTemplate = template;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (repoTemplate === template) repoTemplate = undefined;
        }),
      );
    }).pipe(Effect.provide(makeLayerTest())),
  );
};
