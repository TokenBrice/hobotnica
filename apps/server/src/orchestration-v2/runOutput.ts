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
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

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

/** Why a declared output schema cannot be used, or null when it can. */
const outputSchemaProblem = (schema: OutputSchema): string | null =>
  JSON.stringify(schema).length > MAX_SCHEMA_CHARS
    ? `The output schema is larger than ${MAX_SCHEMA_CHARS} characters.`
    : Result.isFailure(compile(schema))
      ? "The output schema is not a usable JSON Schema."
      : null;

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
    if (run.delegatedTaskId !== taskId || run.outputSchema === undefined) continue;
    requested = true;
    if (
      run.output !== undefined &&
      run.status !== "rolled_back" &&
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
}

export function delegatedWakeDetail(
  heading: string,
  results: ReadonlyArray<DelegatedWakeResult>,
): string {
  const entries = results.map(({ summary, structuredResult, remoteChild, ...result }) => {
    const ref =
      remoteChild ??
      (result.childThreadId === null
        ? null
        : { threadId: result.childThreadId, environmentId: null });
    const structured = structuredResult ?? { status: "not_requested", sourceRunId: null };
    const base = {
      ...result,
      link: ref === null ? null : formatThreadLink(ref, remoteChild?.title),
      structuredResult:
        structured.status === "accepted"
          ? { status: structured.status, sourceRunId: structured.sourceRunId, valueOmitted: true }
          : structured,
    };
    return { base, structured, summary };
  });
  const lines = entries.map(({ base }) => JSON.stringify(base));
  let remaining = MAX_DELEGATED_RESULT_BYTES - Buffer.byteLength([heading, ...lines].join("\n"));
  const detailLines = entries.map(({ base, structured, summary }, index) => {
    let detail: Omit<typeof base, "structuredResult"> & {
      structuredResult: typeof base.structuredResult | DelegatedStructuredResult;
    } = base;
    let line = lines[index]!;
    if (structured.status === "accepted") {
      const candidate = { ...base, structuredResult: structured };
      const json = JSON.stringify(candidate);
      const extra = Buffer.byteLength(json) - Buffer.byteLength(line);
      if (extra <= remaining) {
        detail = candidate;
        line = json;
        remaining -= extra;
      }
    }
    if (summary != null && summary !== "") {
      const excerpt = summary.slice(0, splitsSurrogatePair(summary, 1500) ? 1499 : 1500);
      const json = JSON.stringify({ ...detail, summary: excerpt });
      const extra = Buffer.byteLength(json) - Buffer.byteLength(line);
      if (extra <= remaining) {
        line = json;
        remaining -= extra;
      }
    }
    return line;
  });
  return [heading, ...detailLines].join("\n");
}
