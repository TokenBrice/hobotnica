import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  PARALLEL_SERVER_TESTS,
  SERIAL_SERVER_TEST_ENTRIES,
  SERIAL_SERVER_TESTS,
} from "./parallelServerTests.ts";
import {
  SERVER_BROWSER_TEST_FILTER,
  SERVER_CI_EXCLUDES,
  SERVER_TRANSFER_BUDGET_TEST,
} from "./serverCiExcludes.ts";
import shardWeights from "./shardWeights.json" with { type: "json" };

const serverDir = NodePath.resolve(import.meta.dirname, "../..");
const workflow = NodeFS.readFileSync(
  NodePath.resolve(serverDir, "../../.github/workflows/ci.yml"),
  "utf8",
);

// Vitest's default include, under the root config's excludes.
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);
// New files run on the sequencer's fallback weight until someone measures them.
const UNMEASURED_LIMIT = 25;

const serverTestFiles = () => {
  const files: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(NodePath.join(dir, entry.name));
        }
      } else if (TEST_FILE.test(entry.name)) {
        files.push(NodePath.relative(serverDir, NodePath.join(dir, entry.name)));
      }
    }
  };
  walk(serverDir);
  return files.map((file) => file.replaceAll("\\", "/")).toSorted();
};

const runCommand = (step: string) => {
  const match = new RegExp(
    `- name: ${step}\\n(?:\\s+if: .*\\n)?\\s+working-directory: apps/server\\n\\s+run: vp test run (.+)\\n`,
  ).exec(workflow);
  expect(match, `ci.yml step "${step}"`).not.toBeNull();
  return match![1]!.trim();
};

const shardCommand = runCommand("Test server");
const shardCommandMatch =
  /^--shard \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\} --project parallel --project isolated --project serial --maxWorkers=(1|2)$/.exec(
    shardCommand,
  );
const shardWorkers = shardCommandMatch?.[1] ?? "2";
const files = serverTestFiles();
const outsideShards = (file: string) =>
  SERVER_CI_EXCLUDES.some((pattern) => NodePath.matchesGlob(file, pattern));
const ordinaryFiles = files.filter((file) => !outsideShards(file));
const vitest = NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin"));
let tempConfigSequence = 0;

interface ListedEntry {
  readonly file: string;
  readonly projectName?: string;
}

const parseListing = (json: string): ReadonlyArray<ListedEntry> =>
  (JSON.parse(json) as ReadonlyArray<{ file: string; projectName?: string }>).map(
    ({ file, projectName }) => ({
      file: NodePath.relative(serverDir, file).replaceAll("\\", "/"),
      ...(projectName === undefined ? {} : { projectName }),
    }),
  );

let cachedListing: ReadonlyArray<ListedEntry> | undefined;

// One unfiltered listing names every project, so the partition check needs one spawn.
const allListedEntries = () => {
  cachedListing ??= parseListing(
    NodeChildProcess.execFileSync(
      process.execPath,
      [vitest, "test", "list", "--filesOnly", "--json"],
      { cwd: serverDir, encoding: "utf8" },
    ),
  );
  return cachedListing;
};

const listedByProject = (projectName: string) =>
  allListedEntries()
    .filter((entry) => entry.projectName === projectName)
    .map(({ file }) => file)
    .toSorted();

const runListing = (args: ReadonlyArray<string>) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      process.execPath,
      [vitest, "test", "list", "--filesOnly", ...args, "--json"],
      { cwd: serverDir, encoding: "utf8" },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });

const listedFiles = async (...args: string[]) =>
  parseListing(await runListing(args)).map(({ file }) => file);

const stripCommentsAndStrings = (source: string): string => {
  let masked = "";
  let index = 0;
  const templateBraceDepths: Array<number> = [];
  let braceDepth = 0;

  const consumeTemplateChunk = () => {
    while (index < source.length) {
      const ch = source[index]!;
      if (ch === "\\" && index + 1 < source.length) {
        masked += source[index + 1] === "\n" ? " \n" : "  ";
        index += 2;
        continue;
      }
      if (ch === "`") {
        masked += "`";
        index += 1;
        return;
      }
      if (ch === "$" && source[index + 1] === "{") {
        masked += "${";
        index += 2;
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
        return;
      }
      masked += ch === "\n" ? "\n" : " ";
      index += 1;
    }
  };

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      masked += "  ";
      index += 2;
      while (index < source.length && source[index] !== "\n") {
        masked += " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      masked += "  ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        masked += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      if (index < source.length) {
        masked += "  ";
        index += 2;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      masked += quote;
      index += 1;
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\" && index + 1 < source.length) {
          masked += source[index + 1] === "\n" ? " \n" : "  ";
          index += 2;
          continue;
        }
        masked += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      if (index < source.length) {
        masked += quote;
        index += 1;
      }
      continue;
    }
    if (char === "`") {
      masked += "`";
      index += 1;
      consumeTemplateChunk();
      continue;
    }
    if (char === "{") {
      braceDepth += 1;
      masked += char;
      index += 1;
      continue;
    }
    if (char === "}") {
      const resumesTemplate =
        templateBraceDepths.length > 0 && templateBraceDepths.at(-1) === braceDepth;
      braceDepth = Math.max(0, braceDepth - 1);
      masked += char;
      index += 1;
      if (resumesTemplate) {
        templateBraceDepths.pop();
        consumeTemplateChunk();
      }
      continue;
    }
    masked += char;
    index += 1;
  }
  return masked;
};

const FORBIDDEN_PARALLEL_PATTERNS: ReadonlyArray<{
  readonly name: string;
  readonly pattern: RegExp;
}> = [
  {
    name: "module mocks or stubs",
    pattern: /\bvi\s*\.\s*(?:mock|doMock|resetModules|stubGlobal|stubEnv)\s*\(/,
  },
  { name: "working directory change", pattern: /\bprocess\s*\.\s*chdir\s*\(/ },
  { name: "bundled ACP agents", pattern: /(?<!\bfunction\s+)\buseBundledAcpAgents\s*\(/ },
  {
    name: "process.env write",
    pattern:
      /\bprocess\s*\.\s*env(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]*\])?\s*(?:=(?!=)|\+=|-=|\?\?=|\|\|=|&&=)/,
  },
  {
    name: "process.env Object.assign",
    pattern: /\bObject\s*\.\s*assign\s*\(\s*process\s*\.\s*env\b/,
  },
  {
    name: "process.env delete",
    pattern: /\bdelete\s+process\s*\.\s*env(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]*\])?/,
  },
];

const VITEST_VI_ALIAS_IMPORT =
  /import\s*\{[^}]*\bvi\s+as\s+([A-Za-z_$][\w$]*)[^}]*\}\s*from\s*["'](?:vite-plus\/test|vitest)["']/g;
const RELATIVE_IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
const IMPORTED_TOP_LEVEL_HOOK = /^(?:beforeAll|afterAll|beforeEach|afterEach)\s*\(/m;

function scanParallelSource(
  rawSource: string,
  label: string,
  options: { readonly isImportedHelper: boolean },
): Array<string> {
  const masked = stripCommentsAndStrings(rawSource);
  const findings: Array<string> = [];
  for (const { name, pattern } of FORBIDDEN_PARALLEL_PATTERNS) {
    const match = pattern.exec(masked);
    if (match === null) continue;
    const line = masked.slice(0, match.index).split("\n").length;
    findings.push(`${label}:${line} uses ${name}`);
  }
  for (const aliasMatch of rawSource.matchAll(VITEST_VI_ALIAS_IMPORT)) {
    const alias = aliasMatch[1]!;
    const aliasPattern = new RegExp(
      `\\b${alias}\\s*\\.\\s*(?:mock|doMock|resetModules|stubGlobal|stubEnv)\\s*\\(`,
    );
    const match = aliasPattern.exec(masked);
    if (match !== null) {
      const line = masked.slice(0, match.index).split("\n").length;
      findings.push(`${label}:${line} uses aliased module mocks or stubs (${alias})`);
    }
  }
  if (options.isImportedHelper) {
    const hookMatch = IMPORTED_TOP_LEVEL_HOOK.exec(masked);
    if (hookMatch !== null) {
      const line = masked.slice(0, hookMatch.index).split("\n").length;
      findings.push(`${label}:${line} registers top-level Vitest lifecycle hooks on import`);
    }
  }
  return findings;
}

function resolveLocalImport(fromFile: string, specifier: string): string | undefined {
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.mts`, NodePath.join(base, "index.ts")]) {
    if (
      candidate.startsWith(NodePath.join(serverDir, "src") + NodePath.sep) &&
      NodeFS.existsSync(candidate) &&
      NodeFS.statSync(candidate).isFile()
    ) {
      return candidate;
    }
  }
  return undefined;
}

const directLocalImportCache = new Map<string, ReadonlyArray<string>>();
const helperFindingsCache = new Map<string, ReadonlyArray<string>>();

function getDirectLocalImports(file: string): ReadonlyArray<string> {
  const cached = directLocalImportCache.get(file);
  if (cached !== undefined) return cached;
  const raw = NodeFS.readFileSync(file, "utf8");
  const resolved: Array<string> = [];
  for (const match of raw.matchAll(RELATIVE_IMPORT_SPECIFIER)) {
    const target = resolveLocalImport(file, match[1]!);
    if (target !== undefined) resolved.push(target);
  }
  directLocalImportCache.set(file, resolved);
  return resolved;
}

function getHelperFindings(helper: string): ReadonlyArray<string> {
  const cached = helperFindingsCache.get(helper);
  if (cached !== undefined) return cached;
  const relHelper = NodePath.relative(serverDir, helper).replaceAll("\\", "/");
  const findings = scanParallelSource(NodeFS.readFileSync(helper, "utf8"), relHelper, {
    isImportedHelper: true,
  });
  helperFindingsCache.set(helper, findings);
  return findings;
}

function collectLocalImports(entryFile: string): ReadonlyArray<string> {
  const visited = new Set<string>([entryFile]);
  const queue = [entryFile];
  const helpers: Array<string> = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const resolved of getDirectLocalImports(current)) {
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      helpers.push(resolved);
      queue.push(resolved);
    }
  }
  return helpers;
}

describe("server CI test jobs", () => {
  it("selects disjoint projects for the shards and dedicated jobs", () => {
    expect(shardCommandMatch, `ci.yml step "Test server": ${shardCommand}`).not.toBeNull();
    expect(workflow).toMatch(/\n {8}shard: \[1, 2, 3, 4\]\n/);
    expect(runCommand("Test server browser")).toBe("--project browser");
    expect(runCommand("Check orchestration transfer budgets")).toBe("--project transfer");
  });

  it("keeps the parallel allowlist sorted, unique, current and disjoint from serial and dedicated jobs", () => {
    expect(PARALLEL_SERVER_TESTS).toEqual([...new Set(PARALLEL_SERVER_TESTS)].toSorted());
    expect(PARALLEL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(PARALLEL_SERVER_TESTS.filter((file) => SERIAL_SERVER_TESTS.includes(file))).toEqual([]);
  });

  it("keeps the serial allowlist sorted, unique, current, reasoned and disjoint from parallel and dedicated jobs", () => {
    expect(SERIAL_SERVER_TESTS).toEqual([...new Set(SERIAL_SERVER_TESTS)].toSorted());
    expect(SERIAL_SERVER_TEST_ENTRIES.map(({ file }) => file)).toEqual(SERIAL_SERVER_TESTS);
    expect(SERIAL_SERVER_TESTS.filter(outsideShards)).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => !files.includes(file))).toEqual([]);
    expect(SERIAL_SERVER_TESTS.filter((file) => PARALLEL_SERVER_TESTS.includes(file))).toEqual([]);
    for (const { file, reason } of SERIAL_SERVER_TEST_ENTRIES) {
      expect(reason.trim(), file).toBe(reason);
      expect(reason.length, file).toBeGreaterThan(0);
    }
  });

  it("lists the parallel, isolated and serial projects as exact disjoint partitions", () => {
    const parallel = listedByProject("parallel");
    const isolated = listedByProject("isolated");
    const serial = listedByProject("serial");
    expect(parallel).toEqual([...PARALLEL_SERVER_TESTS].toSorted());
    expect(serial).toEqual([...SERIAL_SERVER_TESTS].toSorted());
    expect(isolated).toEqual(
      ordinaryFiles.filter(
        (file) => !PARALLEL_SERVER_TESTS.includes(file) && !SERIAL_SERVER_TESTS.includes(file),
      ),
    );
    const listed = [...parallel, ...isolated, ...serial];
    expect(listed).toHaveLength(ordinaryFiles.length);
    expect(listed.toSorted()).toEqual(ordinaryFiles);
  });

  it("lists the serial project as empty when the serial allowlist is empty", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-serial-empty-"));
    const config = NodePath.join(tempDir, `serial-empty-${tempConfigSequence++}.config.ts`);
    const serverConfigUrl = NodeURL.pathToFileURL(NodePath.join(serverDir, "vite.config.ts")).href;
    NodeFS.writeFileSync(
      config,
      `import config from ${JSON.stringify(serverConfigUrl)};

export default {
  ...config,
  test: {
    ...config.test,
    projects: config.test.projects.map((project) =>
      project.test?.name === "serial"
        ? { test: { ...project.test, include: ["__no_serial_server_tests__"] } }
        : project,
    ),
  },
};
`,
    );
    try {
      const json = NodeChildProcess.execFileSync(
        process.execPath,
        [
          vitest,
          "test",
          "list",
          "--filesOnly",
          "--config",
          config,
          "--project",
          "serial",
          "--json",
        ],
        { cwd: serverDir, encoding: "utf8" },
      );
      expect(JSON.parse(json)).toEqual([]);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("covers every ordinary file exactly once across the four actual CI shards", async () => {
    const listed = (
      await Promise.all(
        [1, 2, 3, 4].map((index) =>
          listedFiles(
            "--project",
            "parallel",
            "--project",
            "isolated",
            "--project",
            "serial",
            `--maxWorkers=${shardWorkers}`,
            "--shard",
            `${index}/4`,
          ),
        ),
      )
    ).flat();
    expect(listed.sort()).toEqual(ordinaryFiles);
  });

  it("lists the browser and transfer files only in their dedicated projects", () => {
    // Globs match case-sensitively on Linux but not on every filesystem.
    expect(
      files.filter(
        (file) =>
          file.toLowerCase().includes(SERVER_BROWSER_TEST_FILTER) &&
          !file.includes(SERVER_BROWSER_TEST_FILTER),
      ),
      `name real-Chromium files *${SERVER_BROWSER_TEST_FILTER} in lowercase`,
    ).toEqual([]);
    const browserFiles = files.filter((file) => file.endsWith(SERVER_BROWSER_TEST_FILTER));
    expect(browserFiles.length).toBeGreaterThan(0);
    expect([...browserFiles, SERVER_TRANSFER_BUDGET_TEST].sort()).toEqual(
      files.filter(outsideShards),
    );
    expect(listedByProject("browser")).toEqual(browserFiles.toSorted());
    expect(listedByProject("transfer")).toEqual([SERVER_TRANSFER_BUDGET_TEST]);
  });

  it("keeps parallel-listed tests and their local helpers free of process-global test hooks", () => {
    const findings: Array<string> = [];
    for (const file of PARALLEL_SERVER_TESTS) {
      const absolute = NodePath.join(serverDir, file);
      findings.push(
        ...scanParallelSource(NodeFS.readFileSync(absolute, "utf8"), file, {
          isImportedHelper: false,
        }),
      );
      for (const helper of collectLocalImports(absolute)) {
        for (const finding of getHelperFindings(helper)) {
          findings.push(`${file} -> ${finding}`);
        }
      }
    }
    expect(findings).toEqual([]);
  });

  it("parallel-safety scanner catches template interpolation, Object.assign, aliased vi, and imported hooks", () => {
    expect(
      scanParallelSource("Object.assign(process.env, { FOO: '1' });", "a.test.ts", {
        isImportedHelper: false,
      }),
    ).toEqual(["a.test.ts:1 uses process.env Object.assign"]);
    expect(
      scanParallelSource("const x = `${(process.env.FOO = '1')}`;", "b.test.ts", {
        isImportedHelper: false,
      }),
    ).toEqual(["b.test.ts:1 uses process.env write"]);
    expect(
      scanParallelSource(
        'import { vi as vitestApi } from "vite-plus/test";\nvitestApi.mock("./foo.ts");',
        "c.test.ts",
        { isImportedHelper: false },
      ),
    ).toEqual(["c.test.ts:2 uses aliased module mocks or stubs (vitestApi)"]);
    expect(
      scanParallelSource("beforeAll(() => {});", "d.test.ts -> helper.testkit.ts", {
        isImportedHelper: true,
      }),
    ).toEqual([
      "d.test.ts -> helper.testkit.ts:1 registers top-level Vitest lifecycle hooks on import",
    ]);
  });

  it("weights only files the shards run, and measures nearly all of them", () => {
    const sharded = new Set(ordinaryFiles);
    const weighted = Object.keys(shardWeights);

    expect(
      weighted.filter((file) => !sharded.has(file)),
      "stale or unsharded weights; run apps/server/scripts/update-test-shard-weights.ts <files>",
    ).toEqual([]);
    const unmeasured = [...sharded].filter((file) => !(file in shardWeights));
    expect(unmeasured.length, unmeasured.join("\n")).toBeLessThanOrEqual(UNMEASURED_LIMIT);
  });
});
