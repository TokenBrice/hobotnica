import type { WireOrchestrationV2TurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { parseMcpToolInput } from "@hobotnica/shared/hobotnicaMcpToolPresentation";

import { sourceText, type Translator } from "../i18n/index.ts";

function firstString(input: unknown, keys: ReadonlyArray<string>) {
  const data = parseMcpToolInput(input);
  for (const key of keys) {
    const value = data?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function searchTitle(title: string, pattern: string | undefined, t: Translator) {
  if (title === "File search" || title === "Searched files") return t(title);
  if (title === "Search" || title === "Searching files") return t("File search");
  if (!title.startsWith("Searched ")) return null;
  const subject = title.slice("Searched ".length);
  // A query can contain " in " or start with "files ". Match the argument before any separator.
  if (pattern) {
    for (const files of [false, true]) {
      const prefix = (files ? "files " : "") + pattern;
      if (subject === prefix)
        return t(files ? "Searched files {query}" : "Searched {query}", { query: pattern });
      if (subject.startsWith(prefix + " in ")) {
        return t(files ? "Searched files {query} in {target}" : "Searched {query} in {target}", {
          query: pattern,
          target: subject.slice(prefix.length + 4),
        });
      }
    }
  }
  if (subject.startsWith("in ")) return t("Searched in {target}", { target: subject.slice(3) });
  if (subject.startsWith("files ")) {
    const query = subject.slice(6);
    // Glob-only ACP rows can store the search directory in pattern.
    const target = pattern?.split(/[\\/]/u).filter(Boolean).at(-1);
    if (target && query.endsWith(" in " + target))
      return t("Searched files {query} in {target}", {
        query: query.slice(0, -target.length - 4),
        target,
      });
    return t("Searched files {query}", { query });
  }
  return pattern ? null : t("Searched {query}", { query: subject });
}

/** Saved tool rows predate the language setting. Recognize the adapter's display templates only
 * within their own item kinds. A null result leaves the original title and fallback rules alone. */
export function localizedActivityTitle(
  item: WireOrchestrationV2TurnItem,
  t: Translator,
): string | null {
  if (t === sourceText) return null;
  const title = item.title?.trim() ?? "";
  const active =
    item.status === "pending" || item.status === "running" || item.status === "waiting";
  switch (item.type) {
    case "command_execution":
      if (title === item.input.trim()) return null;
      if (title === "Ran command" || title === "Run command" || title === "Running command")
        return active ? t("Running command") : t("Ran command");
      return title === "Command" ? t("Command") : null;
    case "file_change":
      if (title === "Changed files") return t("Changed files");
      return title === "File change" ? t("File change") : null;
    case "file_search":
      return searchTitle(title, item.pattern, t);
    case "web_search":
      if (title === "Web search" || title === "WebSearch") return t("Web search");
      if (title.startsWith("Web search: ")) {
        const query = title.slice("Web search: ".length);
        if (!item.patterns?.length || item.patterns.includes(query))
          return t("Web search: {query}", { query });
      }
      return null;
    case "dynamic_tool": {
      const name = item.toolName?.trim().toLowerCase();
      if (name === "read" || name === "read file" || name === "read_file" || name === "readfile") {
        const path =
          firstString(item.input, ["file_path", "path", "filePath", "Path", "FilePath"]) ??
          item.viewedImagePath;
        const bare =
          title === "" || title === "Read file" || title === "Read" || title === item.toolName;
        if (bare && !path) return active ? t("Reading file") : t("Read file");
        const shown = bare ? path : title.startsWith("Read ") ? title.slice(5) : undefined;
        if (shown && (!path || shown === path))
          return t(active ? "Reading {path}" : "Read {path}", { path: shown });
      }
      if (name === "grep" || name === "glob" || name === "ls" || name === "search") {
        const query = firstString(item.input, [
          "pattern",
          "query",
          "searchTerm",
          "regex",
          "grep",
          "needle",
          "glob",
          "globPattern",
          "glob_pattern",
          "include",
          "filePattern",
          "file_pattern",
        ]);
        return searchTitle(title, query, t);
      }
      if (
        (name === "js" || name === "node_repl.js" || name === "cua_repl.js") &&
        (title === "Run JavaScript" || title === "Computer use") &&
        !firstString(item.input, ["title"])
      )
        return t(title);
      if (name === "skill") {
        const skill = firstString(item.input, ["skill"]);
        if (skill && title === "Skill: " + skill) return t("Skill: {name}", { name: skill });
      }
      return null;
    }
    default:
      return null;
  }
}
