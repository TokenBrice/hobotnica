// @effect-diagnostics nodeBuiltinImport:off -- Reads the CLI reference the command tree must stay aligned with.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { Command } from "effect/cli";

import { cli } from "./binCli.ts";

const CLI_DOC = NodePath.resolve(import.meta.dirname, "../../../docs/user/cli.md");

// `start` is unlisted only to keep `--help` short; the rest are internal plumbing.
const DOCUMENTED_UNLISTED = new Set(["start"]);
const INTERNAL_UNLISTED = new Set([
  "acp-mcp-bridge",
  "acp-mcp-call",
  "__claude-history",
  "update check-handoff",
  "update recover-handoff",
]);

const commandPaths = (command: Command.Command.Any, prefix: ReadonlyArray<string> = []) => {
  const listed: Array<string> = [];
  const unlisted: Array<string> = [];
  for (const child of command.subcommands.flatMap(({ commands }) => commands)) {
    const path = [...prefix, child.name];
    const nested = commandPaths(child, path);
    listed.push(...nested.listed);
    unlisted.push(...nested.unlisted);
    if (child.subcommands.length > 0) continue;
    (child.unlisted ? unlisted : listed).push(path.join(" "));
  }
  return { listed, unlisted };
};

// First-column `hobotnica <command> [args]` code spans of the reference tables.
const documentedPaths = () =>
  NodeFS.readFileSync(CLI_DOC, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("| `hobotnica"))
    .flatMap((line) => [...line.split("|")[1]!.matchAll(/`hobotnica ([^`]*)`/g)])
    .map(([, usage]) => {
      const words: Array<string> = [];
      for (const word of usage!.split(" ")) {
        if (/^[[<-]/.test(word)) break;
        words.push(word);
      }
      return words.join(" ");
    })
    .filter((path) => path !== "");

describe("CLI reference parity", () => {
  const { listed, unlisted } = commandPaths(cli);
  const documented = new Set(documentedPaths());

  it("documents every listed command", () => {
    expect(listed.filter((path) => !documented.has(path))).toEqual([]);
  });

  it("documents no command the CLI lacks", () => {
    const known = new Set([...listed, ...DOCUMENTED_UNLISTED]);
    expect([...documented].filter((path) => !known.has(path))).toEqual([]);
  });

  it("allowlists every unlisted command", () => {
    expect(unlisted.sort()).toEqual([...DOCUMENTED_UNLISTED, ...INTERNAL_UNLISTED].sort());
    expect([...DOCUMENTED_UNLISTED].filter((path) => !documented.has(path))).toEqual([]);
  });
});
