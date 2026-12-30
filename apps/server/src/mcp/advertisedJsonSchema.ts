import { ModelSelection, ModelSelectionWire } from "@hobotnica/contracts";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings, so the description
// carries those values instead. Decoding still refuses any other value.
const isNonStringEnum = (key: string, value: Json): value is Array<Json> =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch: JsonObject, key: string): Json => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.map((object) => tagOf(object, tag)) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const compact = (schema: Json): Json => {
  if (Array.isArray(schema)) return schema.map(compact);
  if (!Predicate.isObject(schema)) return schema;
  let result: JsonObject = {};
  let onlyValues: string | undefined;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) {
      onlyValues = `Only ${value.map((item) => JSON.stringify(item)).join(" or ")}.`;
      continue;
    }
    result[key] = compact(value);
  }
  if (onlyValues !== undefined) {
    result.description =
      typeof result.description === "string" ? `${result.description} ${onlyValues}` : onlyValues;
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

const copyAst = <A extends SchemaAST.AST>(ast: A, changes: Partial<A>): A =>
  Object.assign(Object.create(Object.getPrototypeOf(ast)) as A, ast, changes);

// Effect emits the encoded schema, so carry explicit descriptions across encoding links.
const restored = new WeakMap<SchemaAST.AST, SchemaAST.AST>();

const ADVERTISED_SCHEMA_KEY = "hobotnica/mcp/advertisedSchema" as const;

export const withAdvertisedSchema = <S extends Schema.Top>(schema: S, advertised: Schema.Top) =>
  schema.annotate({ [ADVERTISED_SCHEMA_KEY]: advertised.ast });

// Decode legacy provider IDs, but only invite canonical selections in new calls.
export const McpModelSelection = withAdvertisedSchema(ModelSelection, ModelSelectionWire);

const preserveDescriptions = (ast: SchemaAST.AST, inherited?: string): SchemaAST.AST => {
  const description = inherited ?? SchemaAST.resolveDescription(ast);
  const override = ast.annotations?.[ADVERTISED_SCHEMA_KEY];
  if (override !== undefined) {
    return preserveDescriptions(override as SchemaAST.AST, description);
  }
  if (ast.encoding !== undefined) {
    const [first, ...rest] = ast.encoding;
    const asLink = (link: SchemaAST.Link) =>
      new SchemaAST.Link(preserveDescriptions(link.to, description), link.transformation);
    return copyAst(ast, { encoding: [asLink(first), ...rest.map(asLink)] });
  }
  const visit = (child: SchemaAST.AST) => {
    const cached = restored.get(child);
    if (cached !== undefined) return cached;
    const restoredChild = preserveDescriptions(child);
    restored.set(child, restoredChild);
    return restoredChild;
  };
  let result = ast;
  switch (ast._tag) {
    case "Arrays":
      result = copyAst(ast, { elements: ast.elements.map(visit), rest: ast.rest.map(visit) });
      break;
    case "Objects":
      result = copyAst(ast, {
        propertySignatures: ast.propertySignatures.map(
          ({ name, type }) => new SchemaAST.PropertySignature(name, visit(type)),
        ),
        indexSignatures: ast.indexSignatures.map(
          ({ parameter, type }) => new SchemaAST.IndexSignature(parameter, visit(type)),
        ),
      });
      break;
    case "Union": {
      // Effect renders undefined as null in JSON. Drop only the omission branch of
      // Schema.optional before conversion so an explicit Schema.NullOr survives.
      const types = SchemaAST.isOptional(ast)
        ? ast.types.filter((type) => !SchemaAST.isUndefined(type))
        : ast.types;
      result = copyAst(ast, { types: types.map(visit) });
      break;
    }
    case "Suspend":
      result = copyAst(ast, { thunk: () => visit(ast.thunk()) });
      break;
  }
  return inherited === undefined
    ? result
    : Schema.make<Schema.Top>(result).annotate({ description }).ast;
};

type AdvertisedJsonSchema = ReturnType<typeof Tool.getJsonSchema>;

// Registration reads each tool's schema twice: to guard its arguments and to list it.
const advertisedSchemas = new WeakMap<Tool.Any, AdvertisedJsonSchema>();

/**
 * The advertised input schema omits redundant details from every tool listing, including
 * `additionalProperties: true`, safe-integer bounds, nested `anyOf`, JSON-string fallbacks, and
 * implicit undefined on optional properties. A tagged union of objects becomes one object.
 * Decoding still uses the full schema, so each tag's own required fields still apply.
 */
export const advertisedJsonSchema = (tool: Tool.Any): AdvertisedJsonSchema => {
  const cached = advertisedSchemas.get(tool);
  if (cached !== undefined) return cached;
  const schema = compact(
    Tool.getJsonSchemaFromSchema(Schema.make(preserveDescriptions(tool.parametersSchema.ast))),
  ) as AdvertisedJsonSchema;
  advertisedSchemas.set(tool, schema);
  return schema;
};
