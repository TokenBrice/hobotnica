import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = NodePath.resolve(import.meta.dirname, "..");
const AGENTS_MD_MAX_BYTES = 10_500;
const INTERNALS_DOC_MAX_BYTES = 14_000;
const SKILL_NAME = /^[a-z0-9-]{1,64}$/;

const trackedFiles = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\0")
  .filter((file) => file !== "" && NodeFS.existsSync(NodePath.join(root, file)));
const trackedMarkdown = trackedFiles.filter((file) => file.endsWith(".md"));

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

const decodeLinkPart = (from: string, part: string) => {
  try {
    return decodeURIComponent(part);
  } catch (cause) {
    throw new Error(`${from}: malformed percent-escape in link "${part}"`, { cause });
  }
};

const parseLinks = (file: string, markdown: string): ReadonlyArray<Link> => {
  const text = withoutCode(markdown);
  const targets = [
    ...[...text.matchAll(/!?\[[^\]]*\]\(([^)\s]*)[^)]*\)/g)].map(([, raw]) =>
      raw!.replace(/^<(.*)>$/, "$1"),
    ),
    ...[
      ...text.matchAll(/<(?:a|img)\s(?:[^>]*?\s)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi),
    ].map(([, double, single]) => (double ?? single)!.trim()),
  ];
  const links: Array<Link> = [];
  for (const target of targets) {
    if (target === "" || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(target)) continue;
    const hash = target.indexOf("#");
    const path = decodeLinkPart(file, hash === -1 ? target : target.slice(0, hash));
    const anchor = hash === -1 ? undefined : decodeLinkPart(file, target.slice(hash + 1));
    const resolved =
      path === ""
        ? file
        : NodePath.posix.normalize(NodePath.posix.join(NodePath.posix.dirname(file), path));
    links.push({ from: file, target, resolved, anchor });
  }
  return links;
};
const linksIn = (file: string) => parseLinks(file, read(file));

const brokenLink = ({ resolved, anchor }: Link) => {
  if (resolved.startsWith("../") || !NodeFS.existsSync(NodePath.join(root, resolved))) {
    return "missing target";
  }
  if (anchor === undefined || anchor === "" || /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/.test(anchor)) {
    return undefined;
  }
  if (!resolved.endsWith(".md")) return undefined;
  return anchorsOf(resolved).has(anchor.toLowerCase()) ? undefined : "missing heading";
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

const matchesTrackedFile = (pattern: string) => {
  const glob = pattern.endsWith("/") ? `${pattern}**` : pattern;
  return trackedFiles.some((file) => NodePath.posix.matchesGlob(file, glob));
};

// Matches a direct publisher dispatch, but not auto-release.yml.
const DIRECT_RELEASE_DISPATCH = /gh\s+workflow\s+run\b[^\n`]*(?<![\w-])release\.yml/;

const NODE_FLOOR_SITES: ReadonlyArray<{ readonly file: string; readonly version: RegExp }> = [
  { file: "apps/server/package.json", version: /"node": ">=([^"]*)"/g },
  { file: "packaging/linux/install-user-service.sh", version: /requires >=(\d+(?:\.\d+)*)/g },
  { file: "docs/user/install.md", version: /Node\.js `?(\d+(?:\.\d+)*)/g },
  { file: "README.md", version: /Node\.js `?(\d+(?:\.\d+)*)/g },
  { file: "CONTRIBUTING.md", version: /Node\.js `?(\d+(?:\.\d+)*)/g },
  { file: "packaging/linux/README.md", version: /Node\.js `?(\d+(?:\.\d+)*)/g },
  { file: ".github/ISSUE_TEMPLATE/bug_report.yml", version: /Node (\d+(?:\.\d+)*)/g },
  { file: ".devcontainer/devcontainer.json", version: /Node (\d+(?:\.\d+)*)/g },
  {
    file: ".devcontainer/devcontainer.json",
    version: /\/features\/node:\d+":\s*\{\s*"version":\s*"([^"]*)"/g,
  },
];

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
  it("resolves every relative Markdown and HTML link and heading anchor", () => {
    const broken = trackedMarkdown.flatMap(linksIn).flatMap((link) => {
      const reason = brokenLink(link);
      return reason === undefined ? [] : [`${link.from}: ${link.target} (${reason})`];
    });
    expect(broken).toEqual([]);
  });

  it("rejects missing HTML link targets and names the file of a malformed escape", () => {
    const html = `<a class="x" href="./docs/gone.md">x</a> <img src='./gone.svg' /> <a href="#gone">x</a>
<a href="https://example.com">x</a> <a href="./docs/README.md">x</a> \`<a href="./code.md">\``;
    expect(
      parseLinks("README.md", html).flatMap((link) =>
        brokenLink(link) === undefined ? [] : [link.target],
      ),
    ).toEqual(["./docs/gone.md", "./gone.svg", "#gone"]);
    for (const markdown of ["[x](./100%.md)", '<a href="#100%">x</a>']) {
      expect(() => parseLinks("docs/bad.md", markdown)).toThrow(/^docs\/bad\.md: malformed/);
    }
  });

  it.each([
    { index: "docs/README.md", dirs: ["docs/internals", "docs/operations"] },
    { index: "docs/user/README.md", dirs: ["docs/user"] },
  ])("indexes every doc under $dirs in $index", ({ index, dirs }) => {
    const linked = linkedFiles(index);
    const orphans = dirs.flatMap(markdownIn).filter((file) => file !== index && !linked.has(file));
    expect(orphans).toEqual([]);
  });

  it("matches every routing table path pattern in docs/README.md to a tracked file", () => {
    const patterns = routingTablePatterns(read("docs/README.md"));
    expect(patterns.length).toBeGreaterThan(0);
    const missing = patterns.filter((pattern) => !matchesTrackedFile(pattern));
    expect(missing).toEqual([]);
    expect(matchesTrackedFile("node_modules/**")).toBe(false);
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

  it("keeps the release skill from dispatching release.yml directly", () => {
    const skill = read(`${skillsDir}/release/SKILL.md`);
    expect(skill).not.toMatch(DIRECT_RELEASE_DISPATCH);
    expect(skill).toContain("gh workflow run auto-release.yml");
    expect("gh workflow run release.yml --ref main").toMatch(DIRECT_RELEASE_DISPATCH);
    expect("gh workflow run --ref main .github/workflows/release.yml").toMatch(
      DIRECT_RELEASE_DISPATCH,
    );
  });

  describe("Node floor", () => {
    const floor: string = JSON.parse(read("package.json")).engines.node;

    it.each(NODE_FLOOR_SITES)("matches engines.node in $file ($version)", ({ file, version }) => {
      expect(floor).toMatch(/^\d+\.\d+\.\d+$/);
      const stated = [...read(file).matchAll(version)].map(([, found]) => found);
      expect([...new Set(stated)]).toEqual([floor]);
    });

    it("matches the version comparison in install-user-service.sh", () => {
      const comparison = read("packaging/linux/install-user-service.sh")
        .split("\n")
        .find((line) => /10#\$patch >= \d/.test(line));
      const compared = [
        ...(comparison ?? "").matchAll(/10#\$(major|minor|patch) (?:>=|==|>) (\d+)/g),
      ].map(([, part, value]) => `${part} ${value}`);
      const [major, minor, patch] = floor.split(".");
      expect([...new Set(compared)]).toEqual([
        `major ${major}`,
        `minor ${minor}`,
        `patch ${patch}`,
      ]);
    });
  });

  it("checks in a hobotnica.json that is plain JSON", () => {
    expect(() => JSON.parse(read("hobotnica.json"))).not.toThrow();
  });
});
