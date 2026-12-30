import {
  type EnvironmentId,
  IsoDateTime,
  type OrchestratorMcpActivitySearchHit,
  type OrchestratorMcpSubagentSearchHit,
  type OrchestratorMcpThreadSearchScope,
  type TurnItemId,
  MessageId,
  OrchestrationThreadSearchSource,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import type * as Statement from "effect/sql/Statement";
import * as NodeSqliteClient from "../lib/nodeSqliteClient.ts";
import {
  EXACT_PHRASE_GAP,
  messageSearchTokens,
  foldSearchQuery,
  rankMessageMatches,
  rankSearchItems,
  messageMatcher,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "../lib/paletteSearch.ts";
import { threadSearchPullRequests } from "@hobotnica/shared/threadPullRequests";
import {
  foldedMessageSearchText,
  indexedMessageCondition,
  messageSearchText,
  nonPlaceholderMessageCondition,
  stripSearchLinkTargets,
} from "./messageSearchIndex.ts";
import { activityKind, extendedSearchSources } from "./extendedSearchIndex.ts";
import { loadOlderSettledThreadsPage } from "./ShellStream.ts";

// When the user last wrote in the thread aliased `threads`, as the clients
// rank recency; agent notices in the user role do not count.
const latestUserMessageAt = (sql: SqlClient.SqlClient) => sql`(
  SELECT messages.updated_at
  FROM orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
    AND CASE WHEN json_valid(messages.payload_json)
      THEN COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user' END
  ORDER BY messages.updated_at DESC, messages.message_id DESC
  LIMIT 1
)`;

export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

// Token lists bind as JSON arrays, so any number of them is one parameter.
const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeTokenList = Schema.encodeEffect(TokenList);
const SearchRequest = Schema.Struct({
  /** The FTS5 query, or null to scan messages instead. */
  match: Schema.NullOr(Schema.String),
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: Schema.fromJsonString(
    Schema.Array(Schema.Struct({ token: Schema.String, accentInsensitive: Schema.String })),
  ),
  /** For each short word outside ASCII, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** How many of the newest hits to read. */
  hitLimit: Schema.Number,
  through: Schema.Number,
  after: Schema.Number,
  projectIds: Schema.NullOr(TokenList),
  /** Threads the caller already lists, left out before the hit limit. */
  excludedThreadIds: TokenList,
  /** Leaves out messages whose id starts with one of these. */
  excludedMessagePrefixes: Schema.optionalKey(TokenList),
  allowedThreadIds: Schema.optionalKey(TokenList),
  includeAsyncAnswers: Schema.Boolean,
  includeArchived: Schema.Boolean,
});
const SearchRow = Schema.Struct({
  messageRowid: Schema.Number,
  messageId: MessageId,
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  textBytes: Schema.Number,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

const ThreadOpensRow = Schema.Struct({
  threadId: ThreadId,
  opens: Schema.NullOr(Schema.String),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
});
const decodeThreadOpens = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadOpens),
);

const SNIPPET_LENGTH = 240;
// The newest hits read per query. A common word stops here instead of reading
// every message, so time stays flat as history grows.
const MESSAGE_HIT_LIMIT = 2000;
const MESSAGE_BATCH_BYTES = 1024 * 1024;
const MESSAGE_BATCH_ROWS = 256;
// How many of the newest index hits the filters may pass over to fill that
// limit: a rare short word or hidden threads would otherwise read every hit.
const MESSAGE_CANDIDATE_LIMIT = 10_000;
// Without the index, how many of the newest messages a search scans.
const MESSAGE_SCAN_LIMIT = 20_000;
// One extended page reads windows of MESSAGE_HIT_LIMIT rows until it holds this many hits. Both
// numbers ignore the caller's limit, so every offset of a cursor recomputes the same window.
const EXTENDED_PAGE_HITS = 50;
const EXTENDED_PAGE_WINDOWS = 20;
const NON_ASCII = /[\u0080-\uffff]/;

/** SQLite's lower() folds ASCII only, so a short word is checked as each spelling it can match. */
function shortTokenSpellings(token: string): ReadonlyArray<string> {
  const forms = (char: string) => {
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
    return [char, char.toUpperCase(), plain, plain.toUpperCase()];
  };
  const spellings = Array.from(token).reduce<ReadonlyArray<string>>(
    (prefixes, char) => prefixes.flatMap((prefix) => forms(char).map((form) => prefix + form)),
    [""],
  );
  return [...new Set(spellings)];
}

// Latin-1 Supplement and Extended-A/B/Additional letters that fold to ASCII,
// including Romanian and Vietnamese letters SQLite's lower() leaves alone.
const accentedForms = Map.groupBy(
  [
    ...Array.from({ length: 0x250 - 0xc0 }, (_, offset) => String.fromCharCode(0xc0 + offset)),
    ...Array.from({ length: 0x1f00 - 0x1e00 }, (_, offset) => String.fromCharCode(0x1e00 + offset)),
  ].filter((char) => /^[a-z]$/.test(foldSearchQuery(char))),
  (char) => foldSearchQuery(char),
);
// Only text that may hold one of those letters (by UTF-8 lead byte) needs the GLOB:
// lower() already folds ASCII case.
const MESSAGE_HOLDS_ACCENTED_LATIN = [
  ...new Set(
    [...accentedForms.values()].flat().map((char) => Buffer.from(char).toString("hex", 0, 1)),
  ),
]
  .map((lead) => `instr(CAST(message.text AS BLOB), x'${lead}') > 0`)
  .join(" OR ");

/** A GLOB pattern for `token` anywhere, in any case and with or without Latin accents. */
function accentInsensitiveGlob(token: string): string {
  const pattern = Array.from(token, (char) => {
    const letter = foldSearchQuery(char);
    if (/^[a-z]$/.test(letter)) {
      return `[${letter}${letter.toUpperCase()}${accentedForms.get(letter)?.join("") ?? ""}]`;
    }
    return /[*?[]/.test(char) ? `[${char}]` : char;
  });
  return `*${pattern.join("")}*`;
}

/**
 * The SQL inputs for a message search, or null when the query has no token
 * long enough to search. Tokens of three or more characters go to the
 * trigram index as quoted phrases; shorter ones, and every token when the
 * index cannot serve the query, are checked as substrings of the hits.
 */
function buildMessageSearch(
  query: string,
  hasIndex: boolean,
): Omit<
  typeof SearchRequest.Type,
  | "through"
  | "after"
  | "projectIds"
  | "excludedThreadIds"
  | "excludedMessagePrefixes"
  | "includeAsyncAnswers"
  | "includeArchived"
  | "allowedThreadIds"
> | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  // Two-character CJK words are too short for trigrams.
  const indexed = hasIndex && long.every((token) => Array.from(token).length >= 3);
  const narrowing = short.filter((token) => !NON_ASCII.test(token));
  const phrases = long.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
  // An exact query's words sit together, so the index reads only hits that hold them that
  // close. The distance covers the widest phrase the matcher accepts, so it never drops a match.
  const near =
    exact && long.length > 1
      ? words.join(" ").length + (words.length - 1) * EXACT_PHRASE_GAP
      : null;
  return {
    match: !indexed ? null : near === null ? phrases : `NEAR(${phrases}, ${near})`,
    // The matcher drops most hits that hold a phrase's words but not together, so a
    // phrase reads every candidate: the newest ones would otherwise hide an older match.
    hitLimit: exact && words.length > 1 ? MESSAGE_CANDIDATE_LIMIT : MESSAGE_HIT_LIMIT,
    substrings: (indexed ? narrowing : [...long, ...narrowing]).map((token) => ({
      token,
      accentInsensitive: accentInsensitiveGlob(token),
    })),
    shortSpellings: short.filter((token) => NON_ASCII.test(token)).map(shortTokenSpellings),
  };
}

// Result rows show one line, so the match must sit near the start to be seen.
const SNIPPET_LEAD = 24;

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Up to 240 characters starting a few words before the match at `matchStart`,
 * whitespace collapsed, with ellipses where the text was cut. The client finds
 * the highlights again in the result.
 */
export function buildSearchSnippet(text: string, matchStart: number): string {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  // Cut between characters, not inside an emoji's surrogate pair.
  if (isLowSurrogate(text.charCodeAt(start))) start++;
  // Collapsing whitespace shortens the text, so read more of it.
  let rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  if (isLowSurrogate(text.charCodeAt(rawEnd))) rawEnd++;
  // Emphasis and code marks do not show in a thread either.
  const shown = text
    .slice(start, rawEnd)
    .replace(/\*\*|`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (isLowSurrogate(shown.charCodeAt(end))) end--;
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}

/**
 * A thread search may list, never a subagent, side chat or workflow step. One unreadable thread row
 * is left out instead of failing the search for every other thread.
 */
const listedThread = (
  sql: SqlClient.SqlClient,
  allowsNullDelegatedFrom: boolean,
  further: Statement.Fragment = sql``,
) => sql`CASE WHEN json_valid(threads.payload_json) THEN
    json_extract(threads.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
    AND json_extract(threads.payload_json, '$.lineage.sideChat') IS NOT 1
    AND json_extract(threads.payload_json, '$.lineage.workflowStep') IS NOT 1
    AND ${
      allowsNullDelegatedFrom
        ? sql`threads.payload_json ->> '$.delegatedFrom' IS NULL`
        : sql`json_type(threads.payload_json, '$.delegatedFrom') IS NULL`
    }
    ${further}
  ELSE 0 END`;

// Filter hidden subagents and side chats before the hit limit; JS checks word starts and ranking.
// Both paths narrow ASCII tokens with Latin-1 and Extended-A/B/Additional accent variants.
// Without FTS5 trigrams, or for two-character CJK words, scan the same eligible messages;
// accented queries and non-Latin case can still miss: "fermée"/"fermee", "ОШИБКА"/"ошибка".
export const messageHitsQuery = (
  sql: SqlClient.SqlClient,
  {
    match,
    substrings,
    shortSpellings,
    hitLimit,
    through,
    after,
    projectIds,
    excludedThreadIds,
    excludedMessagePrefixes,
    allowedThreadIds,
    includeAsyncAnswers,
    includeArchived,
  }: typeof SearchRequest.Encoded,
) => sql`
    WITH eligible AS MATERIALIZED (
      SELECT threads.thread_id, threads.project_id
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE threads.deleted_at IS NULL
        AND (${includeArchived} OR threads.archived_at IS NULL)
        AND projects.deleted_at IS NULL
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
        AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
        ${allowedThreadIds === undefined ? sql`` : sql`AND threads.thread_id IN (SELECT value FROM json_each(${allowedThreadIds}))`}
        AND ${listedThread(sql, allowedThreadIds !== undefined)}
    )
    ${
      match === null
        ? sql`
          SELECT
            messages.rowid AS "messageRowid",
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            octet_length(COALESCE(messages.search_text, messages.payload_json)) AS "textBytes",
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_projection_messages AS messages
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          -- The condition also reads the thread row, which an unlisted thread may hold unreadable.
          WHERE CASE WHEN messages.thread_id IN (SELECT thread_id FROM eligible)
              AND json_valid(messages.payload_json)
              THEN ${indexedMessageCondition(sql)} ELSE 0 END
            AND messages.rowid > ${after} AND messages.rowid <= ${through}
        `
        : sql`
          SELECT
            orchestration_v2_message_search.rowid AS "messageRowid",
            messages.message_id AS "messageId",
            messages.thread_id AS "threadId",
            eligible.project_id AS "projectId",
            messages.role AS source,
            octet_length(COALESCE(messages.search_text, messages.payload_json)) AS "textBytes",
            messages.created_at AS "messageCreatedAt"
          FROM orchestration_v2_message_search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = orchestration_v2_message_search.rowid
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE orchestration_v2_message_search MATCH ${match}
            AND orchestration_v2_message_search.rowid > ${after}
            AND orchestration_v2_message_search.rowid <= ${through}
            AND ${nonPlaceholderMessageCondition(sql)}
        `
    }
      -- Answers to an agent's question show inside its question card, where
      -- neither find nor a jump can reach them.
      AND (${includeAsyncAnswers} OR messages.message_id NOT LIKE 'async-answer:%')
      ${
        excludedMessagePrefixes === undefined
          ? sql``
          : sql`AND NOT EXISTS (
              SELECT 1 FROM json_each(${excludedMessagePrefixes}) AS prefix
              WHERE instr(messages.message_id, prefix.value) = 1
            )`
      }
      -- Nor can they reach a rolled-back turn, or a message of a stopped turn
      -- that no shown item carries, such as a queued prompt that never ran.
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = messages.run_id
          AND (
            runs.status = 'rolled_back'
            ${allowedThreadIds === undefined ? sql`` : sql`OR ${hiddenSearchRun(sql)}`}
            OR ${undeliveredCancelledSearchMessage(sql, "messages")}
          )
      )
      AND NOT EXISTS (
        -- The text read once, not once per check.
        SELECT 1 FROM (SELECT ${foldedMessageSearchText(sql)} AS text) AS message,
          json_each(${substrings}) AS substring
        WHERE instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
          AND NOT (
            (${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
            AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${shortSpellings}) AS token
        WHERE NOT EXISTS (
          SELECT 1 FROM json_each(token.value) AS spelling
          WHERE instr(${foldedMessageSearchText(sql)}, spelling.value) > 0
        )
      )
    -- The index's own rowid, so FTS5 returns hits newest first and stops at
    -- the limit; ordering by the messages table's rowid sorts every hit.
    ORDER BY "messageRowid" DESC
    LIMIT ${hitLimit + 1}
  `;

const undeliveredCancelledSearchMessage = (
  sql: SqlClient.SqlClient,
  message: "messages" | "hits",
) => sql`(
  runs.status = 'cancelled'
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items AS items
    -- Seeks orchestration_v2_projection_turn_items_message_ordinal_idx. Unary + drops the column affinity.
    WHERE items.thread_id = ${sql(message)}.thread_id
      AND items.type IN ('user_message', 'assistant_message')
      AND json_valid(items.payload_json)
      AND json_extract(items.payload_json, '$.messageId') = +${sql(message)}.message_id
      AND items.run_id = runs.run_id
      AND (
        json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
        OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
      )
  )
)`;

const hiddenSearchRun = (sql: SqlClient.SqlClient) => sql`(
  runs.status IN ('rolled_back', 'queued')
  OR (runs.status = 'cancelled' AND runs.payload_json ->> '$.startedAt' IS NULL)
)`;

type ExtendedHit =
  | typeof OrchestratorMcpActivitySearchHit.Type
  | typeof OrchestratorMcpSubagentSearchHit.Type;
type ExtendedSearchInput = OrchestrationSearchThreadsInput & {
  readonly scope: Exclude<typeof OrchestratorMcpThreadSearchScope.Type, "messages">;
  /**
   * Security boundary (SECURITY.md, "Full-history MCP search"): a thread caller searches only its
   * own thread and live local descendants, never siblings or ancestors. `null` is reserved for a
   * verified local owner, which searches every live thread.
   */
  readonly callerThreadId: ThreadId | null;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly includeArchived?: boolean | undefined;
};

const TitleCandidateRow = Schema.Struct({
  thread: Schema.fromJsonString(OrchestrationV2AppThreadJson),
  projectTitle: Schema.String,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
});

export interface ThreadSearchHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | OrchestrationThreadSearchSource;
  readonly snippet?: string;
  readonly messageCreatedAt?: string | null;
  readonly messageId?: MessageId;
  readonly hits: number;
}

type SearchCursor = NonNullable<OrchestrationSearchThreadsInput["cursor"]>;
type PageInfo = Omit<OrchestrationSearchThreadsResult, "matches">;

/**
 * Every fifth match is a message while titles last, as the palette keeps its "In messages" section.
 * A cursor holds only an offset, so this order must not depend on the page's limit.
 */
function mixTitlesAndMessages<A>(titles: readonly A[], messages: readonly A[]): readonly A[] {
  const mixed: A[] = [];
  let nextTitle = 0;
  let nextMessage = 0;
  while (nextTitle < titles.length && nextMessage < messages.length) {
    mixed.push(mixed.length % 5 === 4 ? messages[nextMessage++]! : titles[nextTitle++]!);
  }
  return [...mixed, ...titles.slice(nextTitle), ...messages.slice(nextMessage)];
}

function pageMatches<A>(
  input: OrchestrationSearchThreadsInput,
  window: { matches: readonly A[]; through: number; after: number },
  extended: { activity?: number; subagents?: number } = {},
  remaining: { activity?: number; subagents?: number } = {},
) {
  const offset = input.cursor?.offset ?? 0;
  const end = offset + (input.limit ?? 50);
  const nextCursor: SearchCursor | undefined =
    end < window.matches.length
      ? { messages: window.through, ...extended, offset: end, titles: input.cursor?.titles ?? true }
      : window.after || remaining.activity || remaining.subagents
        ? { messages: window.after, ...remaining, offset: 0, titles: false }
        : undefined;
  return {
    matches: window.matches.slice(offset, end),
    ...(nextCursor === undefined ? {} : { incomplete: true, nextCursor }),
  };
}

interface OlderSettledPage {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly nextOffset: number;
  readonly moreTitles: boolean;
}

/**
 * The newest rows of the searched threads, as rowids. Reading the threads first keeps SQLite on
 * their covering index; walking the table by rowid would read every other thread's rows too.
 */
export const extendedCandidatesQuery = (
  sql: SqlClient.SqlClient,
  {
    table,
    threadIds,
    through,
  }: { readonly table: string; readonly threadIds: string; readonly through: number },
) => sql<{ id: number }>`
    SELECT hits.rowid AS id
    FROM json_each(${threadIds}) AS searched
    CROSS JOIN ${sql(table)} AS hits
    WHERE hits.thread_id = searched.value AND hits.rowid <= ${through}
    ORDER BY hits.rowid DESC LIMIT ${MESSAGE_HIT_LIMIT * EXTENDED_PAGE_WINDOWS + 1}
  `;

/** The rowids of one window that the index matches, so only those rows are read for their text. */
export const extendedWindowCondition = (
  sql: SqlClient.SqlClient,
  {
    index,
    match,
    ids,
  }: { readonly index: string; readonly match: string; readonly ids: ReadonlyArray<number> },
) => sql`hits.rowid IN (
    SELECT value FROM json_each(${JSON.stringify(ids)})
    ${
      match.length === 0
        ? sql``
        : sql`INTERSECT SELECT rowid FROM ${sql(index)}
          WHERE ${sql(index)} MATCH ${match} AND rowid >= ${ids.at(-1) ?? 0} AND rowid <= ${ids[0] ?? 0}`
    }
  )`;

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    /** Message text matches, for clients that rank their own thread list. */
    readonly search: (
      input: OrchestrationSearchThreadsInput & {
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      },
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    readonly searchExtended: (input: ExtendedSearchInput) => Effect.Effect<
      {
        readonly matches: ReadonlyArray<ThreadSearchHit | ExtendedHit>;
        readonly backfillIncomplete?: true;
      } & PageInfo,
      ThreadSearchError
    >;
    /**
     * Title, branch, pull request, and project matches ranked as the command
     * palette ranks them, then message matches for the remaining threads.
     */
    readonly searchThreads: (
      input: OrchestrationSearchThreadsInput & {
        readonly projectId?: ProjectId | undefined;
        readonly includeArchived?: boolean | undefined;
        readonly includeAsyncAnswers?: boolean | undefined;
        /**
         * Security boundary (SECURITY.md, "Delegated wave controls"): what a wave seat may not
         * see. Applied before ranking and limits, so pages and cursors never count it.
         */
        readonly hidden?:
          | {
              /** Hidden with every fork and delegate below them. */
              readonly threadIds: ReadonlyArray<ThreadId>;
              readonly messagePrefixes: ReadonlyArray<string>;
            }
          | undefined;
      },
    ) => Effect.Effect<
      { readonly matches: ReadonlyArray<ThreadSearchHit> } & PageInfo,
      ThreadSearchError
    >;
    /**
     * The settled threads before `before` that clients omitting older settled threads should
     * receive for a query: the best title, branch, pull request and project matches, ranked as
     * the palette ranks them, then the older ones among `messageThreadIds`, in their order.
     */
    readonly searchOlderSettled: (input: {
      readonly query: string;
      readonly before: string;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      /** The caller's name for this environment, which its palette also matches. */
      readonly environmentLabel?: string | undefined;
      readonly messageThreadIds: ReadonlyArray<ThreadId>;
      readonly offset?: number | undefined;
    }) => Effect.Effect<OlderSettledPage, ThreadSearchError>;
  }
>()("hobotnica/orchestration-v2/ThreadSearch") {}

// Rows a client gets per search: enough for the shown results without sending every match.
const OLDER_SETTLED_TITLE_ROWS = 15;

// Only the fields the palette scorer reads, so an interactive search does not decode payloads.
const OlderSettledTitleRow = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  pullRequests: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadPullRequestLink))),
  linkedPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  branchPullRequest: Schema.NullOr(Schema.fromJsonString(ThreadLinkedPullRequest)),
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  projectTitle: Schema.String,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
});

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: (request) => messageHitsQuery(sql, request),
  });

  const messageBodies = SqlSchema.findAll({
    Request: Schema.Array(Schema.Number),
    Result: Schema.Struct({ message_text: Schema.String }),
    execute: (rowids) => sql`
      SELECT ${messageSearchText(sql)} AS message_text
      FROM orchestration_v2_projection_messages AS messages
      WHERE messages.rowid IN ${sql.in(rowids)}
      ORDER BY messages.rowid DESC
    `,
  });

  const threadOpens = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: ThreadOpensRow,
    execute: ({ threadIds }) => sql`
      SELECT
        threads.thread_id AS "threadId",
        json_extract(threads.payload_json, '$.opens') AS opens,
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt"
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
    `,
  });

  const titleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.NullOr(ProjectId),
      includeArchived: Schema.Boolean,
      excludedThreadIds: TokenList,
      allowedThreadIds: Schema.optionalKey(TokenList),
    }),
    Result: TitleCandidateRow,
    execute: ({ projectId, includeArchived, excludedThreadIds, allowedThreadIds }) => sql`
      SELECT
        CASE WHEN json_type(threads.payload_json, '$.delegatedFrom') = 'null'
          THEN json_remove(threads.payload_json, '$.delegatedFrom')
          ELSE threads.payload_json END AS thread,
        projects.title AS "projectTitle",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE threads.deleted_at IS NULL
        AND (${includeArchived} OR threads.archived_at IS NULL)
        AND projects.deleted_at IS NULL
        AND ${listedThread(sql, allowedThreadIds !== undefined)}
        AND (${projectId} IS NULL OR threads.project_id = ${projectId})
        AND threads.thread_id NOT IN (SELECT value FROM json_each(${excludedThreadIds}))
        ${allowedThreadIds === undefined ? sql`` : sql`AND threads.thread_id IN (SELECT value FROM json_each(${allowedThreadIds}))`}
    `,
  });

  const threadsWithDescendants = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ threadIds }) => sql`
      WITH RECURSIVE edges AS MATERIALIZED (
        SELECT thread_id, CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.parentThreadId') END AS parent_id
        FROM orchestration_v2_projection_threads
      ),
      below(id) AS (
        SELECT value FROM json_each(${threadIds})
        UNION
        SELECT edges.thread_id FROM edges JOIN below ON edges.parent_id = below.id
      )
      SELECT id FROM below
    `,
  });

  const olderSettledTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: OlderSettledTitleRow,
    execute: ({ before, projectIds }) => sql`
      SELECT
        threads.thread_id AS id,
        json_extract(threads.payload_json, '$.title') AS title,
        json_extract(threads.payload_json, '$.branch') AS branch,
        json_extract(threads.payload_json, '$.pullRequests') AS "pullRequests",
        json_extract(threads.payload_json, '$.linkedPullRequest') AS "linkedPullRequest",
        json_extract(threads.payload_json, '$.branchPullRequest') AS "branchPullRequest",
        json_extract(threads.payload_json, '$.opens') AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS "createdAt",
        projects.title AS "projectTitle",
        ${latestUserMessageAt(sql)} AS "latestUserMessageAt"
      FROM orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE threads.deleted_at IS NULL
        AND threads.archived_at IS NULL
        AND projects.deleted_at IS NULL
        AND ${listedThread(
          sql,
          false,
          sql`AND json_extract(threads.payload_json, '$.settledOverride') = 'settled'
            AND json_extract(threads.payload_json, '$.settledAt') < ${before}`,
        )}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
  });

  const olderSettledIds = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      threadIds: TokenList,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ before, threadIds, projectIds }) => sql`
      SELECT threads.thread_id AS id
      FROM orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (SELECT value FROM json_each(${threadIds}))
        AND threads.deleted_at IS NULL
        AND threads.archived_at IS NULL
        AND ${listedThread(
          sql,
          false,
          sql`AND json_extract(threads.payload_json, '$.settledOverride') = 'settled'
            AND json_extract(threads.payload_json, '$.settledAt') < ${before}`,
        )}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (SELECT value FROM json_each(${projectIds})))
    `,
  });

  const read = <A, E, R>(effect: Effect.Effect<A, E, R>, alreadyReading = false) =>
    (alreadyReading ? effect : sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly)).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadSearchError({
            operation: Schema.isSchemaError(cause) ? "decode" : "query",
            cause,
          }),
      ),
    );

  // A project scope applies before ranking, so other projects' stronger hits
  // cannot use up the limit.
  const searchMessages = Effect.fn("ThreadSearch.search")(function* (
    input: OrchestrationSearchThreadsInput & {
      readonly projectId: ProjectId | null;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      /** Threads the caller already lists, which must not use up the limit. */
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
      readonly excludedMessagePrefixes?: ReadonlyArray<string> | undefined;
      readonly allowedThreadIds?: ReadonlyArray<ThreadId> | undefined;
      /** Off for an agent's search, which has no use for the user's picks. */
      readonly picks?: boolean;
      readonly includeArchived?: boolean | undefined;
      readonly includeAsyncAnswers?: boolean | undefined;
    },
  ) {
    const scopedProjectIds =
      input.projectIds !== undefined && input.projectIds.length > 0
        ? [...input.projectIds]
        : input.projectId !== null
          ? [input.projectId]
          : null;
    // One message per thread: the best word match, then what the user wrote,
    // since that is what they remember asking, then the newest by when it was
    // written. Row order is not age: imported histories arrive in one batch.
    // Text relevance (bm25) would cost a pass over every hit in history.
    type Hit = {
      readonly row: typeof SearchRow.Type;
      readonly quality: number;
    };
    const newer = (left: Hit, right: Hit) =>
      (right.row.messageCreatedAt ?? "").localeCompare(left.row.messageCreatedAt ?? "");
    const compareHits = (left: Hit, right: Hit) =>
      right.quality - left.quality ||
      Number(left.row.source !== "user") - Number(right.row.source !== "user") ||
      newer(left, right);
    const best = new Map<ThreadId, Hit & { readonly snippet: string }>();
    // Matching messages per thread at its best quality: a thread that keeps
    // using the word ranks above a passing mention, and weaker hits ("Trust"
    // for "rust") never add to a whole word's count.
    const hitCounts = new Map<ThreadId, number>();
    const hitCount = (threadId: ThreadId) => hitCounts.get(threadId) ?? 1;
    const matchMessage = messageMatcher(input.query);
    const grade = (row: typeof SearchRow.Type, body: string) => {
      const text = stripSearchLinkTargets(body);
      const match = matchMessage(text);
      if (match === null) return;
      const current = best.get(row.threadId);
      if (current === undefined || match.quality > current.quality) {
        hitCounts.set(row.threadId, 1);
      } else if (match.quality === current.quality) {
        hitCounts.set(row.threadId, hitCount(row.threadId) + 1);
      }
      const hit = { row, quality: match.quality };
      if (current === undefined || compareHits(hit, current) < 0) {
        // Copy the short slice so V8 can release the full message between batches.
        const snippet = Buffer.from(buildSearchSnippet(text, match.offset)).toString();
        best.set(row.threadId, { ...hit, snippet });
      }
    };
    const { through, after } = yield* read(
      Effect.gen(function* () {
        const index = yield* sql`
          SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_extended_search_backfill WHERE needs_reset = 1)
        `;
        const messageSearch = buildMessageSearch(input.query, index.length > 0);
        if (!messageSearch || input.cursor?.messages === 0) return { through: 0, after: 0 };
        const through =
          input.cursor?.messages ??
          (yield* sql<{ id: number }>`
          SELECT coalesce(max(rowid), 0) AS id FROM orchestration_v2_projection_messages
        `)[0]!.id;
        // Look one candidate beyond the window, even when every candidate is filtered out.
        // Restricted searches use physical boundaries independent of other threads' search terms.
        const boundary =
          messageSearch.match === null || input.allowedThreadIds !== undefined
            ? yield* sql<{ id: number }>`
            SELECT rowid AS id FROM orchestration_v2_projection_messages WHERE rowid <= ${through}
            ORDER BY rowid DESC LIMIT 1 OFFSET ${MESSAGE_SCAN_LIMIT}`
            : yield* sql<{ id: number }>`
            SELECT rowid AS id FROM orchestration_v2_message_search
            WHERE orchestration_v2_message_search MATCH ${messageSearch.match} AND rowid <= ${through}
            ORDER BY rowid DESC LIMIT 1 OFFSET ${MESSAGE_CANDIDATE_LIMIT}`;
        const after = boundary[0]?.id ?? 0;
        const rows = yield* searchRows({
          ...messageSearch,
          through,
          after,
          includeArchived: input.includeArchived ?? false,
          includeAsyncAnswers: input.includeAsyncAnswers ?? false,
          projectIds: scopedProjectIds,
          excludedThreadIds: [...(input.excludedThreadIds ?? [])],
          ...(input.excludedMessagePrefixes === undefined
            ? {}
            : { excludedMessagePrefixes: input.excludedMessagePrefixes }),
          ...(input.allowedThreadIds === undefined
            ? {}
            : { allowedThreadIds: input.allowedThreadIds }),
        });
        const extra = rows[messageSearch.hitLimit];
        // Keep the original hit window and cursor. The stored JSON bounds the decoded
        // text when search_text is absent. A single oversized message gets its own batch.
        const end = Math.min(rows.length, messageSearch.hitLimit);
        for (let start = 0; start < end;) {
          let stop = start;
          let bytes = 0;
          while (stop < end && stop - start < MESSAGE_BATCH_ROWS) {
            bytes += rows[stop]!.textBytes;
            if (stop > start && bytes > MESSAGE_BATCH_BYTES) break;
            stop++;
          }
          const batch = rows.slice(start, stop);
          const bodies = yield* messageBodies(batch.map((row) => row.messageRowid));
          for (const [i, body] of bodies.entries()) grade(batch[i]!, body.message_text);
          start = stop;
          if (start < end) yield* Effect.yieldNow;
        }
        return { through, after: extra?.messageRowid ?? after };
      }),
      input.allowedThreadIds !== undefined,
    );
    // Ranked as clients rank them, with picks and use, before the limit cuts:
    // a thread picked for this query must come back even when it only
    // matches in a few old messages.
    const opens =
      best.size === 0
        ? []
        : yield* read(
            threadOpens({ threadIds: [...best.keys()] }),
            input.allowedThreadIds !== undefined,
          );
    const subjectById = new Map(
      opens.map((row) => [
        row.threadId,
        {
          title: "",
          activityAt: row.latestUserMessageAt === null ? null : Date.parse(row.latestUserMessageAt),
          opens: Option.getOrNull(decodeThreadOpens(row.opens)),
        },
      ]),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const ranked = rankMessageMatches(
      [...best.values()].map((hit) => ({
        ...hit,
        hits: hitCount(hit.row.threadId),
        messageCreatedAt: hit.row.messageCreatedAt,
      })),
      (hit) => subjectById.get(hit.row.threadId),
      foldSearchQuery(input.query),
      now,
      { picks: input.picks ?? true },
    );
    return {
      through,
      after,
      matches: ranked.map(({ row, snippet, quality }) => ({
        hits: hitCount(row.threadId),
        threadId: row.threadId,
        messageId: row.messageId,
        projectId: row.projectId,
        source: row.source,
        snippet,
        messageCreatedAt: row.messageCreatedAt,
        quality,
      })),
    };
  });

  const search: ThreadSearch["Service"]["search"] = (input) =>
    searchMessages({
      ...input,
      projectId: null,
      includeAsyncAnswers: false,
      includeArchived: false,
    }).pipe(Effect.map((window) => pageMatches(input, window)));

  const threadWindow = Effect.fn("ThreadSearch.searchThreads")(function* (
    input: Parameters<ThreadSearch["Service"]["searchThreads"]>[0] & {
      readonly allowedThreadIds?: ReadonlyArray<ThreadId>;
    },
  ) {
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const hiddenThreadIds =
      input.hidden === undefined || input.hidden.threadIds.length === 0
        ? []
        : (yield* read(threadsWithDescendants({ threadIds: input.hidden.threadIds }))).map(
            ({ id }) => id,
          );
    // Agents call this rarely, and a project has hundreds of threads, not
    // millions, so ranking every active thread in memory stays cheap.
    const candidates = yield* read(
      titleCandidates({
        projectId: input.projectId ?? null,
        includeArchived: input.includeArchived ?? false,
        excludedThreadIds: hiddenThreadIds,
        ...(input.allowedThreadIds === undefined
          ? {}
          : { allowedThreadIds: input.allowedThreadIds }),
      }),
      input.allowedThreadIds !== undefined,
    );
    const subjectById = new Map(
      candidates.map((row): [ThreadId, ThreadSearchSubject] => [
        row.thread.id,
        {
          id: row.thread.id,
          title: row.thread.title,
          branch: row.thread.branch,
          projectTitle: row.projectTitle,
          pullRequests: threadSearchPullRequests(row.thread),
          // Like the clients: what the user last wrote, else when the thread began.
          activityAt: Date.parse(
            row.latestUserMessageAt ?? DateTime.formatIso(row.thread.createdAt),
          ),
          opens: row.thread.opens ?? null,
        },
      ]),
    );
    const titleHits: ThreadSearchHit[] = rankSearchItems(candidates, (row, options) =>
      // An agent's search has no use for the user's palette picks.
      scoreThreadSearch(normalizedQuery, subjectById.get(row.thread.id)!, now, {
        ...options,
        picks: false,
      }),
    ).map(({ item }) => ({
      threadId: item.thread.id,
      projectId: item.thread.projectId,
      title: item.thread.title,
      source: "title",
      hits: 1,
    }));
    const shown = new Set(titleHits.map((hit) => hit.threadId));
    const { matches, through, after } = yield* searchMessages({
      ...input,
      projectId: input.projectId ?? null,
      excludedThreadIds: new Set([...shown, ...hiddenThreadIds]),
      excludedMessagePrefixes: input.hidden?.messagePrefixes,
      picks: false,
    });
    const messageHits = matches
      .filter((match) => subjectById.has(match.threadId))
      .map(({ quality: _quality, ...match }) => ({
        ...match,
        title: subjectById.get(match.threadId)!.title,
      }));
    return {
      through,
      after,
      matches:
        input.cursor?.titles === false ? messageHits : mixTitlesAndMessages(titleHits, messageHits),
    };
  });

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = (input) =>
    threadWindow(input).pipe(Effect.map((window) => pageMatches(input, window)));

  const searchExtended: ThreadSearch["Service"]["searchExtended"] = Effect.fn(
    "ThreadSearch.searchExtended",
  )((input) =>
    read(
      Effect.gen(function* () {
        const state = yield* sql<{ needs_reset: number; incomplete: number }>`
        SELECT needs_reset, high_water_rowid IS NULL OR cursor_rowid < high_water_rowid AS incomplete
        FROM orchestration_v2_extended_search_backfill
      `;
        const dirty = state.some((row) => row.needs_reset === 1);
        const backfillIncomplete = dirty || state.some((row) => row.incomplete === 1);

        // Traverse only live local child edges. Fork history is indexed at its physical source.
        const eligible = yield* sql<{ thread_id: ThreadId; parent_id: ThreadId | null }>`
        WITH RECURSIVE classified AS MATERIALIZED (
          SELECT threads.thread_id, threads.project_id,
            CASE
              WHEN threads.payload_json ->> '$.delegatedFrom.environmentId' = ${input.environmentId}
                THEN threads.payload_json ->> '$.delegatedFrom.threadId'
              WHEN threads.payload_json ->> '$.lineage.relationshipToParent' = 'subagent'
                THEN threads.payload_json ->> '$.lineage.parentThreadId'
            END AS parent_id,
            (threads.payload_json ->> '$.lineage.relationshipToParent' IS 'subagent'
              OR threads.payload_json ->> '$.delegatedFrom' IS NOT NULL) AS child
          FROM orchestration_v2_projection_threads AS threads
          JOIN projection_projects AS projects USING (project_id)
          WHERE threads.deleted_at IS NULL AND projects.deleted_at IS NULL
            AND (${input.includeArchived ?? false} OR threads.archived_at IS NULL)
            AND CASE WHEN json_valid(threads.payload_json) THEN
              threads.payload_json ->> '$.delegatedFrom' IS NULL
                OR threads.payload_json ->> '$.delegatedFrom.environmentId' = ${input.environmentId}
              ELSE 0 END
        ),
        live AS (
          -- UNION, so a corrupt parent cycle ends.
          SELECT * FROM classified WHERE child = 0
          UNION
          SELECT child.* FROM classified AS child
          JOIN live AS parent ON parent.thread_id = child.parent_id
          WHERE NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS origin
            LEFT JOIN orchestration_v2_projection_runs AS runs
              ON runs.run_id = origin.run_id AND runs.thread_id = parent.thread_id
            WHERE origin.child_thread_id = child.thread_id AND origin.thread_id = parent.thread_id
              AND (origin.status = 'rolled_back'
                OR (origin.run_id IS NOT NULL AND runs.run_id IS NULL)
                OR ${hiddenSearchRun(sql)})
          )
        ),
        authorized AS (
          SELECT * FROM live WHERE thread_id = ${input.callerThreadId}
          UNION
          SELECT child.* FROM live AS child
          JOIN authorized AS parent ON parent.thread_id = child.parent_id
        )
        SELECT thread_id, parent_id
        FROM ${input.callerThreadId === null ? sql`live` : sql`authorized`}
        WHERE (${input.projectId ?? null} IS NULL OR project_id = ${input.projectId ?? null})
      `;
        const parents = new Map(eligible.map((row) => [row.thread_id, row.parent_id]));
        const allowedThreadIds = [...parents.keys()];
        const extended: { activity?: number; subagents?: number } = {};
        const remaining: typeof extended = {};
        const corpora: ReadonlyArray<ThreadSearchHit | ExtendedHit>[] = [];
        const messages =
          input.scope === "all"
            ? yield* threadWindow({
                ...input,
                allowedThreadIds,
                includeAsyncAnswers: true,
              })
            : { matches: [], through: 0, after: 0 };
        if (input.scope === "all") corpora.push(messages.matches);

        const { words } = messageSearchTokens(input.query);
        const long = words.filter((word) => Array.from(word).length >= 3);
        const short = words.filter((word) => Array.from(word).length < 3);
        const match = long.map((word) => `"${word.replaceAll('"', '""')}"`).join(" ");
        const snippetMatch = messageMatcher(input.query);
        if (!dirty && allowedThreadIds.length > 0 && words.length > 0) {
          for (const { source, table, column, index } of extendedSearchSources) {
            const activity = source === "turn_items";
            if (input.scope !== "all" && input.scope !== (activity ? "activity" : "subagents")) {
              continue;
            }
            const text = sql`hits.${sql(column)}`;
            const threadIds = yield* encodeTokenList(
              activity
                ? allowedThreadIds
                : allowedThreadIds.filter((id) => parents.get(id) != null),
            );
            const hits: ExtendedHit[] = [];
            const idColumn = activity ? sql`hits.turn_item_id` : sql`hits.message_id`;
            const shortConditions = short.reduce(
              (
                conditions,
                token,
              ) => sql`${conditions} AND (${text} GLOB ${accentInsensitiveGlob(token)}
                  OR EXISTS (SELECT 1 FROM json_each(${JSON.stringify(shortTokenSpellings(token))})
                    WHERE instr(${text}, value) > 0))`,
              sql``,
            );
            const key = activity ? "activity" : "subagents";
            const through =
              input.cursor?.[key] ??
              (yield* sql<{ id: number }>`
              SELECT coalesce(max(rowid), 0) AS id FROM ${sql(table)}
            `)[0]!.id;
            extended[key] = through;
            // Windows count only the searched threads' rows.
            const candidates = (yield* extendedCandidatesQuery(sql, {
              table,
              threadIds,
              through,
            })).map(({ id }) => id);
            const windowRows = (ids: ReadonlyArray<number>) => sql<{
              threadId: ThreadId;
              projectId: ProjectId;
              title: string;
              id: TurnItemId | MessageId;
              kind: string;
              text: string;
            }>`
              SELECT hits.thread_id AS threadId, threads.project_id AS projectId, threads.title,
                ${idColumn} AS id,
                ${activity ? sql`hits.type` : sql`hits.role`} AS kind, ${text} AS text
              FROM ${sql(table)} AS hits
              JOIN orchestration_v2_projection_threads AS threads USING (thread_id)
              LEFT JOIN orchestration_v2_projection_runs AS runs ON runs.run_id = hits.run_id
              WHERE ${extendedWindowCondition(sql, { index, match, ids })}
                AND ${text} <> ''
                AND (hits.run_id IS NULL OR (runs.run_id IS NOT NULL AND NOT ${hiddenSearchRun(sql)}))
                ${activity ? sql`` : sql`AND ${undeliveredCancelledSearchMessage(sql, "hits")} IS NOT TRUE`}
                ${shortConditions}
              ORDER BY hits.updated_at DESC, id ASC
              LIMIT ${MESSAGE_HIT_LIMIT}
            `;
            let after = through;
            for (
              let window = 0;
              after > 0 && window < EXTENDED_PAGE_WINDOWS && hits.length < EXTENDED_PAGE_HITS;
              window++
            ) {
              const start = window * MESSAGE_HIT_LIMIT;
              const rows = yield* windowRows(candidates.slice(start, start + MESSAGE_HIT_LIMIT));
              after = candidates[start + MESSAGE_HIT_LIMIT] ?? 0;
              for (const { threadId, projectId, title, id, kind, text } of rows) {
                const accepted = snippetMatch(text);
                if (accepted === null) continue;
                const common = {
                  threadId,
                  projectId,
                  title,
                  snippet: buildSearchSnippet(text, accepted.offset),
                };
                const parentThreadId = parents.get(threadId);
                if (activity) {
                  const type = activityKind(kind);
                  if (type !== null)
                    hits.push({
                      ...common,
                      source: "activity",
                      activityKind: type,
                      turnItemId: id as TurnItemId,
                    });
                } else if (parentThreadId != null && (kind === "user" || kind === "assistant")) {
                  hits.push({
                    ...common,
                    source: "subagent",
                    childThreadId: threadId,
                    parentThreadId,
                    messageId: id as MessageId,
                    role: kind,
                  });
                }
              }
            }
            remaining[key] = after;
            corpora.push(hits);
          }
        }

        // Equal turns per corpus, with unused slots filled from the others.
        const matches: Array<ThreadSearchHit | ExtendedHit> = [];
        const longest = Math.max(0, ...corpora.map((corpus) => corpus.length));
        for (let index = 0; index < longest; index++) {
          for (const corpus of corpora) {
            const hit = corpus[index];
            if (hit !== undefined) matches.push(hit);
          }
        }
        return {
          ...pageMatches(input, { ...messages, matches }, extended, remaining),
          ...(backfillIncomplete ? { backfillIncomplete: true as const } : {}),
        };
      }),
    ),
  );

  const searchOlderSettled: ThreadSearch["Service"]["searchOlderSettled"] = Effect.fn(
    "ThreadSearch.searchOlderSettled",
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds, offset = 0 }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const candidates = yield* read(
      olderSettledTitleCandidates({ before, projectIds: projectIds ?? null }),
    );
    const subjectOf = (row: typeof OlderSettledTitleRow.Type): ThreadSearchSubject => ({
      id: row.id,
      title: row.title,
      branch: row.branch,
      projectTitle: row.projectTitle,
      environmentLabel: environmentLabel ?? null,
      pullRequests: threadSearchPullRequests({
        pullRequests: row.pullRequests ?? undefined,
        linkedPullRequest: row.linkedPullRequest,
        branchPullRequest: row.branchPullRequest,
      }),
      // Like the clients: what the user last wrote, else when the thread began.
      activityAt: Date.parse(row.latestUserMessageAt ?? row.createdAt),
      opens: Option.getOrNull(decodeThreadOpens(row.opens)),
    });
    // Picks on, as in the command palette: a thread picked for this query must make the cut.
    const ranked = rankSearchItems(candidates, (row, options) =>
      scoreThreadSearch(normalizedQuery, subjectOf(row), now, { ...options, picks: true }),
    );
    const end = offset + OLDER_SETTLED_TITLE_ROWS;
    const titleIds = ranked.slice(offset, end).map(({ item }) => item.id);
    const shown = new Set(titleIds);
    const messageCandidates = [...new Set(messageThreadIds)].filter((id) => !shown.has(id));
    const older =
      messageCandidates.length === 0
        ? new Set<ThreadId>()
        : new Set(
            (yield* read(
              olderSettledIds({
                before,
                threadIds: messageCandidates,
                projectIds: projectIds ?? null,
              }),
            )).map((row) => row.id),
          );
    // Message hits are already bounded. The rail needs a shell for every unloaded hit.
    return {
      threadIds: [...titleIds, ...messageCandidates.filter((id) => older.has(id))],
      nextOffset: Math.min(end, ranked.length),
      moreTitles: end < ranked.length,
    };
  });

  return ThreadSearch.of({ search, searchThreads, searchExtended, searchOlderSettled });
});

export const layer = Layer.effect(ThreadSearch, make);

/**
 * The client search: message hits, and with `olderSettledBefore`, the rows of the best older
 * settled matches, which shells that omit them do not hold.
 */
export const searchThreadsWithOlderSettledRows = Effect.fn(
  "ThreadSearch.searchThreadsWithOlderSettledRows",
)(function* <E1, E2, E3, E4, E5>(input: {
  readonly request: OrchestrationV2SearchThreadsInput;
  readonly search: (
    input: OrchestrationSearchThreadsInput & {
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
    },
  ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
  readonly searchOlderSettled: (
    input: Parameters<ThreadSearch["Service"]["searchOlderSettled"]>[0],
  ) => Effect.Effect<OlderSettledPage, E2>;
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
  readonly latestSequence: Effect.Effect<number, E5>;
}) {
  const { olderSettledBefore, projectIds, environmentLabel, titlesOnly, ...request } =
    input.request;
  const messages: OrchestrationV2SearchThreadsResult =
    titlesOnly === true
      ? { matches: [] }
      : yield* input.search(
          projectIds !== undefined && projectIds.length > 0 ? { ...request, projectIds } : request,
        );
  if (olderSettledBefore === undefined) return messages;
  // Ranked before the rows' transaction, so scoring never holds the shared reader.
  const { threadIds, nextOffset, moreTitles } = yield* input.searchOlderSettled({
    offset: request.cursor?.settledOffset,
    query: request.query,
    before: olderSettledBefore,
    projectIds,
    environmentLabel,
    messageThreadIds: messages.matches.map((match) => match.threadId),
  });
  const older = yield* loadOlderSettledThreadsPage({
    sql: input.sql,
    listThreads: Effect.succeed({ threadIds, counts: [] }),
    readThreads: input.readThreads,
    latestSequence: input.latestSequence,
  });
  const next =
    messages.nextCursor ?? (moreTitles ? { messages: 0, offset: 0, titles: false } : undefined);
  return {
    ...messages,
    ...(next ? { incomplete: true, nextCursor: { ...next, settledOffset: nextOffset } } : {}),
    snapshotSequence: older.snapshotSequence,
    threads: older.threads,
  };
});
