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
import { queryRunnerError } from "./claudeQueryErrors.ts";

// Holds many ordinary turns. A larger last record, such as one with images, takes the full read.
export const CLAUDE_TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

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

const parseEntries = (contents: string): Array<SessionStoreEntry> =>
  contents.split("\n").flatMap((line) => Option.toArray(decodeEntry(line)));

/** Lets the SDK apply its own conversation-chain rules to entries read from another Claude home. */
const storeOf = (entries: Array<SessionStoreEntry>): SessionStore => ({
  append: () => Promise.resolve(),
  load: () => Promise.resolve(entries),
});

/** Claude names a project folder after the resolved, possibly hashed, cwd, so look for the file in each. */
const findProjectFile = Effect.fn("claudeTranscriptFiles.findProjectFile")(function* (
  configDir: string,
  segments: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = path.join(configDir, "projects");
  const found: Array<string> = [];
  for (const project of yield* fileSystem.readDirectory(projects)) {
    const candidate = path.join(projects, project, ...segments);
    if (yield* fileSystem.exists(candidate)) found.push(candidate);
  }
  return found;
});

/**
 * The end of a session's conversation from the last bytes of its transcript, or undefined when that
 * window alone cannot answer: no transcript, several, or no complete message in the window.
 */
export const readClaudeSessionTail = Effect.fn("claudeTranscriptFiles.readSessionTail")(
  function* (input: { readonly configDir: string; readonly sessionId: string }) {
    if (!SAFE_FILE_ID.test(input.sessionId)) return undefined;
    const fileSystem = yield* FileSystem.FileSystem;
    const [file, ...others] = yield* findProjectFile(input.configDir, [`${input.sessionId}.jsonl`]);
    // The SDK picks between copies by working directory; leave that to it.
    if (file === undefined || others.length > 0) return undefined;
    const contents = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(file, { flag: "r" });
        const size = Number((yield* handle.stat).size);
        const start = Math.max(0, size - CLAUDE_TRANSCRIPT_TAIL_BYTES);
        yield* handle.seek(BigInt(start), "start");
        const buffer = new Uint8Array(size - start);
        let length = 0;
        while (length < buffer.length) {
          const read = Number(yield* handle.read(buffer.subarray(length)));
          if (read === 0) break;
          length += read;
        }
        const text = new TextDecoder().decode(buffer.subarray(0, length));
        // The window usually opens inside a line.
        return start === 0 ? text : text.slice(text.indexOf("\n") + 1 || text.length);
      }),
    );
    const entries = parseEntries(contents);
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
    if (!SAFE_FILE_ID.test(input.sessionId) || !SAFE_FILE_ID.test(input.agentId)) return [];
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
