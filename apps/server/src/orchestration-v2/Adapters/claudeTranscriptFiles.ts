import {
  getSessionMessages,
  getSubagentMessages,
  type SessionStore,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { queryRunnerError } from "./claudeQueryErrors.ts";

// Holds many ordinary turns. A larger last record, such as one with images, takes the full read.
const CLAUDE_RESUME_HISTORY_TAIL_BYTES = 1024 * 1024;
// Transcript lines can exceed 100 KB; the tail only has to reach this process's last message.
export const CLAUDE_STALE_CHECK_TAIL_BYTES = 2 * 1024 * 1024;
// A long terminal exchange pushes that message out of the tail; one wider read looks for it.
export const CLAUDE_STALE_CHECK_WIDE_TAIL_BYTES = 32 * 1024 * 1024;

const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether an id from a Claude frame can name a file without leaving its folder. */
export const isSafeClaudeFileId = (id: string): boolean => SAFE_FILE_ID.test(id);

const Entry = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const decodeEntry = Schema.decodeUnknownOption(Schema.fromJsonString(Entry));
const decodeMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * The instance's own Claude home, or undefined when it uses the default one. Claude resolves a
 * relative path against its working directory.
 */
export function customClaudeConfigDir(
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
): string | undefined {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  return configured ? path.resolve(cwd ?? "", configured) : undefined;
}

const defaultClaudeConfigDir = (path: Path.Path, homeDirectory: string) =>
  path.join(homeDirectory, ".claude");

/** The Claude home the CLI uses when launched with this environment and working directory. */
export const claudeConfigDir = Effect.fnUntraced(function* (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
) {
  return (
    customClaudeConfigDir(path, environment, cwd) ??
    defaultClaudeConfigDir(path, yield* HostProcess.HomeDirectory)
  );
});

/** The Claude home the SDK reads inside a process with this environment: it does not trim the value. */
export const claudeSdkConfigDir = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
) => path.resolve(environment.CLAUDE_CONFIG_DIR ?? defaultClaudeConfigDir(path, homeDirectory));

const parseEntries = (contents: string): Array<SessionStoreEntry> =>
  contents.split("\n").flatMap((line) => Option.toArray(decodeEntry(line)));

/** Lets the SDK apply its own conversation-chain rules to entries read from another Claude home. */
const storeOf = (entries: Array<SessionStoreEntry>): SessionStore => ({
  append: () => Promise.resolve(),
  load: () => Promise.resolve(entries),
});

/**
 * Where a session file would be in each project folder, unchecked. Claude names a project folder
 * after the resolved, possibly hashed, cwd, so callers look in each and choose between copies.
 */
export const claudeProjectFileCandidates = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly configDir: string;
  readonly segments: ReadonlyArray<string>;
}) {
  const { fileSystem, path } = input;
  const projects = path.join(input.configDir, "projects");
  return (yield* fileSystem.readDirectory(projects)).map((project) =>
    path.join(projects, project, ...input.segments),
  );
});

const findProjectFile = Effect.fn("claudeTranscriptFiles.findProjectFile")(function* (
  configDir: string,
  segments: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<string> = [];
  for (const candidate of yield* claudeProjectFileCandidates({
    fileSystem,
    path,
    configDir,
    segments,
  })) {
    if (yield* fileSystem.exists(candidate)) found.push(candidate);
  }
  return found;
});

/** The whole lines in the last `maxBytes` of a file, and whether that is all of it. */
export const readClaudeFileTail = Effect.fnUntraced(function* (file: string, maxBytes: number) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fileSystem.open(file, { flag: "r" });
      const size = Number((yield* handle.stat).size);
      // Read one byte before a cut, so the first piece is empty when the window starts on a line
      // boundary and the partial line otherwise.
      const cut = size > maxBytes;
      const start = cut ? size - maxBytes - 1 : 0;
      yield* handle.seek(BigInt(start), "start");
      const buffer = new Uint8Array(size - start);
      // One read can return fewer bytes than asked, and none once a rewrite shortened the file.
      let length = 0;
      while (length < buffer.length) {
        const read = Number(yield* handle.read(buffer.subarray(length)));
        if (read === 0) break;
        length += read;
      }
      const text = new TextDecoder().decode(buffer.subarray(0, length));
      return {
        text: cut ? text.slice(text.indexOf("\n") + 1 || text.length) : text,
        wholeFile: !cut && length === buffer.length,
      };
    }),
  );
});

/**
 * The end of a session's conversation from the last bytes of its transcript, or undefined when that
 * window alone cannot answer: no transcript, several, or no complete message in the window.
 */
export const readClaudeSessionTail = Effect.fn("claudeTranscriptFiles.readSessionTail")(
  function* (input: { readonly configDir: string; readonly sessionId: string }) {
    if (!isSafeClaudeFileId(input.sessionId)) return undefined;
    const [file, ...others] = yield* findProjectFile(input.configDir, [`${input.sessionId}.jsonl`]);
    // The SDK picks between copies by working directory; leave that to it.
    if (file === undefined || others.length > 0) return undefined;
    const { text } = yield* readClaudeFileTail(file, CLAUDE_RESUME_HISTORY_TAIL_BYTES);
    const entries = parseEntries(text);
    if (entries.length === 0) return undefined;
    const messages = yield* Effect.tryPromise({
      try: () => getSessionMessages(input.sessionId, { sessionStore: storeOf(entries) }),
      catch: (cause) => queryRunnerError(cause, "getSessionMessages"),
    });
    return messages.length === 0 ? undefined : messages;
  },
);

/** A subagent's messages from a custom Claude home, which the SDK cannot read in this process. */
export const readClaudeSubagentMessages = Effect.fn("claudeTranscriptFiles.readSubagentMessages")(
  function* (input: {
    readonly configDir: string;
    readonly sessionId: string;
    readonly agentId: string;
    readonly limit?: number;
  }) {
    if (!isSafeClaudeFileId(input.sessionId) || !isSafeClaudeFileId(input.agentId)) return [];
    const fileSystem = yield* FileSystem.FileSystem;
    const [file] = yield* findProjectFile(input.configDir, [
      input.sessionId,
      "subagents",
      `agent-${input.agentId}.jsonl`,
    ]);
    if (file === undefined) return [];
    const entries = parseEntries(yield* fileSystem.readFileString(file));
    // The launch call's id lives beside the transcript; the SDK reads it from this entry in a store.
    const metadata = yield* fileSystem.readFileString(file.replace(/\.jsonl$/u, ".meta.json")).pipe(
      Effect.flatMap(decodeMetadata),
      Effect.map((fields): Array<SessionStoreEntry> => [{ type: "agent_metadata", ...fields }]),
      Effect.orElseSucceed((): Array<SessionStoreEntry> => []),
    );
    return yield* Effect.tryPromise({
      try: () =>
        getSubagentMessages(input.sessionId, input.agentId, {
          sessionStore: storeOf([...metadata, ...entries]),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        }),
      catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
    });
  },
);
