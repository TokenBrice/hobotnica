import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = NodePath.resolve(import.meta.dirname, "..");
const AGENTS_MD_MAX_BYTES = 10_500;
const INTERNALS_DOC_MAX_BYTES = 14_000;
const SKILL_NAME = /^[a-z0-9-]{1,64}$/;

const trackedMarkdown = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "--", "*.md"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter(
    (file) =>
      file !== "" &&
      !file.startsWith("third-party-licenses/") &&
      NodeFS.existsSync(NodePath.join(root, file)),
  );

const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");

const withoutCode = (markdown: string) =>
  markdown
    .replaceAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")
    .replaceAll(/(`+)[\s\S]*?\1/g, "");

// GitHub's slugger: lowercase, drop punctuation except `-` and `_`, spaces become `-`.
const slug = (heading: string) =>
  heading
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/<[^>]+>/g, "")
    .replaceAll(/[*`]/g, "")
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\p{M} _-]/gu, "")
    .replaceAll(" ", "-");

const anchorCache = new Map<string, ReadonlySet<string>>();
const anchorsOf = (file: string) => {
  const cached = anchorCache.get(file);
  if (cached !== undefined) return cached;
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  const markdown = read(file).replaceAll(
    /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm,
    "",
  );
  for (const [, heading] of markdown.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) {
    const base = slug(heading!);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  anchorCache.set(file, anchors);
  return anchors;
};

interface Link {
  readonly from: string;
  readonly target: string;
  readonly resolved: string;
  readonly anchor: string | undefined;
}

const linksIn = (file: string): ReadonlyArray<Link> => {
  const links: Array<Link> = [];
  for (const [, raw] of withoutCode(read(file)).matchAll(/!?\[[^\]]*\]\(([^)\s]*)[^)]*\)/g)) {
    const target = raw!.replace(/^<(.*)>$/, "$1");
    if (target === "" || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(target)) continue;
    const hash = target.indexOf("#");
    const path = decodeURIComponent(hash === -1 ? target : target.slice(0, hash));
    const anchor = hash === -1 ? undefined : target.slice(hash + 1);
    const resolved =
      path === ""
        ? file
        : NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(file), path));
    links.push({ from: file, target, resolved, anchor });
  }
  return links;
};

const brokenLink = ({ resolved, anchor }: Link) => {
  if (resolved.startsWith("../") || !NodeFS.existsSync(NodePath.join(root, resolved))) {
    return "missing target";
  }
  if (anchor === undefined || anchor === "" || /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/.test(anchor)) {
    return undefined;
  }
  if (!resolved.endsWith(".md")) return undefined;
  return anchorsOf(resolved).has(decodeURIComponent(anchor).toLowerCase())
    ? undefined
    : "missing heading";
};

const linkedFiles = (index: string) => new Set(linksIn(index).map(({ resolved }) => resolved));
const markdownIn = (dir: string) =>
  NodeFS.readdirSync(NodePath.join(root, dir))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `${dir}/${name}`);

const skillsDir = ".agents/skills";
const skills = NodeFS.readdirSync(NodePath.join(root, skillsDir), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const frontmatterOf = (markdown: string) => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (match === null) return undefined;
  const fields = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    const field = /^([a-z][a-z0-9-]*): (\S.*)$/.exec(line);
    if (field === null) return undefined;
    fields.set(field[1]!, field[2]!);
  }
  return fields;
};

const matchesGlobSegment = (segment: string, candidate: string) =>
  new RegExp(`^${segment.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(
    candidate,
  );

const matchesExistingRepoPath = (pattern: string): boolean => {
  const requiresDir = pattern.endsWith("/**") || pattern.endsWith("/");
  const trimmed = pattern.replace(/\/\*\*$/u, "").replace(/\/+$/u, "");
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const walk = (dir: string, index: number): boolean => {
    const segment = segments[index]!;
    const isLast = index === segments.length - 1;
    if (segment === "**") {
      return isLast
        ? NodeFS.existsSync(dir) && NodeFS.statSync(dir).isDirectory()
        : walk(dir, index + 1) ||
            NodeFS.readdirSync(dir, { withFileTypes: true }).some(
              (entry) => entry.isDirectory() && walk(NodePath.join(dir, entry.name), index),
            );
    }
    if (!segment.includes("*")) {
      const next = NodePath.join(dir, segment);
      if (!NodeFS.existsSync(next)) return false;
      const isDir = NodeFS.statSync(next).isDirectory();
      return isLast ? !requiresDir || isDir : isDir && walk(next, index + 1);
    }
    if (!NodeFS.existsSync(dir) || !NodeFS.statSync(dir).isDirectory()) return false;
    return NodeFS.readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (!matchesGlobSegment(segment, entry.name)) return false;
      return isLast
        ? !requiresDir || entry.isDirectory()
        : entry.isDirectory() && walk(NodePath.join(dir, entry.name), index + 1);
    });
  };
  return walk(root, 0);
};

const routingTablePatterns = (markdown: string): ReadonlyArray<string> => {
  const lines = markdown.split(/\r?\n/u);
  const headerIndex = lines.findIndex((line) => /^\|\s*Editing path\s*\|/.test(line));
  if (headerIndex === -1) return [];
  const patterns: Array<string> = [];
  for (let index = headerIndex + 2; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.startsWith("|")) break;
    const firstColumn = line.split("|")[1] ?? "";
    for (const [, pattern] of firstColumn.matchAll(/`([^`]+)`/g)) {
      patterns.push(pattern!);
    }
  }
  return patterns;
};

describe("docs parity", () => {
  it("resolves every relative Markdown link and heading anchor", () => {
    const broken = trackedMarkdown.flatMap(linksIn).flatMap((link) => {
      const reason = brokenLink(link);
      return reason === undefined ? [] : [`${link.from}: ${link.target} (${reason})`];
    });
    expect(broken).toEqual([]);
  });

  it.each([
    { index: "docs/README.md", dirs: ["docs/internals", "docs/operations"] },
    { index: "docs/user/README.md", dirs: ["docs/user"] },
  ])("indexes every doc under $dirs in $index", ({ index, dirs }) => {
    const linked = linkedFiles(index);
    const orphans = dirs.flatMap(markdownIn).filter((file) => file !== index && !linked.has(file));
    expect(orphans).toEqual([]);
  });

  it("matches every routing table path pattern in docs/README.md to an existing path", () => {
    const patterns = routingTablePatterns(read("docs/README.md"));
    expect(patterns.length).toBeGreaterThan(0);
    const missing = patterns.filter((pattern) => !matchesExistingRepoPath(pattern));
    expect(missing).toEqual([]);
  });

  it("keeps AGENTS.md within its byte budget and its linked headings", () => {
    expect(NodeFS.statSync(NodePath.join(root, "AGENTS.md")).size).toBeLessThanOrEqual(
      AGENTS_MD_MAX_BYTES,
    );
    expect([...anchorsOf("AGENTS.md")]).toEqual(
      expect.arrayContaining(["verifying-changes", "documentation-hygiene"]),
    );
  });

  it("keeps every docs/internals/*.md file within its 14,000-byte ceiling", () => {
    const oversized = markdownIn("docs/internals")
      .map((file) => ({ file, size: NodeFS.statSync(NodePath.join(root, file)).size }))
      .filter(({ size }) => size > INTERNALS_DOC_MAX_BYTES)
      .map(({ file, size }) => `${file} (${size} > ${INTERNALS_DOC_MAX_BYTES})`);
    expect(oversized).toEqual([]);
  });

  it("shares the repo skills with Claude Code through the .claude/skills link", () => {
    expect(NodeFS.realpathSync(NodePath.join(root, ".claude/skills"))).toBe(
      NodeFS.realpathSync(NodePath.join(root, skillsDir)),
    );
    expect(skills.length).toBeGreaterThan(0);
  });

  it.each(skills)("keeps the %s skill valid, linked and listed in AGENTS.md", (name) => {
    const file = `${skillsDir}/${name}/SKILL.md`;
    const fields = frontmatterOf(read(file));
    expect(fields, `${file} frontmatter`).toBeDefined();
    expect(fields!.get("name")).toBe(name);
    expect(name).toMatch(SKILL_NAME);
    const description = fields!.get("description") ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect([...fields!.values()].filter((value) => value.includes("---"))).toEqual([]);
    expect(linkedFiles("AGENTS.md")).toContain(file);
    expect(linksIn(file).filter((link) => brokenLink(link) !== undefined)).toEqual([]);
  });

  it("checks in a hobotnica.json that is plain JSON", () => {
    expect(() => JSON.parse(read("hobotnica.json"))).not.toThrow();
  });
});
