import { makeSourceControlDefinitionRegistry } from "@hobotnica/source-control-core/shared/definition";
import * as GitHub from "@hobotnica/source-control-github/shared/definition";

export const builtInSourceControlDefinitions = makeSourceControlDefinitionRegistry([
  GitHub.definition,
]);
