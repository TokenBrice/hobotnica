import type {
  GitCommandError,
  ServerSettings,
  ServerSettingsError,
  ServerSettingsPatch,
  VcsError,
  VcsProcessExitFailureKind,
} from "@hobotnica/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface SourceControlProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: "error" | "truncate" | undefined;
  readonly appendTruncationMarker?: boolean;
  /**
   * Reads a failure the generic rules cannot, such as a host CLI's sign-in hint, from its stderr.
   * Null leaves it to them.
   */
  readonly classifyFailure?: (stderr: string) => VcsProcessExitFailureKind | null;
  /** The error's detail when the command reports something it was asked for as missing. */
  readonly notFoundDetail?: string;
  /**
   * Runs sharing a key run at most `limit` at a time, for a host that throttles bursts of its CLI.
   * The first run of a key fixes its limit.
   */
  readonly concurrency?: { readonly key: string; readonly limit: number };
}

export interface SourceControlProcessOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export type SourceControlGitOutput = Omit<
  SourceControlProcessOutput,
  "stdoutInvalidUtf8" | "stderrInvalidUtf8"
>;

export class SourceControlHost extends Context.Service<
  SourceControlHost,
  {
    readonly settings: {
      /** Read fresh on each call to pick up credential changes. */
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /**
       * Like `get`, for one host kind's credential readers. A legacy secret provider reference
       * stays in place; read the field with `requireSettingsSecretLiteral` so it fails rather
       * than passing for an unset credential.
       */
      readonly getWithSecrets: (kind: string) => Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Choose and persist a patch atomically. Returning undefined skips the write. */
      readonly mutate: (
        patch: (current: ServerSettings) => ServerSettingsPatch | undefined,
      ) => Effect.Effect<boolean, ServerSettingsError>;
      /** For credentials the host obtains itself, such as a device sign-in. */
      readonly update: (
        patch: ServerSettingsPatch,
      ) => Effect.Effect<ServerSettings, ServerSettingsError>;
    };
    readonly process: {
      readonly run: (
        input: SourceControlProcessInput,
      ) => Effect.Effect<SourceControlProcessOutput, VcsError>;
    };
    readonly git: {
      readonly execute: (input: {
        readonly operation: string;
        readonly cwd: string;
        readonly args: ReadonlyArray<string>;
        readonly allowNonZeroExit?: boolean;
        readonly timeoutMs?: number;
        readonly maxOutputBytes?: number;
        readonly appendTruncationMarker?: boolean;
      }) => Effect.Effect<SourceControlGitOutput, GitCommandError>;
      /**
       * Writes to .git/config, which every worktree shares, go through these rather than
       * `execute`: the host serializes them per repository.
       */
      readonly writeConfigValue: (input: {
        readonly cwd: string;
        readonly key: string;
        readonly value: string;
      }) => Effect.Effect<void, GitCommandError>;
    };
  }
>()("@hobotnica/source-control-core/server/SourceControlHost") {}
