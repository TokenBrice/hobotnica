import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PersistedProjectFile, ProjectFile, PROJECT_FILE_SCHEMA_URL } from "@hobotnica/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const ProjectFileFromJson = fromLenientJson(PersistedProjectFile);

const decodeProjectFile = Schema.decodeExit(ProjectFileFromJson);

export function parseProjectFile(contents: string): ProjectFile | null {
  const decoded = decodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(ProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
