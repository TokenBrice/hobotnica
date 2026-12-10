import {
  DelegatedVerdict,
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
    "Delegated JSON results are capped at 16,000 UTF-8 bytes.",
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

export const MAX_DELEGATED_RESULT_BYTES = 16_000;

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

/** A seat's row in a wave too wide for excerpts. */
interface PointerRow {
  readonly seatIndex: number | undefined;
  readonly label: string | undefined;
  readonly taskId: string | null;
  readonly status: string;
  /** Set only on an accepted row whose value decodes as a verdict. */
  readonly verdict?: (typeof DelegatedVerdict.Type)["verdict"];
  readonly cancellationReason: DelegatedWakeResult["cancellationReason"];
  readonly workspace:
    | { readonly status: NonNullable<DelegatedWakeResult["workspace"]>["status"] }
    | undefined;
  /** The first non-empty line of a failed seat's result. */
  readonly failureLine: string | undefined;
}

const MAX_SUMMARY_EXCERPT_UNITS = 1_500;
// Below this even share per seat, excerpts stop being useful and a wave wake lists pointers only.
const MIN_USEFUL_EXCERPT_BYTES = 256;
export const WAVE_PAGE_HINT =
  "Page outcomes with task_status({ waveId }); read one seat in full with task_status({ waveId, seatIndex }).";
export const WAVE_POINTER_LABEL_BYTES = 48;
export const WAVE_POINTER_REASON_UNITS = 160;
// A title gives up everything above this before a row, a failure reason or an excerpt loses a byte.
const WAKE_TITLE_FLOOR_BYTES = 96;

const firstNonEmptyLine = (text: string) =>
  text
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();

/** Pointer-row keys in their wire order; JSON drops the keys whose value is `undefined`. */
const pointerLine = (row: PointerRow, taskId: string | undefined, reason: string | undefined) =>
  JSON.stringify({
    seatIndex: row.seatIndex,
    label: row.label,
    taskId,
    status: row.status,
    verdict: row.verdict,
    cancellationReason: row.cancellationReason,
    workspace: row.workspace,
    reason,
  });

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
  wave?: { readonly waveId: string },
): { text: string; summaryTruncated: boolean } {
  const ready = results.filter(({ workspace }) => workspace?.status === "ready").length;
  const cleanup = wave !== undefined && ready > 0 ? worktreeCleanupHint(ready, wave.waveId) : "";
  const detail = formatDelegatedWake(heading, cleanup, results, wave, "auto");
  if (!detail.summaryTruncated) return detail;
  const hint = detail.pointerOnly
    ? WAVE_PAGE_HINT
    : "Use task_status with taskId for full results.";
  const { text, summaryTruncated } = formatDelegatedWake(
    heading,
    `${cleanup} ${hint}`,
    results,
    wave,
    detail.pointerOnly ? "pointer" : "detail",
  );
  return { text, summaryTruncated };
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
  wave: { readonly waveId: string } | undefined,
  mode: "auto" | "pointer" | "detail",
): { text: string; summaryTruncated: boolean; pointerOnly: boolean } {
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
      const pointerRow: PointerRow = {
        seatIndex,
        label:
          label === undefined ? undefined : truncateUtf8Head(label, WAVE_POINTER_LABEL_BYTES, "…"),
        taskId: result.taskId,
        status: result.status,
        ...(verdict === undefined ? {} : { verdict: verdict.verdict }),
        cancellationReason: result.cancellationReason,
        workspace: workspace === undefined ? undefined : { status: workspace.status },
        failureLine: result.status === "failed" ? firstNonEmptyLine(summary ?? "") : undefined,
      };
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
        pointerRow,
        pointerBytes: Buffer.byteLength(pointerLine(pointerRow, undefined, undefined)) + 1,
      };
    },
  );
  const overflowNotice = (count: number) => `\n...and ${count} more seats`;
  const fullHeading = `${title}${suffix}`;
  const floorTitle = truncateUtf8Head(title, WAKE_TITLE_FLOOR_BYTES, "");
  const floorHeadingBytes = Buffer.byteLength(floorTitle) + Buffer.byteLength(suffix);
  /** Fits as many `rows`, by their `bytes`, as `reserved` bytes leave room for beside the smallest heading. */
  const layout = (reserved: number, rows: ReadonlyArray<{ readonly bytes: number }>) => {
    const rowsBytes = rows.reduce((sum, { bytes }) => sum + bytes, 0);
    const overflowing = rowsBytes + reserved + floorHeadingBytes > MAX_DELEGATED_RESULT_BYTES;
    const reserve =
      reserved + (overflowing ? Buffer.byteLength(overflowNotice(results.length)) : 0);
    let remaining = MAX_DELEGATED_RESULT_BYTES - reserve - floorHeadingBytes;
    let count = 0;
    for (const { bytes } of rows) {
      if (bytes > remaining) break;
      count += 1;
      remaining -= bytes;
    }
    return { count, remaining };
  };
  /** The heading after everything that outranks the title took from `left`, and what it left. */
  const headingWithin = (left: number) => {
    const heading = `${truncateUtf8Head(title, Buffer.byteLength(floorTitle) + left, "")}${suffix}`;
    return { heading, left: left - (Buffer.byteLength(heading) - floorHeadingBytes) };
  };
  const text = (
    heading: string,
    count: number,
    prefix: ReadonlyArray<string>,
    lines: ReadonlyArray<string>,
  ) =>
    [heading, ...prefix, ...lines].join("\n") +
    (count < results.length ? overflowNotice(results.length - count) : "");
  type Entry = (typeof entries)[number];
  type Fitted = {
    readonly entry: Entry;
    taskId: string | undefined;
    reason: string | undefined;
  };
  const fittedBytes = (fitted: Fitted, taskId = fitted.taskId, reason = fitted.reason) =>
    Buffer.byteLength(pointerLine(fitted.entry.pointerRow, taskId, reason));
  const pointer = () => {
    const countsLine = JSON.stringify({
      waveId: wave?.waveId,
      counts: statusCounts(results.map(({ status }) => status)),
    });
    const { count, remaining } = layout(
      Buffer.byteLength(countsLine) + 1,
      entries.map(({ pointerBytes }) => ({ bytes: pointerBytes })),
    );
    const rows: Array<Fitted> = entries
      .slice(0, count)
      .map((entry) => ({ entry, taskId: undefined, reason: undefined }));
    // A reason says what went wrong; a task id only says where to look, so it takes what is left.
    const failed = rows.flatMap((row) => {
      const { failureLine } = row.entry.pointerRow;
      return failureLine === undefined ? [] : [{ failureLine, row }];
    });
    const reasonBytes = (row: Fitted, reason: string) =>
      fittedBytes(row, undefined, reason) - fittedBytes(row);
    let left = shareBytesEvenly(
      failed,
      remaining,
      ({ failureLine, row }) =>
        reasonBytes(row, headExcerpt(failureLine, WAVE_POINTER_REASON_UNITS)),
      ({ failureLine, row }, share) => {
        const reason = longestExcerpt(
          failureLine,
          WAVE_POINTER_REASON_UNITS,
          (candidate) => reasonBytes(row, candidate) <= share,
        );
        if (reason === undefined) return 0;
        const extra = reasonBytes(row, reason);
        row.reason = reason;
        return extra;
      },
    );
    // The title takes what the reasons leave before a task id does.
    const titled = headingWithin(left);
    let spare = titled.left;
    for (const row of rows) {
      const { status, taskId } = row.entry.pointerRow;
      if (status === "completed" || taskId === null) continue;
      const extra = fittedBytes(row, taskId, row.reason) - fittedBytes(row);
      if (extra > spare) continue;
      spare -= extra;
      row.taskId = taskId;
    }
    return {
      text: text(
        titled.heading,
        count,
        [countsLine],
        rows.map((row) => pointerLine(row.entry.pointerRow, row.taskId, row.reason)),
      ),
      summaryTruncated: true,
      pointerOnly: true,
    };
  };
  if (mode === "pointer" && wave !== undefined) return pointer();
  const { count, remaining: fitted } = layout(0, entries);
  let remaining = fitted;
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
  const baseCost = included.reduce(
    (sum, entry) => sum + Math.max(0, extraBytes(entry, entry.base)),
    0,
  );
  if (
    mode === "auto" &&
    wave !== undefined &&
    (count < results.length ||
      (summarized.length > 0 &&
        (remaining - baseCost) / summarized.length < MIN_USEFUL_EXCERPT_BYTES))
  ) {
    return pointer();
  }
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
  const { heading } = headingWithin(remaining);
  summaryTruncated ||= heading !== fullHeading;
  return {
    text: text(
      heading,
      count,
      [],
      included.map(({ line }) => line),
    ),
    summaryTruncated,
    pointerOnly: false,
  };
}
