import {
  DelegatedVerdict,
  MAX_DELEGATED_RESULT_BYTES,
  type DelegatedStructuredResult,
  type NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ThreadId,
  parseGoalCommand,
} from "@hobotnica/contracts";
import { formatThreadLink } from "@hobotnica/shared/threadLinks";
import { splitsSurrogatePair } from "@hobotnica/shared/assistantCitations";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

import { truncateUtf8Head } from "./storageCaps.ts";

type OutputSchema = Readonly<Record<string, Schema.Json>>;

// A schema built from JSON Schema needs no services, which its `Schema.Top` type cannot say.
const compile = (schema: OutputSchema) =>
  Result.try(
    () =>
      SchemaRepresentation.fromJsonSchemaDocument(
        JsonSchema.fromSchemaDraft2020_12(schema),
      ) as Schema.Codec<unknown>,
  );

// The schema travels with the run to every client, and into the prompt of every turn that owes it.
const MAX_SCHEMA_CHARS = 32_000;
const schemaValidator = new Ajv2020({ validateFormats: false });

/** Why a declared output schema cannot be used, or null when it can. */
const outputSchemaProblem = (schema: OutputSchema): string | null => {
  if (JSON.stringify(schema).length > MAX_SCHEMA_CHARS) {
    return `The output schema is larger than ${MAX_SCHEMA_CHARS} characters.`;
  }
  const valid = Result.try(() => schemaValidator.validateSchema(schema));
  return Result.isSuccess(valid) && valid.success === true && Result.isSuccess(compile(schema))
    ? null
    : "The output schema is not a usable JSON Schema.";
};

/** Whether a message is a command its provider runs itself, which takes no appended instructions. */
export const isProviderCommand = (message: {
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
}): boolean =>
  (message.attachments?.length ?? 0) === 0 &&
  (["/compact", "/logout"].includes(message.text.trim().toLowerCase()) ||
    parseGoalCommand(message) !== null);

/** Why a message cannot be asked for a result under this schema, or null when it can. */
export const outputRequestProblem = (
  schema: OutputSchema,
  message: { readonly text: string; readonly attachments?: ReadonlyArray<unknown> | undefined },
): string | null =>
  isProviderCommand(message)
    ? "A command cannot be asked for a result. Ask for it in a message."
    : outputSchemaProblem(schema);

/** Appended to the turn's prompt: the agent learns the shape and how to hand the result back. */
export const outputInstructions = (schema: OutputSchema): string =>
  [
    "A program reads the result of this turn, not a person.",
    "When the work is done, call the `hobotnica_submit_output` tool once with `json` set to JSON text matching this JSON Schema:",
    JSON.stringify(schema),
    `Delegated JSON results are capped at ${MAX_DELEGATED_RESULT_BYTES.toLocaleString("en-US")} UTF-8 bytes.`,
    "If you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.",
  ].join("\n");

/** Why a submission was turned down. What did not fit is in `cause`, never in the problem. */
export interface OutputRejection {
  readonly problem: string;
  readonly cause?: unknown;
}

/** The rejection as told to whoever wrote the value: the problem, then what in it did not fit. */
export const rejectionText = (rejection: OutputRejection): string => {
  if (!(rejection.cause instanceof Error)) return rejection.problem;
  const { message } = rejection.cause;
  return `${rejection.problem}\n${message.slice(0, splitsSurrogatePair(message, 2000) ? 1999 : 2000)}`;
};

/**
 * Checks what an agent submitted against the schema its run declared. The value is kept as
 * submitted. A schema that closes its object turns down keys it does not name; an open one keeps
 * them.
 */
export const checkOutput = Effect.fn("runOutput.checkOutput")(function* (
  schema: OutputSchema,
  json: string,
) {
  const parsed = Result.try(() => JSON.parse(json) as Schema.Json);
  if (Result.isFailure(parsed)) {
    return Result.fail<OutputRejection>({ problem: "`json` is not valid JSON text." });
  }
  const compiled = compile(schema);
  if (Result.isFailure(compiled)) {
    return Result.fail<OutputRejection>({
      problem: "The output schema is not a usable JSON Schema.",
    });
  }
  const outputSchema = compiled.success;
  const decoded = yield* Schema.decodeEffect(outputSchema)(parsed.success, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(Effect.result);
  return Result.isFailure(decoded)
    ? Result.fail<OutputRejection>({
        problem: "The result does not match the schema.",
        cause: decoded.failure,
      })
    : Result.succeed(parsed.success);
});

export { MAX_DELEGATED_RESULT_BYTES };

export const delegatedOutputTooLarge = (value: Schema.Json) =>
  Buffer.byteLength(JSON.stringify(value)) > MAX_DELEGATED_RESULT_BYTES;

export function delegatedStructuredResult(
  taskId: NodeId,
  runs: ReadonlyArray<OrchestrationV2Run>,
): DelegatedStructuredResult {
  let requested = false;
  let accepted: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (
      run.status === "rolled_back" ||
      run.delegatedTaskId !== taskId ||
      run.outputSchema === undefined
    )
      continue;
    requested = true;
    if (
      run.output !== undefined &&
      (accepted === undefined || run.ordinal > accepted.ordinal) &&
      !delegatedOutputTooLarge(run.output.value)
    ) {
      accepted = run;
    }
  }
  return accepted?.output === undefined
    ? { status: requested ? "missing" : "not_requested", sourceRunId: null }
    : { status: "accepted", sourceRunId: accepted.id, value: accepted.output.value };
}

const decodeVerdict = Schema.decodeUnknownOption(DelegatedVerdict);

export function delegatedVerdict(result: DelegatedStructuredResult) {
  if (result.status !== "accepted") return {};
  const verdict = Option.getOrUndefined(decodeVerdict(result.value));
  if (verdict === undefined) return {};
  const { summary, ...fields } = verdict;
  return {
    structuredVerdict: {
      ...fields,
      ...(summary === undefined
        ? {}
        : {
            summary: summary.slice(0, splitsSurrogatePair(summary, 1500) ? 1499 : 1500),
          }),
    },
  };
}

/** The output schema of a review delegation that names none, so its result can be read as a verdict. */
export const REVIEW_OUTPUT_SCHEMA: Readonly<Record<string, Schema.Json>> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "blockersCount", "majorsCount", "minorsCount", "findings"],
  properties: {
    verdict: { enum: ["approve", "changes", "block", "warning", "neutral"] },
    summary: { type: "string", maxLength: 1500 },
    blockersCount: { type: "integer", minimum: 0 },
    majorsCount: { type: "integer", minimum: 0 },
    minorsCount: { type: "integer", minimum: 0 },
    findings: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["priority", "issue"],
        properties: {
          priority: { enum: ["blocker", "major", "minor"] },
          issue: { type: "string", maxLength: 240 },
          file: { type: "string", maxLength: 200 },
          line: { type: "integer", minimum: 1 },
          fix: { type: "string", maxLength: 400 },
        },
      },
    },
  },
};

/** The verdict of an accepted structured value, for a handle that omits the value itself. */
export function verdictHandle(result: DelegatedStructuredResult) {
  if (result.status !== "accepted") return undefined;
  const decoded = Option.getOrUndefined(decodeVerdict(result.value));
  if (decoded === undefined) return undefined;
  const { summary: _summary, ...verdict } = decoded;
  return verdict;
}

interface DelegatedWakeResult {
  readonly cancellationReason?: OrchestrationV2Subagent["cancellationReason"];
  readonly seatIndex?: number;
  readonly taskId: string | null;
  readonly childThreadId: ThreadId | null;
  readonly status: string;
  readonly label?: string;
  readonly summary?: string | null;
  readonly structuredResult?: DelegatedStructuredResult;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
  readonly workspace?: OrchestrationV2Subagent["workspace"];
}

const MAX_SUMMARY_EXCERPT_UNITS = 1_500;
const MIN_USEFUL_EXCERPT_BYTES = 256;
export const WAVE_PAGE_HINT =
  "Page with task_status({ waveId }). Add seatIndexes for up to 8 seats or use task_status({ waveId, seatIndex }) for one full result.";
export const WAVE_POINTER_LABEL_BYTES = 48;
export const WAVE_POINTER_REASON_UNITS = 160;
// A title gives up everything above this before a row, a failure reason or an excerpt loses a byte.
const WAKE_TITLE_FLOOR_BYTES = 96;

const firstNonEmptyLine = (text: string) =>
  text
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();

/** The longest prefix of `text`, at most `maxUnits` UTF-16 units and never splitting a pair, that `fits`. */
export function longestExcerpt(
  text: string,
  maxUnits: number,
  fits: (excerpt: string) => boolean,
): string | undefined {
  let best: string | undefined;
  let low = 1;
  let high = Math.min(maxUnits, text.length);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = text.slice(0, splitsSurrogatePair(text, mid) ? mid - 1 : mid);
    // A probe inside the first pair is empty; a longer prefix can still fit.
    if (candidate === "" || fits(candidate)) {
      if (candidate !== "") best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function shareBytesEvenly<T>(
  items: ReadonlyArray<T>,
  budget: number,
  fullCost: (item: T) => number,
  spend: (item: T, share: number) => number,
): number {
  let remaining = budget;
  const ordered = items
    .map((item) => ({ item, cost: fullCost(item) }))
    .toSorted((left, right) => left.cost - right.cost);
  for (const [index, { item }] of ordered.entries()) {
    remaining -= spend(item, Math.floor(remaining / (ordered.length - index)));
  }
  return remaining;
}

const statusCounts = (statuses: ReadonlyArray<string>) => {
  const counts: Record<string, number> = { total: statuses.length };
  for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
};

function worktreeCleanupHint(count: number, waveId: string): string {
  return ` ${count} settled seat${count === 1 ? "" : "s"} still hold${count === 1 ? "s" : ""} worktrees. Land their branches, then call hobotnica_worktree_cleanup({ waveId: "${waveId}" }) to remove the merged, clean ones.`;
}

export function delegatedWakeDetail(
  heading: string,
  results: ReadonlyArray<DelegatedWakeResult>,
  wave?: { readonly waveId: string; readonly partial?: boolean },
): { text: string; summaryTruncated: boolean } {
  if (wave !== undefined) return waveWake(heading, results, wave.waveId, wave.partial);
  const detail = formatDelegatedWake(heading, "", results);
  return detail.summaryTruncated
    ? formatDelegatedWake(heading, " Use task_status with taskId for full results.", results)
    : detail;
}

/** The head of `text`, at most `maxUnits` UTF-16 units, never splitting a surrogate pair. */
const headExcerpt = (text: string, maxUnits: number) =>
  text.slice(0, splitsSurrogatePair(text, maxUnits) ? maxUnits - 1 : maxUnits);
const summaryExcerpt = (summary: string) => headExcerpt(summary, MAX_SUMMARY_EXCERPT_UNITS);

/** `title` yields to a full budget; `suffix` carries hints and is never cut. */
function formatDelegatedWake(
  title: string,
  suffix: string,
  results: ReadonlyArray<DelegatedWakeResult>,
): { text: string; summaryTruncated: boolean } {
  const entries = results.map(
    ({ label, summary, structuredResult, remoteChild, workspace, seatIndex, ...result }) => {
      const ref =
        remoteChild ??
        (result.childThreadId === null
          ? null
          : { threadId: result.childThreadId, environmentId: null });
      const structured = structuredResult ?? { status: "not_requested", sourceRunId: null };
      const verdict = structuredResult === undefined ? undefined : verdictHandle(structuredResult);
      const structuredHandle =
        structured.status === "accepted"
          ? {
              status: structured.status,
              sourceRunId: structured.sourceRunId,
              valueOmitted: true,
              ...(verdict === undefined ? {} : { verdict }),
            }
          : structured;
      const core = {
        seatIndex,
        taskId: result.taskId,
        status: result.status,
        cancellationReason: result.cancellationReason,
        workspace: workspace === undefined ? undefined : { status: workspace.status },
      };
      const base = {
        seatIndex,
        taskId: core.taskId,
        childThreadId: result.childThreadId,
        label: undefined,
        status: core.status,
        cancellationReason: core.cancellationReason,
        structuredResult: structuredHandle,
        workspace:
          workspace?.status === "ready"
            ? { status: workspace.status, branch: truncateUtf8Head(workspace.branch, 96, "…") }
            : workspace === undefined
              ? undefined
              : { status: workspace.status },
      };
      const line = JSON.stringify(core);
      return {
        core,
        base,
        label,
        shortLabel: label === undefined ? undefined : truncateUtf8Head(label, 96, "…"),
        link: ref === null ? null : formatThreadLink(ref, remoteChild?.title),
        structured,
        summary: summary ?? "",
        workspace,
        line,
        bytes: Buffer.byteLength(line) + 1,
      };
    },
  );
  const overflowNotice = (count: number) => `\n...and ${count} more seats`;
  const fullHeading = `${title}${suffix}`;
  const floorTitle = truncateUtf8Head(title, WAKE_TITLE_FLOOR_BYTES, "");
  const floorHeadingBytes = Buffer.byteLength(floorTitle) + Buffer.byteLength(suffix);
  const rowsBytes = entries.reduce((sum, { bytes }) => sum + bytes, 0);
  let remaining = MAX_DELEGATED_RESULT_BYTES - floorHeadingBytes;
  if (rowsBytes > remaining) remaining -= Buffer.byteLength(overflowNotice(results.length));
  let count = 0;
  for (const { bytes } of entries) {
    if (bytes > remaining) break;
    count += 1;
    remaining -= bytes;
  }
  type Entry = (typeof entries)[number];
  let summaryTruncated = count < results.length;
  type Detail = { readonly [key: string]: unknown };
  const included: Array<Entry & { detail: Detail }> = entries
    .slice(0, count)
    .map((entry) => ({ ...entry, detail: entry.core }));
  const extraBytes = (entry: (typeof included)[number], detail: Detail) =>
    Buffer.byteLength(JSON.stringify(detail)) - Buffer.byteLength(entry.line);
  const apply = (entry: (typeof included)[number], detail: Detail) => {
    const extra = extraBytes(entry, detail);
    entry.detail = detail;
    entry.line = JSON.stringify(detail);
    return extra;
  };
  const fit = (entry: (typeof included)[number], detail: Detail) => {
    const extra = extraBytes(entry, detail);
    if (extra > remaining) {
      summaryTruncated = true;
      return;
    }
    remaining -= apply(entry, detail);
  };
  const summarized = included.filter(({ summary }) => summary !== "");
  for (const entry of included) fit(entry, entry.base);
  // Values within an even share, such as verdicts, stay inline ahead of summaries; larger ones
  // take what summaries leave, in seat order.
  const accepted = included.filter(({ structured }) => structured.status === "accepted");
  const structuredDetail = (entry: (typeof included)[number]) => ({
    ...entry.detail,
    structuredResult: entry.structured,
  });
  const structuredShare = included.length === 0 ? 0 : Math.floor(remaining / included.length);
  for (const entry of accepted) {
    if (extraBytes(entry, structuredDetail(entry)) <= structuredShare) {
      remaining -= apply(entry, structuredDetail(entry));
    }
  }
  remaining = shareBytesEvenly(
    summarized,
    remaining,
    (entry) => extraBytes(entry, { ...entry.detail, summary: summaryExcerpt(entry.summary) }),
    (entry, share) => {
      const excerpt = longestExcerpt(
        entry.summary,
        MAX_SUMMARY_EXCERPT_UNITS,
        (candidate) => extraBytes(entry, { ...entry.detail, summary: candidate }) <= share,
      );
      summaryTruncated ||= excerpt !== entry.summary;
      return excerpt === undefined ? 0 : apply(entry, { ...entry.detail, summary: excerpt });
    },
  );
  for (const entry of included) {
    if (entry.shortLabel !== undefined) fit(entry, { ...entry.detail, label: entry.shortLabel });
  }
  for (const entry of included)
    fit(entry, { ...entry.detail, label: entry.label, link: entry.link });
  for (const entry of accepted) {
    if (entry.detail.structuredResult !== entry.structured) fit(entry, structuredDetail(entry));
  }
  for (const entry of included) {
    if (entry.workspace !== undefined) fit(entry, { ...entry.detail, workspace: entry.workspace });
  }
  const heading = truncateUtf8Head(title, Buffer.byteLength(floorTitle) + remaining, "") + suffix;
  return {
    text:
      [heading, ...included.map(({ line }) => line)].join("\n") +
      (count < results.length ? overflowNotice(results.length - count) : ""),
    summaryTruncated: summaryTruncated || heading !== fullHeading,
  };
}

const decodeFindings = Schema.decodeUnknownOption(
  Schema.Struct({
    findings: Schema.Array(
      Schema.Struct({
        priority: Schema.Literals(["blocker", "major", "minor"]),
        issue: Schema.String,
        file: Schema.optionalKey(Schema.String),
        line: Schema.optionalKey(Schema.Int),
        fix: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);
const findingRank = { blocker: 0, major: 1, minor: 2 };

function waveWake(
  title: string,
  results: ReadonlyArray<DelegatedWakeResult>,
  waveId: string,
  partial = false,
) {
  const ready = results.filter(({ workspace }) => workspace?.status === "ready").length;
  const cleanup = !partial && ready > 0 ? worktreeCleanupHint(ready, waveId) : "";
  const verdicts = new Map<string, number[]>();
  let idBytes = 0;
  const rows = results.map((result, index) => {
    const { status, structuredResult, workspace, cancellationReason, seatIndex = index } = result;
    idBytes +=
      Buffer.byteLength(result.taskId ?? "") +
      2 * Buffer.byteLength(result.childThreadId ?? "") +
      Buffer.byteLength(structuredResult?.sourceRunId ?? "");
    const value = structuredResult?.status === "accepted" ? structuredResult.value : undefined;
    const review = Option.getOrUndefined(decodeVerdict(value));
    const verdict = review?.verdict;
    if (verdict !== undefined) {
      const indexes = verdicts.get(verdict) ?? [];
      indexes.push(seatIndex);
      verdicts.set(verdict, indexes);
    }
    const findings =
      review === undefined
        ? []
        : (Option.getOrUndefined(decodeFindings(value))?.findings ?? []).toSorted(
            (a, b) => findingRank[a.priority] - findingRank[b.priority],
          );
    const failed = status === "failed" || status === "interrupted" || status === "blocked";
    const summary = failed
      ? (firstNonEmptyLine(result.summary ?? "") ?? firstNonEmptyLine(review?.summary ?? ""))
      : review?.summary || result.summary;
    const core = {
      seatIndex,
      status,
      verdict,
      cancellationReason,
      workspace: workspace === undefined ? undefined : { status: workspace.status },
      structuredResult: structuredResult?.status === "missing" ? "missing" : undefined,
    };
    const label =
      result.label === undefined
        ? undefined
        : truncateUtf8Head(result.label, WAVE_POINTER_LABEL_BYTES, "…");
    return {
      core,
      label,
      failed,
      findings,
      summary: summary ?? "",
      detail: {} as Record<string, unknown>,
    };
  });
  const counts = {
    counts: statusCounts(results.map(({ status }) => status)),
    verdicts:
      verdicts.size === 0
        ? undefined
        : Object.fromEntries(
            Array.from(verdicts, ([key, seatIndexes]) => [
              key,
              { count: seatIndexes.length, seatIndexes },
            ]),
          ),
  };
  const countsLine = JSON.stringify({ waveId, ...counts });
  const suffix = verdicts.size > 0 ? cleanup + "\n" + countsLine : cleanup || ` waveId=${waveId}`;
  // A full row repeats the child id in its link. Keep the detailed form for inexpensive handles.
  if (
    idBytes <= MAX_DELEGATED_RESULT_BYTES / 4 &&
    Buffer.byteLength(suffix) < MAX_DELEGATED_RESULT_BYTES
  ) {
    const detail = formatDelegatedWake(title, suffix, results);
    if (!detail.summaryTruncated) return detail;
  }

  // A wave has at most 100 seats. Reserve their stable handles before sharing space for evidence.
  const hints = `${cleanup} Full results omitted. ${WAVE_PAGE_HINT}\n${countsLine}`;
  const floor = Buffer.byteLength(truncateUtf8Head(title, WAKE_TITLE_FLOOR_BYTES, ""));
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let left =
    MAX_DELEGATED_RESULT_BYTES -
    floor -
    Buffer.byteLength(hints) -
    rows.reduce((sum, row) => sum + 1 + bytes(row.core), 0);
  if (left < 0) {
    // Wave ids come from command ids and can themselves exceed the entire notice budget.
    const message = `Seat details omitted. ${WAVE_PAGE_HINT}\n${countsLine}`;
    return {
      text:
        Buffer.byteLength(message) <= MAX_DELEGATED_RESULT_BYTES
          ? message
          : `Wave id and seat details omitted. Use the original wave id. ${WAVE_PAGE_HINT}\n${JSON.stringify(counts)}`,
      summaryTruncated: true,
    };
  }
  type Row = (typeof rows)[number];
  // Adding a nonempty object to a JSON row replaces its two braces with one comma.
  const cost = (fields: Record<string, unknown>) => bytes(fields) - 1;
  const spend = (row: Row, fields: Record<string, unknown>) => {
    Object.assign(row.detail, fields);
    return cost(fields);
  };
  const excerpts = (selected: Row[], field: string, limit: number) => {
    left = shareBytesEvenly(
      selected,
      left,
      (row) => cost({ [field]: headExcerpt(row.summary, limit) }),
      (row, share) => {
        const excerpt = longestExcerpt(
          row.summary,
          limit,
          (part) => cost({ [field]: part }) <= share,
        );
        return excerpt === undefined ? 0 : spend(row, { [field]: excerpt });
      },
    );
  };
  const reviews = (verdict: (typeof DelegatedVerdict.Type)["verdict"]) => {
    const group = rows.filter((row) => row.core.verdict === verdict);
    left = shareBytesEvenly(
      group.filter((row) => row.findings.length > 0),
      left,
      (row) => cost({ findings: row.findings }),
      (row, share) => {
        let used = cost({ findings: [] });
        let count = 0;
        for (const finding of row.findings) {
          used += bytes(finding) + (count === 0 ? 0 : 1);
          if (used > share) break;
          count++;
        }
        if (count > 0) return spend(row, { findings: row.findings.slice(0, count) });
        const first = row.findings[0]!;
        const issue = longestExcerpt(
          first.issue,
          first.issue.length,
          (part) => cost({ issue: part }) <= share,
        );
        return issue === undefined ? 0 : spend(row, { issue });
      },
    );
    excerpts(
      group.filter((row) => !row.failed && !row.findings.length && row.summary),
      "summary",
      MAX_SUMMARY_EXCERPT_UNITS,
    );
  };
  const failures = rows.filter((row) => row.failed && row.summary);
  // Reserve a reason for each failure without letting a wave of failures hide a late block.
  const reasonBudget = Math.min(Math.floor(left / 2), failures.length * WAVE_POINTER_REASON_UNITS);
  left -= reasonBudget;
  reviews("block");
  left += reasonBudget;
  excerpts(failures, "reason", WAVE_POINTER_REASON_UNITS);
  reviews("changes");
  reviews("warning");
  reviews("approve");
  reviews("neutral");

  const prose = rows.filter((row) => !row.failed && row.core.verdict === undefined && row.summary);
  const labels = rows.filter((row) => row.label !== undefined);
  const labelBytes = labels.reduce((sum, row) => sum + cost({ label: row.label }), 0);
  const roomForProse =
    left - labelBytes >= prose.length * (MIN_USEFUL_EXCERPT_BYTES + cost({ summary: "" }));
  excerpts(
    prose.filter(
      (row) => roomForProse || Buffer.byteLength(row.summary) <= MIN_USEFUL_EXCERPT_BYTES,
    ),
    "summary",
    MAX_SUMMARY_EXCERPT_UNITS,
  );

  for (const row of labels) {
    const fields = { label: row.label };
    if (cost(fields) <= left) left -= spend(row, fields);
  }
  const heading = truncateUtf8Head(title, floor + left, "") + hints;
  return {
    text: [heading, ...rows.map(({ core, detail }) => JSON.stringify({ ...core, ...detail }))].join(
      "\n",
    ),
    summaryTruncated: true,
  };
}
