import type { AcpSubagentExecutedModel } from "@hobotnica/provider-acp/server/adapter";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { antigravityModelId, antigravityRequestedModel } from "./AntigravityProtocol.ts";

/** T3's title for a batch whose launch text it never saw. */
export const ANTIGRAVITY_SUBAGENT_BATCH_TITLE = "Antigravity subagent batch";

export const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/;

export interface AntigravityChildLaunch {
  readonly role: string;
  readonly prompt: string;
}

export interface BatchLaunch {
  readonly title: string | null;
  readonly prompt: string;
}

const LaunchInput = Schema.Struct({ Role: Schema.String, Prompt: Schema.String });
const SwarmAddInput = Schema.Struct({
  action: Schema.String,
  name: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  brief: Schema.optional(Schema.String),
  n: Schema.optional(Schema.Number),
  tasks: Schema.optional(Schema.Array(Schema.String)),
});
// agy 1.5 launches one child per call with a flat input; earlier releases send a batch.
const decodeLaunchInput = Schema.decodeUnknownOption(
  Schema.Union([Schema.Struct({ Subagents: Schema.NonEmptyArray(LaunchInput) }), LaunchInput]),
);
const decodeSwarmAddInput = Schema.decodeUnknownOption(SwarmAddInput);

// The tool input is untrusted; a huge `n` must not allocate a launch per requested worker.
const MAX_SWARM_ADD_LAUNCHES = 64;

function swarmAddLaunches(input: unknown): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const decoded = Option.getOrUndefined(decodeSwarmAddInput(input));
  if (decoded === undefined || decoded.action.trim().toLowerCase() !== "add") return undefined;
  const baseName = decoded.name?.trim().replace(/^@/, "") ?? "";
  const brief = decoded.brief?.trim() ?? "";
  const tasks = decoded.tasks ?? [];
  const requestedCount =
    decoded.n !== undefined && Number.isFinite(decoded.n) ? Math.trunc(decoded.n) : 0;
  const count = Math.min(Math.max(tasks.length, requestedCount, 1), MAX_SWARM_ADD_LAUNCHES);
  const roleSuffix =
    decoded.role !== undefined && decoded.role.trim().length > 0 && decoded.role !== "worker"
      ? ` (${decoded.role.trim()})`
      : "";

  if (count === 1) {
    const task = tasks[0]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : brief || task;
    return [
      {
        role: baseName.length > 0 ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt,
      },
    ];
  }

  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index]?.trim() ?? "";
    const prompt = brief.length > 0 && task.length > 0 ? `${brief}\n\n${task}` : task || brief;
    const role =
      baseName.length > 0
        ? `@${baseName}-${index + 1}${roleSuffix}`
        : `Swarm worker ${index + 1}${roleSuffix}`;
    return { role, prompt };
  });
}

const RequestedModelInput = Schema.Struct({ Model: Schema.optional(Schema.Unknown) });
const decodeRequestedModelInput = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ Subagents: Schema.NonEmptyArray(RequestedModelInput) }),
    RequestedModelInput,
  ]),
);

/** The `Model` an `invoke_subagent` call names for all its children, if one. */
export function antigravityRequestedSubagentModel(input: unknown): string | null {
  const decoded = Option.getOrUndefined(decodeRequestedModelInput(input));
  if (decoded === undefined) return null;
  const requested = new Set(
    ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) =>
      antigravityRequestedModel(entry.Model),
    ),
  );
  const [only] = requested;
  return requested.size === 1 && only !== undefined ? only : null;
}

export interface AntigravityThinkingOption {
  readonly id: string;
  /** Levels the model offers, when known. */
  readonly values?: ReadonlyArray<string> | undefined;
}

/** Model IDs the agent offers and the thinking-level option each one has, when known. */
export interface AntigravityModelCatalog {
  readonly modelIds: ReadonlyArray<string>;
  readonly thinkingOption: (model: string) => AntigravityThinkingOption | undefined;
}

const ANTIGRAVITY_THINKING_OPTION_ID = "thought_level";
const EMPTY_MODEL_CATALOG: AntigravityModelCatalog = {
  modelIds: [],
  thinkingOption: () => undefined,
};
const THINKING_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/i;
const ROUTING_SUFFIX = /-tiered$/i;

/**
 * Planner steps record a routed slug such as `gemini-4-hydrogen-tiered-high`: the model, an
 * optional routing variant, then the thinking level the step ran at. Other suffixes name models.
 */
export function antigravityExecutedModel(
  reported: unknown,
  catalog: AntigravityModelCatalog = EMPTY_MODEL_CATALOG,
): AcpSubagentExecutedModel | undefined {
  const slug = antigravityModelId(reported);
  if (slug === undefined) return undefined;
  if (catalog.modelIds.includes(slug)) return { model: slug };
  const thinking = THINKING_SUFFIX.exec(slug);
  const unthought = thinking === null ? slug : slug.slice(0, thinking.index);
  const routed = ROUTING_SUFFIX.exec(unthought);
  const model = routed === null ? unthought : unthought.slice(0, routed.index);
  const level = thinking?.[1]?.toLowerCase();
  if (level === undefined) return { model };
  const option = catalog.thinkingOption(model) ?? { id: ANTIGRAVITY_THINKING_OPTION_ID };
  return option.values !== undefined && !option.values.includes(level)
    ? { model }
    : { model, options: [{ id: option.id, value: level }] };
}

export const sameExecutedModel = (
  left: AcpSubagentExecutedModel,
  right: AcpSubagentExecutedModel,
) =>
  left.model === right.model &&
  JSON.stringify(left.options ?? []) === JSON.stringify(right.options ?? []);

/** `invoke_subagent` or native `swarm` (`action: "add"`) arguments. */
export function antigravitySubagentLaunches(
  input: unknown,
): ReadonlyArray<AntigravityChildLaunch> | undefined {
  const classic = Option.getOrUndefined(
    Option.map(decodeLaunchInput(input), (decoded) =>
      ("Subagents" in decoded ? decoded.Subagents : [decoded]).map((entry) => ({
        role: entry.Role,
        prompt: entry.Prompt,
      })),
    ),
  );
  return classic ?? swarmAddLaunches(input);
}

/** Batch title and prompt; reads match permission-prompt tool call ids against this exact text. */
export function describeAntigravitySubagentLaunches(
  launches: ReadonlyArray<AntigravityChildLaunch>,
) {
  const [only] = launches;
  return launches.length === 1 && only !== undefined
    ? { title: only.role, prompt: only.prompt }
    : {
        title: launches.map((launch) => launch.role).join(", "),
        prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join("\n\n"),
      };
}

// The runtime records each tool argument value as JSON text.
export const decodeArgument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
export const toolArguments = (args: unknown) =>
  Predicate.isObject(args)
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" ? Option.getOrElse(decodeArgument(value), () => value) : value,
        ]),
      )
    : (args ?? {});
