#!/usr/bin/env node

import { pipe } from "effect/Function";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { make as makeJsonSchemaGenerator } from "@effect/openapi-generator/JsonSchemaGenerator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Allowlist from "./allowlist.ts";

const UPSTREAM_REF = "687a119f0fcaace47e1f1abcc77cec6c813fd6da";
const USER_AGENT = "effect-codex-app-server-generator";
const GITHUB_API_BASE =
  "https://api.github.com/repos/openai/codex/contents/codex-rs/app-server-protocol";

const GithubContentEntries = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    path: Schema.String,
    download_url: Schema.NullOr(Schema.String),
    type: Schema.String,
  }),
);
type GithubContentEntry = (typeof GithubContentEntries.Type)[number];

const JsonSchemaDocument = Schema.StructWithRest(
  Schema.Struct({
    definitions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const decodeGithubContentEntries = Schema.decodeEffect(Schema.fromJsonString(GithubContentEntries));
const decodeJsonSchemaDocument = Schema.decodeEffect(Schema.fromJsonString(JsonSchemaDocument));

interface GeneratedPaths {
  readonly generatedDir: string;
  readonly schemaOutputPath: string;
  readonly metaOutputPath: string;
}

interface MethodEntry {
  readonly method: string;
  readonly paramsType?: string;
}

interface JsonSchemaFile {
  readonly namespace?: string;
  readonly exportName: string;
  readonly downloadUrl: string;
  readonly qualifiedName: string;
}

class GeneratorError extends Schema.TaggedError<GeneratorError>()("GeneratorError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

// Codex leaves experimental requests out of its published schema.
const ManualClientRequests: ReadonlyArray<MethodEntry> = [
  { method: "thread/settings/update", paramsType: "ThreadSettingsUpdateParams" },
];

const ManualSchemas: Record<string, Schema.Json> = {
  ThreadSettingsUpdateParams: {
    type: "object",
    title: "ThreadSettingsUpdateParams",
    properties: {
      threadId: { type: "string" },
      serviceTier: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
    },
    required: ["threadId"],
  },
  ThreadSettingsUpdateResponse: {
    type: "object",
    title: "ThreadSettingsUpdateResponse",
  },
};

// Hobotnica only uses the plan for labels, so an unknown slug must not fail the whole
// `account/read` decode and take the provider down with it.
const DefinitionOverrides: Record<string, Schema.Json> = {
  PlanType: { type: "string" },
  // Newer Codex releases add hook events (e.g. `preModelRequest`); a closed enum drops their notifications.
  HookEventName: { type: "string" },
  // Newer custom Codex binaries emit partial answers before additional tools or text.
  MessagePhase: {
    description:
      'Classifies an assistant message as interim commentary or final answer text.\n\nProviders do not emit this consistently, so callers must treat `None` as "phase unknown" and keep compatibility behavior for legacy models.',
    oneOf: [
      {
        type: "string",
        enum: ["commentary"],
        description:
          "Mid-turn assistant text (for example preamble/progress narration).\n\nAdditional tool calls or assistant output may follow before turn completion.",
      },
      {
        type: "string",
        enum: ["partial_answer"],
        description: "Stable answer text that may be followed by more assistant output or tools.",
      },
      {
        type: "string",
        enum: ["final_answer"],
        description: "The assistant's terminal answer text for the current turn.",
      },
    ],
  },
};

// Codex sends error codes this ref does not list yet (e.g. `modelNotFound`). A closed enum
// fails the whole notification decode, which drops a failed `turn/completed` and leaves the turn running.
const OpenStringEnumDefinitions = new Set(["CodexErrorInfo"]);

function openStringEnum(schema: Schema.Json): Schema.Json {
  if (!isJsonSchemaNode(schema) || !Array.isArray(schema.oneOf)) return schema;
  return {
    ...schema,
    oneOf: schema.oneOf.map((variant: Schema.Json) =>
      isJsonSchemaNode(variant) && variant.type === "string" && Array.isArray(variant.enum)
        ? { type: "string" }
        : variant,
    ),
  };
}

// Newer Codex identifies a generated image by `fileId` and omits the inline `result`.
// Requiring `result` fails the whole notification decode and drops the finished image.
function acceptImageFileIds(schema: Schema.Json): Schema.Json {
  if (!isJsonSchemaNode(schema) || !Array.isArray(schema.oneOf)) return schema;
  return {
    ...schema,
    oneOf: schema.oneOf.map((variant: Schema.Json) => {
      if (
        !isJsonSchemaNode(variant) ||
        !isJsonSchemaNode(variant.properties) ||
        !isJsonSchemaNode(variant.properties.type) ||
        !Array.isArray(variant.properties.type.enum) ||
        !variant.properties.type.enum.includes("imageGeneration") ||
        !Array.isArray(variant.required)
      ) {
        return variant;
      }
      return {
        ...variant,
        properties: { ...variant.properties, fileId: { type: "string" } },
        required: variant.required.filter((key: Schema.Json) => key !== "result"),
      };
    }),
  };
}

const getGeneratedPaths = Effect.fn("getGeneratedPaths")(function* () {
  const path = yield* Path.Path;
  const generatedDir = path.join(import.meta.dirname, "..", "src", "_generated");
  return {
    generatedDir,
    schemaOutputPath: path.join(generatedDir, "schema.gen.ts"),
    metaOutputPath: path.join(generatedDir, "meta.gen.ts"),
  } satisfies GeneratedPaths;
});

const ensureGeneratedDir = Effect.fn("ensureGeneratedDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { generatedDir } = yield* getGeneratedPaths();
  yield* fs.makeDirectory(generatedDir, { recursive: true });
});

const githubToken = process.env.GITHUB_TOKEN;

const fetchText = Effect.fn("fetchText")(function* (url: string) {
  return yield* HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeader("user-agent", USER_AGENT),
    githubToken && url.startsWith("https://api.github.com/")
      ? HttpClientRequest.bearerToken(githubToken)
      : (request) => request,
    HttpClient.execute,
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((okResponse) => okResponse.text),
    Effect.mapError(
      (cause) =>
        new GeneratorError({
          detail: `Failed to fetch ${url}`,
          cause,
        }),
    ),
  );
});

const fetchDirectoryEntries = Effect.fn("fetchDirectoryEntries")(function* (path: string) {
  const raw = yield* fetchText(`${GITHUB_API_BASE}/${path}?ref=${UPSTREAM_REF}`);
  return yield* decodeGithubContentEntries(raw);
});

function collectSchemaEntries(
  chunk: string,
): ReadonlyArray<{ readonly name: string; readonly code: string }> {
  const lines = chunk
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"));
  const entries: Array<{ name: string; code: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const typeLine = lines[index];
    if (!typeLine?.startsWith("export type ")) {
      continue;
    }

    const constLine = lines[index + 1];
    if (!constLine?.startsWith("export const ")) {
      throw new Error(`Malformed generator output near: ${typeLine}`);
    }

    const match = /^export type ([A-Za-z0-9_]+)/.exec(typeLine);
    if (!match?.[1]) {
      throw new Error(`Could not extract schema name from: ${typeLine}`);
    }

    entries.push({
      name: match[1],
      code: `${typeLine}\n${constLine}`,
    });
    index += 1;
  }

  return entries;
}

function normalizeNullableTypes(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(normalizeNullableTypes);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const normalizedEntries = Object.entries(value).map(([key, child]) => [
    key,
    normalizeNullableTypes(child),
  ]);
  const normalizedObject = Object.fromEntries(normalizedEntries) as Record<string, Schema.Json>;
  const typeValue = normalizedObject.type;

  if (!Array.isArray(typeValue)) {
    return normalizedObject;
  }

  const normalizedTypes = typeValue.filter((entry): entry is string => typeof entry === "string");
  if (normalizedTypes.length !== typeValue.length || !normalizedTypes.includes("null")) {
    return normalizedObject;
  }

  const nonNullTypes = normalizedTypes.filter((entry) => entry !== "null");
  if (nonNullTypes.length !== 1) {
    return normalizedObject;
  }
  const nonNullType = nonNullTypes[0]!;

  const nextObject: Record<string, Schema.Json> = {};
  for (const [key, child] of Object.entries(normalizedObject)) {
    if (key !== "type") {
      nextObject[key] = child;
    }
  }

  return {
    anyOf: [
      {
        ...nextObject,
        type: nonNullType,
      },
      { type: "null" },
    ],
  };
}

function stripNullDefaults(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(stripNullDefaults);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !(key === "default" && child === null))
      .map(([key, child]) => [key, stripNullDefaults(child)]),
  ) as Schema.Json;
}

type JsonSchemaNode = { readonly [key: string]: Schema.Json };

function isJsonSchemaNode(value: Schema.Json | undefined): value is JsonSchemaNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Visit only schema positions so fields literally named properties stay untouched.
// Close Codex structs that omit additionalProperties; Effect otherwise imports open records.
// Fold shared fields into each object alternative because Effect cannot intersect them.
function adaptSchemaForEffect(value: Schema.Json): Schema.Json {
  if (!isJsonSchemaNode(value)) {
    return value;
  }
  const node: Record<string, Schema.Json> = { ...value };
  for (const key of ["items", "additionalProperties"]) {
    const child = node[key];
    if (isJsonSchemaNode(child)) node[key] = adaptSchemaForEffect(child);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const child = node[key];
    if (Array.isArray(child)) node[key] = child.map(adaptSchemaForEffect);
  }
  for (const key of ["properties", "definitions"]) {
    const child = node[key];
    if (isJsonSchemaNode(child)) {
      node[key] = Object.fromEntries(
        Object.entries(child).map(([name, schema]) => [name, adaptSchemaForEffect(schema)]),
      );
    }
  }

  const { properties } = node;
  if (
    isJsonSchemaNode(properties) &&
    Object.keys(properties).length > 0 &&
    !("additionalProperties" in node)
  ) {
    node.additionalProperties = false;
  }

  const alternativesKey = "anyOf" in node ? "anyOf" : "oneOf";
  const alternatives = node[alternativesKey];
  if (
    !isJsonSchemaNode(properties) ||
    !Array.isArray(alternatives) ||
    !alternatives.every(
      (alternative) => isJsonSchemaNode(alternative) && alternative.type === "object",
    )
  ) {
    return node;
  }
  const {
    properties: _shared,
    required,
    type: _type,
    additionalProperties: _closed,
    ...rest
  } = node;
  const sharedRequired = Array.isArray(required) ? required : [];
  return {
    ...rest,
    [alternativesKey]: alternatives.map((alternative) => {
      const branch = alternative as JsonSchemaNode;
      const branchProperties = isJsonSchemaNode(branch.properties) ? branch.properties : {};
      const branchRequired = Array.isArray(branch.required) ? branch.required : [];
      return {
        ...branch,
        properties: { ...properties, ...branchProperties },
        required: [...new Set([...sharedRequired, ...branchRequired])],
      };
    }),
  };
}

function toPascalCaseMethod(method: string) {
  return method
    .split("/")
    .flatMap((segment) => segment.split(/(?=[A-Z])/))
    .flatMap((segment) => segment.split(/[-_]/))
    .filter(Boolean)
    .map((segment) => segment[0]!.toUpperCase() + segment.slice(1))
    .join("");
}

function parseRequestEntries(fileContents: string): ReadonlyArray<MethodEntry> {
  const entryPattern = /\{\s*"method":\s*"([^"]+)",\s*id:\s*RequestId,\s*params(\??):\s*([^,}|]+)/g;
  const entries: Array<MethodEntry> = [];
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(fileContents)) !== null) {
    entries.push({
      method: match[1]!,
      paramsType: `${match[2] ? "Nullable" : ""}${match[3]!.trim()}`,
    });
  }
  return entries;
}

function parseNotificationEntries(fileContents: string): ReadonlyArray<MethodEntry> {
  const entryPattern = /\{\s*"method":\s*"([^"]+)"(?:,\s*"params":\s*([^ }]+))?\s*\}/g;
  const entries: Array<MethodEntry> = [];
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(fileContents)) !== null) {
    entries.push({
      method: match[1]!,
      ...(match[2] ? { paramsType: match[2].trim() } : {}),
    });
  }
  return entries;
}

function resolveSchemaTypeName(
  rawTypeName: string,
  generatedSchemaNames: ReadonlySet<string>,
): string {
  if (rawTypeName === "undefined") {
    return "undefined";
  }

  const candidates = [
    rawTypeName,
    `V2${rawTypeName}`,
    `V1${rawTypeName}`,
    `SerdeJson${rawTypeName}`,
  ];
  for (const candidate of candidates) {
    if (generatedSchemaNames.has(candidate)) {
      return candidate;
    }
  }

  throw new Error(`Unable to resolve schema type name: ${rawTypeName}`);
}

function resolveResponseTypeName(
  method: string,
  paramsType: string | undefined,
  generatedSchemaNames: ReadonlySet<string>,
): string {
  const overrides: Record<string, string> = {
    "account/rateLimits/read": "GetAccountRateLimitsResponse",
  };

  const override = overrides[method];
  if (override) {
    return resolveSchemaTypeName(override, generatedSchemaNames);
  }

  if (paramsType && paramsType !== "undefined") {
    const fromParams = paramsType.replace(/Params$/, "Response");
    try {
      return resolveSchemaTypeName(fromParams, generatedSchemaNames);
    } catch {}
  }

  return resolveSchemaTypeName(`${toPascalCaseMethod(method)}Response`, generatedSchemaNames);
}

function renderMethodConstants(constantName: string, entries: ReadonlyArray<MethodEntry>) {
  return [
    `export const ${constantName} = {`,
    ...entries.map(
      (entry) => `  ${JSON.stringify(entry.method)}: ${JSON.stringify(entry.method)},`,
    ),
    "} as const;",
    "",
  ].join("\n");
}

function renderTypeInterface(
  interfaceName: string,
  entries: ReadonlyArray<MethodEntry>,
  typeName: (entry: MethodEntry) => string,
) {
  return [
    `export interface ${interfaceName} {`,
    ...entries.map((entry) => `  readonly ${JSON.stringify(entry.method)}: ${typeName(entry)};`),
    "}",
    "",
  ].join("\n");
}

function renderSchemaMap(
  constantName: string,
  entries: ReadonlyArray<MethodEntry>,
  typeName: (entry: MethodEntry) => string,
) {
  return [
    `export const ${constantName} = {`,
    ...entries.map((entry) => {
      const schemaName = typeName(entry);
      return `  ${JSON.stringify(entry.method)}: ${
        schemaName === "undefined" ? "undefined" : `CodexSchema.${schemaName}`
      },`;
    }),
    "} as const;",
    "",
  ].join("\n");
}

function renderSchemaTypeReference(schemaName: string) {
  return schemaName === "undefined" ? "undefined" : `CodexSchema.${schemaName}`;
}

function exportNameForPath(filePath: string): string {
  const relative = filePath.replace(/^schema\/json\//, "").replace(/\.json$/, "");
  if (!relative.includes("/")) {
    return relative;
  }

  const [namespace, name] = relative.split("/", 2) as [string, string];
  const namespacePrefix = namespace
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment[0]!.toUpperCase() + segment.slice(1))
    .join("");
  return `${namespacePrefix}${name}`;
}

function buildJsonSchemaFiles(
  entries: ReadonlyArray<GithubContentEntry>,
): ReadonlyArray<JsonSchemaFile> {
  return entries
    .filter(
      (entry) =>
        entry.type === "file" &&
        entry.name.endsWith(".json") &&
        entry.download_url !== null &&
        !entry.name.startsWith("codex_app_server_protocol."),
    )
    .map((entry) => {
      const relative = entry.path.replace(/^codex-rs\/app-server-protocol\/schema\/json\//, "");
      const parts = relative.split("/");
      if (parts.length > 1) {
        return {
          namespace: parts[0]!,
          exportName: exportNameForPath(relative),
          downloadUrl: entry.download_url!,
          qualifiedName: relative.replace(/\.json$/, ""),
        } satisfies JsonSchemaFile;
      }
      return {
        exportName: exportNameForPath(relative),
        downloadUrl: entry.download_url!,
        qualifiedName: relative.replace(/\.json$/, ""),
      } satisfies JsonSchemaFile;
    });
}

function rewriteExternalRefs(
  value: Schema.Json,
  localDefinitionNames: ReadonlyMap<string, string>,
  currentNamespace: string | undefined,
  exportNameByQualifiedName: ReadonlyMap<string, string>,
): Schema.Json {
  if (Array.isArray(value)) {
    return value.map((entry) =>
      rewriteExternalRefs(entry, localDefinitionNames, currentNamespace, exportNameByQualifiedName),
    );
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#/definitions/")) {
        const definitionName = child.slice("#/definitions/".length);
        const localRewrite = localDefinitionNames.get(definitionName);
        if (localRewrite) {
          return [key, `#/components/schemas/${localRewrite}`];
        }

        const candidates = [
          ...(currentNamespace ? [`${currentNamespace}/${definitionName}`] : []),
          definitionName,
          definitionName.replace(/^v[12]\//, ""),
          definitionName.replace(/^serde_json\//, ""),
          `v2/${definitionName}`,
          `v1/${definitionName}`,
          `serde_json/${definitionName}`,
        ];

        const rewritten = candidates
          .map((candidate) => exportNameByQualifiedName.get(candidate))
          .find((candidate) => candidate !== undefined);

        if (!rewritten) {
          throw new Error(`Missing rewritten definition for ref: ${child}`);
        }

        return [key, `#/components/schemas/${rewritten}`];
      }

      return [
        key,
        rewriteExternalRefs(
          child,
          localDefinitionNames,
          currentNamespace,
          exportNameByQualifiedName,
        ),
      ];
    }),
  ) as Schema.Json;
}

const COMPONENT_REF_PREFIX = "#/components/schemas/";

function mapComponentRefs(value: Schema.Json, rename: (name: string) => string): Schema.Json {
  if (Array.isArray(value)) {
    return value.map((entry) => mapComponentRefs(entry, rename));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) =>
      key === "$ref" && typeof child === "string" && child.startsWith(COMPONENT_REF_PREFIX)
        ? [key, `${COMPONENT_REF_PREFIX}${rename(child.slice(COMPONENT_REF_PREFIX.length))}`]
        : [key, mapComponentRefs(child, rename)],
    ),
  ) as Schema.Json;
}

function collectComponentRefs(value: Schema.Json, into: Set<string>) {
  mapComponentRefs(value, (name) => {
    into.add(name);
    return name;
  });
}

function canonicalJson(value: Schema.Json): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  return `{${Object.entries(value)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(",")}}`;
}

// Every upstream file repeats its own copy of each definition it references. Partition refinement
// merges definitions whose content is equal once their refs point at equal classes, which also
// covers recursive definitions. Returns each schema's canonical name.
function hashConsSchemas(
  schemas: Readonly<Record<string, Schema.Json>>,
  preferredNames: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const names = Object.keys(schemas).toSorted();
  let classOf = new Map(names.map((name) => [name, 0]));
  let classCount = 1;
  for (;;) {
    const classByKey = new Map<string, number>();
    const next = new Map<string, number>();
    for (const name of names) {
      const body = mapComponentRefs(schemas[name]!, (ref) => {
        const refClass = classOf.get(ref);
        if (refClass === undefined) throw new Error(`Dangling ref ${ref} in ${name}`);
        return String(refClass);
      });
      const key = `${classOf.get(name)}:${canonicalJson(body)}`;
      let id = classByKey.get(key);
      if (id === undefined) {
        id = classByKey.size;
        classByKey.set(key, id);
      }
      next.set(name, id);
    }
    classOf = next;
    if (classByKey.size === classCount) break;
    classCount = classByKey.size;
  }

  // Prefer names consumers import, then top-level protocol names over file-local definitions.
  const rank = (name: string) => (preferredNames.has(name) ? 0 : 2) + (name.includes("__") ? 1 : 0);
  const canonicalByClass = new Map<number, string>();
  for (const name of names) {
    const id = classOf.get(name)!;
    const current = canonicalByClass.get(id);
    if (current === undefined || rank(name) < rank(current)) {
      canonicalByClass.set(id, name);
    }
  }
  return new Map(names.map((name) => [name, canonicalByClass.get(classOf.get(name)!)!]));
}

function selectAllowlisted(
  kind: string,
  entries: ReadonlyArray<MethodEntry>,
  allowlist: ReadonlyArray<string>,
): ReadonlyArray<MethodEntry> {
  const available = new Set(entries.map((entry) => entry.method));
  const missing = allowlist.filter((method) => !available.has(method));
  if (missing.length > 0) {
    throw new Error(`Allowlisted ${kind} missing upstream: ${missing.join(", ")}`);
  }
  const allowed = new Set<string>(allowlist);
  return entries.filter((entry) => allowed.has(entry.method));
}

const generateFiles = Effect.fn("generateFiles")(function* () {
  yield* ensureGeneratedDir();

  const [rootJsonEntries, v1JsonEntries, v2JsonEntries] = yield* Effect.all([
    fetchDirectoryEntries("schema/json"),
    fetchDirectoryEntries("schema/json/v1"),
    fetchDirectoryEntries("schema/json/v2"),
  ]);

  const jsonSchemaFiles = [
    ...buildJsonSchemaFiles(rootJsonEntries),
    ...buildJsonSchemaFiles(v1JsonEntries),
    ...buildJsonSchemaFiles(v2JsonEntries),
  ].toSorted((left, right) => left.exportName.localeCompare(right.exportName));

  const exportNameByQualifiedName = new Map(
    jsonSchemaFiles.map((file) => [file.qualifiedName, file.exportName]),
  );
  const aggregateSchemas: Record<string, Schema.Json> = {};

  for (const file of jsonSchemaFiles) {
    const raw = yield* fetchText(file.downloadUrl);
    const parsed = yield* decodeJsonSchemaDocument(raw);
    const localDefinitionNames = new Map(
      Object.keys(parsed.definitions ?? {}).map((definitionName) => [
        definitionName,
        `${file.exportName}__${definitionName.replace(/[^A-Za-z0-9]/g, "")}`,
      ]),
    );

    for (const [definitionName, definitionSchema] of Object.entries(parsed.definitions ?? {})) {
      aggregateSchemas[localDefinitionNames.get(definitionName)!] = pipe(
        rewriteExternalRefs(
          DefinitionOverrides[definitionName] ??
            (OpenStringEnumDefinitions.has(definitionName)
              ? openStringEnum(definitionSchema)
              : definitionName === "ThreadItem"
                ? acceptImageFileIds(definitionSchema)
                : definitionSchema),
          localDefinitionNames,
          file.namespace,
          exportNameByQualifiedName,
        ),
        normalizeNullableTypes,
        stripNullDefaults,
      );
    }

    const topLevelSchema: Record<string, Schema.Json> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "definitions") {
        topLevelSchema[key] = value;
      }
    }

    aggregateSchemas[file.exportName] = pipe(
      rewriteExternalRefs(
        topLevelSchema,
        localDefinitionNames,
        file.namespace,
        exportNameByQualifiedName,
      ),
      normalizeNullableTypes,
      stripNullDefaults,
    );
  }

  for (const [name, schema] of Object.entries(ManualSchemas)) {
    if (!(name in aggregateSchemas)) {
      aggregateSchemas[name] = stripNullDefaults(normalizeNullableTypes(schema));
    }
  }
  for (const [name, schema] of Object.entries(aggregateSchemas)) {
    aggregateSchemas[name] = adaptSchemaForEffect(schema);
  }

  const upstreamSchemaNames = new Set(Object.keys(aggregateSchemas));
  const clientRequestRaw = yield* fetchText(
    `https://raw.githubusercontent.com/openai/codex/${UPSTREAM_REF}/codex-rs/app-server-protocol/schema/typescript/ClientRequest.ts`,
  );
  const clientNotificationRaw = yield* fetchText(
    `https://raw.githubusercontent.com/openai/codex/${UPSTREAM_REF}/codex-rs/app-server-protocol/schema/typescript/ClientNotification.ts`,
  );
  const serverRequestRaw = yield* fetchText(
    `https://raw.githubusercontent.com/openai/codex/${UPSTREAM_REF}/codex-rs/app-server-protocol/schema/typescript/ServerRequest.ts`,
  );
  const serverNotificationRaw = yield* fetchText(
    `https://raw.githubusercontent.com/openai/codex/${UPSTREAM_REF}/codex-rs/app-server-protocol/schema/typescript/ServerNotification.ts`,
  );

  const clientRequestEntries = selectAllowlisted(
    "client request",
    [...parseRequestEntries(clientRequestRaw), ...ManualClientRequests],
    Allowlist.CLIENT_REQUESTS,
  );
  const clientNotificationEntries = selectAllowlisted(
    "client notification",
    parseNotificationEntries(clientNotificationRaw),
    Allowlist.CLIENT_NOTIFICATIONS,
  );
  const serverRequestEntries = selectAllowlisted(
    "server request",
    parseRequestEntries(serverRequestRaw),
    Allowlist.SERVER_REQUESTS,
  );
  const serverNotificationEntries = selectAllowlisted(
    "server notification",
    parseNotificationEntries(serverNotificationRaw),
    Allowlist.SERVER_NOTIFICATIONS,
  );

  const paramsTypeName = (entry: MethodEntry) =>
    resolveSchemaTypeName(entry.paramsType ?? "undefined", upstreamSchemaNames);
  const responseTypeName = (entry: MethodEntry) =>
    resolveResponseTypeName(entry.method, entry.paramsType, upstreamSchemaNames);
  const methodTypeNames = [
    ...[...clientRequestEntries, ...serverRequestEntries].flatMap((entry) => [
      paramsTypeName(entry),
      responseTypeName(entry),
    ]),
    ...[...clientNotificationEntries, ...serverNotificationEntries].map(paramsTypeName),
  ].filter((name) => name !== "undefined");

  const missingRoots = Allowlist.SCHEMA_ROOTS.filter((name) => !upstreamSchemaNames.has(name));
  if (missingRoots.length > 0) {
    throw new Error(`Allowlisted schema roots missing upstream: ${missingRoots.join(", ")}`);
  }

  const canonicalName = hashConsSchemas(
    aggregateSchemas,
    new Set([...methodTypeNames, ...Allowlist.SCHEMA_ROOTS]),
  );
  const canonical = (name: string) => canonicalName.get(name) ?? name;

  const components: Record<string, Schema.Json> = {};
  const pending = [...methodTypeNames, ...Allowlist.SCHEMA_ROOTS].map(canonical);
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (name in components) continue;
    components[name] = mapComponentRefs(aggregateSchemas[name]!, canonical);
    const refs = new Set<string>();
    collectComponentRefs(components[name], refs);
    pending.push(...refs);
  }

  const generator = makeJsonSchemaGenerator();
  const output = generator
    .generate("openapi-3.1", components as never, false, {
      includeSchemas: Object.keys(components).toSorted(),
    })
    .trim();
  const generatedEntries = new Map<string, string>();
  for (const entry of collectSchemaEntries(output)) {
    if (generatedEntries.has(entry.name)) {
      throw new Error(`Schema generator emitted ${entry.name} twice`);
    }
    generatedEntries.set(entry.name, entry.code);
  }
  const missingEntries = Object.keys(components).filter((name) => !generatedEntries.has(name));
  if (missingEntries.length > 0) {
    throw new Error(`Schema generator skipped: ${missingEntries.join(", ")}`);
  }

  const aliases = Allowlist.SCHEMA_ROOTS.filter((name) => canonical(name) !== name).map(
    (name) =>
      `export type ${name} = ${canonical(name)};\nexport const ${name} = ${canonical(name)};`,
  );

  const prelude = [
    "// This file is generated by the effect-codex-app-server package. Do not edit manually.",
    `// Upstream protocol ref: ${UPSTREAM_REF}`,
    "",
  ];

  const schemaOutput = [
    ...prelude,
    'import * as Schema from "effect/Schema";',
    "",
    [...generatedEntries.values(), ...aliases].join("\n\n"),
    "",
  ].join("\n");

  const paramsTypeReference = (entry: MethodEntry) =>
    renderSchemaTypeReference(canonical(paramsTypeName(entry)));
  const responseTypeReference = (entry: MethodEntry) =>
    renderSchemaTypeReference(canonical(responseTypeName(entry)));
  const paramsSchemaName = (entry: MethodEntry) => canonical(paramsTypeName(entry));
  const responseSchemaName = (entry: MethodEntry) => canonical(responseTypeName(entry));

  const metaOutput = [
    ...prelude,
    'import * as CodexSchema from "./schema.gen.ts";',
    "",
    renderMethodConstants("CLIENT_REQUEST_METHODS", clientRequestEntries),
    renderMethodConstants("CLIENT_NOTIFICATION_METHODS", clientNotificationEntries),
    renderMethodConstants("SERVER_REQUEST_METHODS", serverRequestEntries),
    renderMethodConstants("SERVER_NOTIFICATION_METHODS", serverNotificationEntries),
    "export type ClientRequestMethod = keyof typeof CLIENT_REQUEST_METHODS;",
    "export type ClientNotificationMethod = keyof typeof CLIENT_NOTIFICATION_METHODS;",
    "export type ServerRequestMethod = keyof typeof SERVER_REQUEST_METHODS;",
    "export type ServerNotificationMethod = keyof typeof SERVER_NOTIFICATION_METHODS;",
    "",
    renderTypeInterface("ClientRequestParamsByMethod", clientRequestEntries, paramsTypeReference),
    renderTypeInterface(
      "ClientRequestResponsesByMethod",
      clientRequestEntries,
      responseTypeReference,
    ),
    renderTypeInterface(
      "ClientNotificationParamsByMethod",
      clientNotificationEntries,
      paramsTypeReference,
    ),
    renderTypeInterface("ServerRequestParamsByMethod", serverRequestEntries, paramsTypeReference),
    renderTypeInterface(
      "ServerRequestResponsesByMethod",
      serverRequestEntries,
      responseTypeReference,
    ),
    renderTypeInterface(
      "ServerNotificationParamsByMethod",
      serverNotificationEntries,
      paramsTypeReference,
    ),
    renderSchemaMap("CLIENT_REQUEST_PARAMS", clientRequestEntries, paramsSchemaName),
    renderSchemaMap("CLIENT_REQUEST_RESPONSES", clientRequestEntries, responseSchemaName),
    renderSchemaMap("CLIENT_NOTIFICATION_PARAMS", clientNotificationEntries, paramsSchemaName),
    renderSchemaMap("SERVER_REQUEST_PARAMS", serverRequestEntries, paramsSchemaName),
    renderSchemaMap("SERVER_REQUEST_RESPONSES", serverRequestEntries, responseSchemaName),
    renderSchemaMap("SERVER_NOTIFICATION_PARAMS", serverNotificationEntries, paramsSchemaName),
  ].join("\n");

  const fs = yield* FileSystem.FileSystem;
  const { generatedDir, metaOutputPath, schemaOutputPath } = yield* getGeneratedPaths();
  yield* fs.writeFileString(schemaOutputPath, schemaOutput);
  yield* fs.writeFileString(metaOutputPath, metaOutput);

  yield* Effect.log(`Generated Codex App Server schemas from ${UPSTREAM_REF}`);

  yield* Effect.service(ChildProcessSpawner.ChildProcessSpawner).pipe(
    Effect.flatMap((spawner) =>
      spawner.spawn(ChildProcess.make("vp", ["fmt", generatedDir, "--write"])),
    ),
    Effect.flatMap((child) => child.exitCode),
    Effect.tap((code) =>
      code === 0
        ? Effect.void
        : Effect.fail(
            new GeneratorError({
              detail: `vp fmt failed with exit code ${code}`,
            }),
          ),
    ),
  );
});

generateFiles().pipe(
  Effect.scoped,
  Effect.provide(
    Layer.mergeAll(
      Logger.layer([Logger.consolePretty()]),
      NodeServices.layer,
      FetchHttpClient.layer,
    ),
  ),
  NodeRuntime.runMain,
);
