import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { SERVER_MCP_TOOLKITS } from "./McpHttpServer.testkit.ts";
import { CHIEF_OF_STAFF_DIRECT_TOOLS, DIRECT_TOOLS } from "./McpToolExposure.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const DOCS_DIR = NodePath.join(REPO_ROOT, "docs");
const MCP_DOC = NodePath.join(DOCS_DIR, "internals/08_mcp-tools.md");

const markdownFilesUnder = (dir: string): Array<string> => {
  const files: Array<string> = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...markdownFilesUnder(full));
    } else if (entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
  return files;
};

const stripFencedCode = (markdown: string) =>
  markdown.replaceAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "");

// Matches identifiers in Hobotnica's MCP tool naming namespaces so typos or removed tools fail.
const MCP_TOOL_NAME_PATTERN =
  /^(?:(?:hobotnica|delegate|task|preview|pull_request|html|ci)_[a-z0-9_]+|[a-z0-9_]+_(?:pull_request|pull_requests|issue|issues|issue_state)|request_secret|send_to_user|tool_search|tool_call|orchestrator_capabilities)$/;

const REGISTERED_MCP_TOOLS = new Set(
  SERVER_MCP_TOOLKITS.flatMap((toolkit) => Object.keys(toolkit.tools)),
);

describe("MCP docs parity", () => {
  it("documents both direct tool sets in docs/internals/08_mcp-tools.md", () => {
    const markdown = NodeFS.readFileSync(MCP_DOC, "utf8");
    for (const [key, tools] of Object.entries({ DIRECT_TOOLS, CHIEF_OF_STAFF_DIRECT_TOOLS })) {
      const match = new RegExp("`" + key + "`\\s*\\(([^)]+)\\)").exec(markdown);
      expect(match, `${key} parenthetical list in 08_mcp-tools.md`).not.toBeNull();
      const documented = [...match![1]!.matchAll(/`([a-z0-9_]+)`/g)].map(([, name]) => name!);
      expect(documented.toSorted()).toEqual([...tools].toSorted());
    }
  });

  it("references only registered SERVER_MCP_TOOLKITS tool names across docs, root guides and skills", () => {
    const files = [
      ...["SECURITY.md", "README.md", "AGENTS.md"].map((name) => NodePath.join(REPO_ROOT, name)),
      ...markdownFilesUnder(NodePath.join(REPO_ROOT, ".agents/skills")).filter(
        (file) => NodePath.basename(file) === "SKILL.md",
      ),
      ...markdownFilesUnder(DOCS_DIR),
    ].sort();
    const unknown: Array<string> = [];
    for (const file of files) {
      const content = stripFencedCode(NodeFS.readFileSync(file, "utf8"));
      const rel = NodePath.relative(REPO_ROOT, file).replaceAll("\\", "/");
      for (const [, name] of content.matchAll(/`([a-z][a-z0-9_]+)(?:\([^`]*\))?`/g)) {
        if (!MCP_TOOL_NAME_PATTERN.test(name!)) continue;
        if (!REGISTERED_MCP_TOOLS.has(name!)) {
          unknown.push(`${rel}: ${name}`);
        }
      }
    }
    expect([...new Set(unknown)]).toEqual([]);
  });
});
