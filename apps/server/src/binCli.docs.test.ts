import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { Command } from "effect/cli";

import { cli } from "./binCli.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const CLI_DOC = NodePath.join(REPO_ROOT, "docs/user/cli.md");

const markdownFilesUnder = (dir: string): Array<string> => {
  const results: Array<string> = [];
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...markdownFilesUnder(full));
    } else if (entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
};

const stripFencedCode = (markdown: string) =>
  markdown.replaceAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "");

// `start` is unlisted only to keep `--help` short; the rest are internal plumbing.
const DOCUMENTED_UNLISTED = new Set(["start"]);
const INTERNAL_UNLISTED = new Set([
  "acp-mcp-bridge",
  "acp-mcp-call",
  "update check-handoff",
  "update recover-handoff",
]);

const childCommands = (command: Command.Command.Any) =>
  command.subcommands.flatMap(({ commands }) => commands);

const commandPaths = (command: Command.Command.Any, prefix: ReadonlyArray<string> = []) => {
  const listed: Array<string> = [];
  const unlisted: Array<string> = [];
  for (const child of childCommands(command)) {
    const path = [...prefix, child.name];
    const nested = commandPaths(child, path);
    listed.push(...nested.listed);
    unlisted.push(...nested.unlisted);
    if (child.subcommands.length > 0) continue;
    (child.unlisted ? unlisted : listed).push(path.join(" "));
  }
  return { listed, unlisted };
};

/**
 * The first words of a usage that name no command, or undefined. Below a leaf command words are
 * arguments, but every word below a group (`update`, `browser`) must name one of its subcommands.
 */
const unknownCommandIn = (usage: string): string | undefined => {
  let command: Command.Command.Any = cli;
  const path: Array<string> = [];
  for (const word of usage.trim().split(/\s+/)) {
    const children = childCommands(command);
    if (children.length === 0 || /^[[<./-]/.test(word)) return undefined;
    const alternatives = word
      .split("|")
      .map((name) => ({ name, child: children.find((candidate) => candidate.name === name) }));
    const unknown = alternatives.find(({ child }) => child === undefined);
    if (unknown !== undefined) return [...path, unknown.name].join(" ");
    if (alternatives.length > 1) return undefined;
    command = alternatives[0]!.child!;
    path.push(word);
  }
  return undefined;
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

  it("references only valid CLI subcommands across SECURITY.md, README.md, and docs/**/*.md", () => {
    const files = [
      NodePath.join(REPO_ROOT, "SECURITY.md"),
      NodePath.join(REPO_ROOT, "README.md"),
      ...markdownFilesUnder(NodePath.join(REPO_ROOT, "docs")),
    ].sort();
    const invalid: Array<string> = [];
    for (const file of files) {
      const content = stripFencedCode(NodeFS.readFileSync(file, "utf8"));
      const rel = NodePath.relative(REPO_ROOT, file).replaceAll("\\", "/");
      for (const [, usage] of content.matchAll(/`hobotnica ([^`\n]+)`/g)) {
        const unknown = unknownCommandIn(usage!);
        if (unknown !== undefined) invalid.push(`${rel}: hobotnica ${unknown}`);
      }
    }
    expect([...new Set(invalid)]).toEqual([]);
  });

  it("rejects unknown subcommands of a command group but not arguments of a leaf command", () => {
    expect(
      [
        "bogus",
        "update bogus",
        "browser bogus",
        "update stage|bogus",
        "update stage|activate|rollback",
        "update activate abc123",
        "focus thread-1",
        "voice start --thread-id <id>",
        "./my-project",
      ].map(unknownCommandIn),
    ).toEqual([
      "bogus",
      "update bogus",
      "browser bogus",
      "update bogus",
      ...Array.from({ length: 5 }, () => undefined),
    ]);
  });
});
