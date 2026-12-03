// @effect-diagnostics-next-line nodeBuiltinImport:off -- Knip loads this configuration outside an Effect runtime.
import * as NodeFS from "node:fs";
import type { KnipConfiguration } from "knip";
import ts from "typescript-legacy";

const parsed = ts.parseConfigFileTextToJson(
  "knip.jsonc",
  NodeFS.readFileSync(new URL("../knip.jsonc", import.meta.url), "utf8"),
);
if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));

const { preprocessor: _preprocessor, ...config } = parsed.config as KnipConfiguration;
export default config;
