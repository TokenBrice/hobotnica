import { unquoteGitPatchPath } from "@hobotnica/shared/gitPatchPath";

function cutLineNote(omittedCharacters: number): string {
  return ` …[${omittedCharacters.toLocaleString("en-US")} more characters]`;
}

const ENTRY = "diff --git ";
const QUOTE = '"';

interface Entry {
  oldPath: string | null;
  newPath: string | null;
  /** After the first hunk, content can resemble file headers. */
  inBody: boolean;
}

function quotedEnd(rest: string): number {
  for (let at = 1; at < rest.length; at += 1) {
    const char = rest.charAt(at);
    if (char === "\\") {
      at += 1;
      continue;
    }
    if (char === QUOTE) return at;
  }
  return -1;
}

/** Git terminates names with a literal tab and escapes tabs within names. */
function sidePath(rest: string, prefix: string): string | null {
  const tab = rest.indexOf("\t");
  const token = tab === -1 ? rest : rest.slice(0, tab);
  if (token === "/dev/null") return null;
  const path = unquoteGitPatchPath(token);
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function headerSide(token: string, prefix: string): string | null {
  const path = unquoteGitPatchPath(token);
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Match equal sides for ambiguous unquoted paths; renames state paths separately. */
function headerPaths(rest: string): readonly [string | null, string | null] {
  if (rest.startsWith(QUOTE)) {
    const end = quotedEnd(rest);
    if (end === -1 || rest.charAt(end + 1) !== " ") return [null, null];
    return [headerSide(rest.slice(0, end + 1), "a/"), headerSide(rest.slice(end + 2), "b/")];
  }
  if (rest.endsWith(QUOTE)) {
    const opens = rest.indexOf(QUOTE);
    if (opens < 1 || rest.charAt(opens - 1) !== " ") return [null, null];
    return [headerSide(rest.slice(0, opens - 1), "a/"), headerSide(rest.slice(opens), "b/")];
  }
  if (!rest.startsWith("a/")) return [null, null];
  const splits: Array<number> = [];
  for (let at = rest.indexOf(" b/"); at !== -1; at = rest.indexOf(" b/", at + 1)) splits.push(at);
  const chosen =
    splits.find((at) => rest.slice(2, at) === rest.slice(at + 3)) ??
    (splits.length === 1 ? splits[0] : undefined);
  return chosen === undefined ? [null, null] : [rest.slice(2, chosen), rest.slice(chosen + 3)];
}

function parseEntries(patch: string): ReadonlyArray<Omit<Entry, "inBody">> {
  const entries: Array<Omit<Entry, "inBody">> = [];
  let entry: Entry | null = null;

  const close = () => {
    if (entry === null) return;
    entries.push({ oldPath: entry.oldPath, newPath: entry.newPath });
    entry = null;
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith(ENTRY)) {
      close();
      const [oldPath, newPath] = headerPaths(line.slice(ENTRY.length));
      entry = { oldPath, newPath, inBody: false };
      continue;
    }
    if (entry === null || entry.inBody) continue;
    if (line.startsWith("@@")) {
      entry.inBody = true;
    } else if (line.startsWith("rename from ")) {
      entry.oldPath = unquoteGitPatchPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      entry.newPath = unquoteGitPatchPath(line.slice("rename to ".length));
    } else if (line.startsWith("--- ")) {
      entry.oldPath = sidePath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) {
      entry.newPath = sidePath(line.slice(4), "b/");
    }
  }
  close();
  return entries;
}

export function parseDiffFilePaths(
  patch: string,
): ReadonlyArray<{ readonly oldPath: string | null; readonly newPath: string | null }> {
  return parseEntries(patch).flatMap(({ oldPath, newPath }) =>
    (oldPath ?? newPath) === null ? [] : [{ oldPath, newPath }],
  );
}

function nextEntry(patch: string, from: number): number {
  const at = patch.indexOf(`\n${ENTRY}`, from);
  return at === -1 ? -1 : at + 1;
}

/** The one file's section of a multi-file patch, or null when no section names `path`. */
export function diffFileSection(patch: string, path: string): string | null {
  let start = patch.startsWith(ENTRY) ? 0 : nextEntry(patch, 0);
  while (start !== -1) {
    const end = nextEntry(patch, start);
    const section = end === -1 ? patch.slice(start) : patch.slice(start, end);
    // Only the header names the file; hunks can be megabytes.
    const hunk = section.indexOf("\n@@");
    const [entry] = parseEntries(hunk === -1 ? section : section.slice(0, hunk));
    if (entry !== undefined && (entry.newPath ?? entry.oldPath) === path) return section;
    start = end;
  }
  return null;
}

/** Cuts hunk lines past `maxLength` and says how much was cut; headers stay whole. */
export function truncateLongDiffLines(patch: string, maxLength: number): string {
  let inBody = false;
  return patch
    .split("\n")
    .map((line) => {
      if (line.startsWith(ENTRY)) inBody = false;
      else if (line.startsWith("@@")) inBody = true;
      if (!inBody || line.length <= maxLength + 1) return line;
      return `${line.slice(0, maxLength + 1)}${cutLineNote(line.length - 1 - maxLength)}`;
    })
    .join("\n");
}
