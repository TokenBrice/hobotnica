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

interface DelegatedWakeResult {
  readonly taskId: string | null;
  readonly childThreadId: ThreadId | null;
  readonly status: string;
  readonly label?: string;
  readonly summary?: string | null;
  readonly structuredResult?: DelegatedStructuredResult;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
  readonly workspace?: OrchestrationV2Subagent["workspace"];
}

export function delegatedWakeDetail(
  heading: string,
  results: ReadonlyArray<DelegatedWakeResult>,
): { text: string; summaryTruncated: boolean } {
  const detail = formatDelegatedWake(heading, results);
  return detail.summaryTruncated
    ? formatDelegatedWake(`${heading} Use task_status with taskId for full results.`, results)
    : detail;
}

function formatDelegatedWake(heading: string, results: ReadonlyArray<DelegatedWakeResult>) {
  const entries = results.map(
    ({ label, summary, structuredResult, remoteChild, workspace, ...result }) => {
      const ref =
        remoteChild ??
        (result.childThreadId === null
          ? null
          : { threadId: result.childThreadId, environmentId: null });
      const structured = structuredResult ?? { status: "not_requested", sourceRunId: null };
      const structuredHandle =
        structured.status === "accepted"
          ? { status: structured.status, sourceRunId: structured.sourceRunId, valueOmitted: true }
          : structured;
      const boundedLabel = label === undefined ? undefined : truncateUtf8Head(label, 96, "…");
      const base = {
        taskId: result.taskId,
        childThreadId: result.childThreadId,
        label: boundedLabel,
        status: result.status,
        structuredResult: structuredHandle,
        workspace:
          workspace?.status === "ready"
            ? { status: workspace.status, branch: truncateUtf8Head(workspace.branch, 96, "…") }
            : workspace === undefined
              ? undefined
              : { status: workspace.status },
      };
      const display = {
        ...base,
        label,
        link: ref === null ? null : formatThreadLink(ref, remoteChild?.title),
      };
      const line = JSON.stringify(base);
      return {
        base,
        display,
        structured,
        summary,
        workspace,
        line,
        bytes: Buffer.byteLength(line) + 1,
      };
    },
  );
  const overflowNotice = (count: number) => `\n...and ${count} more seats`;
  const baseBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const reserve =
    results.length > 0 && Buffer.byteLength(heading) + baseBytes > MAX_DELEGATED_RESULT_BYTES
      ? Buffer.byteLength(overflowNotice(results.length))
      : 0;
  const boundedHeading = truncateUtf8Head(heading, MAX_DELEGATED_RESULT_BYTES - reserve, "");
  let remaining = MAX_DELEGATED_RESULT_BYTES - reserve - Buffer.byteLength(boundedHeading);
  let count = 0;
  for (const entry of entries) {
    if (entry.bytes > remaining) break;
    count += 1;
    remaining -= entry.bytes;
  }
  let summaryTruncated = count < results.length || boundedHeading !== heading;
  const included = entries.slice(0, count).map(({ base, display, line, ...entry }) => {
    const json = JSON.stringify(display);
    const extra = Buffer.byteLength(json) - Buffer.byteLength(line);
    if (extra > remaining) {
      summaryTruncated = true;
      return { base, line, ...entry };
    }
    remaining -= extra;
    return { base: display, line: json, ...entry };
  });
  const detailEntries = included.map(({ base, structured, summary, workspace, line }) => {
    let detail: Omit<typeof base, "structuredResult"> & {
      structuredResult: typeof base.structuredResult | DelegatedStructuredResult;
      summary?: string;
    } = base;
    if (structured.status === "accepted") {
      const candidate = { ...base, structuredResult: structured };
      const json = JSON.stringify(candidate);
      const extra = Buffer.byteLength(json) - Buffer.byteLength(line);
      if (extra <= remaining) {
        detail = candidate;
        line = json;
        remaining -= extra;
      } else {
        summaryTruncated = true;
      }
    }
    if (summary != null && summary !== "") {
      const excerpt = summary.slice(0, splitsSurrogatePair(summary, 1500) ? 1499 : 1500);
      const candidate = { ...detail, summary: excerpt };
      const json = JSON.stringify(candidate);
      const extra = Buffer.byteLength(json) - Buffer.byteLength(line);
      if (extra <= remaining) {
        detail = candidate;
        line = json;
        remaining -= extra;
      }
      if (line !== json || excerpt !== summary) {
        summaryTruncated = true;
      }
    }
    return { detail, line, workspace };
  });
  const detailLines = detailEntries.map(({ detail, line, workspace }) => {
    if (workspace === undefined) return line;
    const full = JSON.stringify({ ...detail, workspace });
    const extra = Buffer.byteLength(full) - Buffer.byteLength(line);
    if (extra <= remaining) {
      remaining -= extra;
      return full;
    }
    summaryTruncated = true;
    return line;
  });
  return {
    text:
      [boundedHeading, ...detailLines].join("\n") +
      (count < results.length ? overflowNotice(results.length - count) : ""),
    summaryTruncated,
  };
}
