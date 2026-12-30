import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AiError, Tool, Toolkit } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { cutText } from "./previewSnapshotBounds.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;
const REFUSED_NESTED_TARGET_KEYS: ReadonlySet<string> = new Set(["environmentId", "projectId"]);

const jsonObject = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;

// Some providers send the whole target object as JSON text.
const parseTargetObject = (value: unknown) =>
  jsonObject(typeof value === "string" ? Option.getOrUndefined(decodeJson(value)) : value);

/** The model-selection keys a delegate tool advertises for `target`, directly or on each wave task. */
const advertisedDelegateTargetKeys = (
  toolName: string,
  properties: Readonly<Record<string, unknown>> | undefined,
): ReadonlySet<string> | undefined => {
  const owner =
    toolName === "delegate_task"
      ? properties
      : toolName === "delegate_wave"
        ? jsonObject(jsonObject(jsonObject(properties?.tasks)?.items)?.properties)
        : undefined;
  const target = jsonObject(jsonObject(owner?.target)?.properties);
  return target === undefined ? undefined : new Set(Object.keys(target));
};

const unknownTargetKeys = (
  input: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, unknown>> | undefined,
  acceptedKeys: ReadonlySet<string> | undefined,
): Array<string> => {
  if (properties === undefined) return [];
  const unknown: Array<string> = [];
  const inspect = (value: unknown, prefix: string) => {
    const target = parseTargetObject(value);
    if (target === undefined) return;
    for (const [key, held] of Object.entries(target)) {
      if (held === undefined) continue;
      if (acceptedKeys?.has(key) === false || REFUSED_NESTED_TARGET_KEYS.has(key)) {
        unknown.push(`${prefix}.${key}`);
      }
    }
  };
  if (Object.hasOwn(properties, "target")) inspect(input.target, "target");
  if (Object.hasOwn(properties, "tasks") && Array.isArray(input.tasks)) {
    for (const [index, task] of input.tasks.entries()) {
      if (Predicate.isObject(task) && !Array.isArray(task)) {
        inspect(task.target, `tasks[${index}].target`);
      }
    }
  }
  return unknown;
};

/**
 * Rejects top-level arguments the advertised schema does not list, plus foreign routing keys on nested targets.
 * A delegate target accepts only its advertised keys, because a dropped one runs the task on another model.
 * Other nested objects stay lenient: the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const propertyMap = Predicate.isObject(properties) ? properties : undefined;
  const accepted = new Set(propertyMap ? Object.keys(propertyMap) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  const acceptedTargetKeys = advertisedDelegateTargetKeys(tool.name, propertyMap);
  const acceptedTargetText =
    acceptedTargetKeys === undefined
      ? ""
      : ` Accepted target keys: ${[...acceptedTargetKeys].join(", ")}.`;
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknownTarget = unknownTargetKeys(input, propertyMap, acceptedTargetKeys);
      const unknown = [...Object.keys(input).filter((key) => !accepted.has(key)), ...unknownTarget];
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.${unknownTarget.length === 0 ? "" : acceptedTargetText}`;
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
export const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

export const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;
