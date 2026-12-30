import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const EXCLUDED_DEEPSEEK_MODELS = new Set(["deepseek-v4-pro"]);

export const decodeModelRoute = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

/** DeepSeek V4 Pro is retired from Hobotnica's selectable DeepSeek catalog in favor of DeepSeek Flash. */
export function isExcludedDeepSeekModel(slug: string): boolean {
  const trimmed = slug.trim();
  const route = Option.getOrUndefined(decodeModelRoute(trimmed));
  const rawModel = (route?.[1] ?? trimmed).trim().toLowerCase();
  const slashIndex = rawModel.lastIndexOf("/");
  const model = slashIndex === -1 ? rawModel : rawModel.slice(slashIndex + 1);
  return EXCLUDED_DEEPSEEK_MODELS.has(model);
}
