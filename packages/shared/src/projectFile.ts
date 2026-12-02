import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { PersistedProjectFile, ProjectFile } from "@hobotnica/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const ProjectFileFromJson = fromLenientJson(PersistedProjectFile);

const decodeProjectFile = Schema.decodeExit(ProjectFileFromJson);

export function parseProjectFile(contents: string): ProjectFile | null {
  const decoded = decodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
