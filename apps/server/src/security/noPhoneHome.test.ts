// @effect-diagnostics nodeBuiltinImport:off -- CI gate scans production files directly on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind } from "@hobotnica/contracts";
import * as ModelCatalog from "@hobotnica/provider-core/server/ModelCatalog";
import * as ProviderLatestVersions from "@hobotnica/provider-core/server/ProviderLatestVersions";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";

import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";

const FORBIDDEN_UPSTREAM_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly regex: RegExp;
}> = [
  {
    label: "raw.githubusercontent.com/pingdotgg",
    regex: /raw\.githubusercontent\.com\/pingdotgg/i,
  },
  {
    label: "api.github.com/repos/pingdotgg",
    regex: /api\.github\.com\/repos\/pingdotgg/i,
  },
  {
    label: "raw.githubusercontent.com/.../model-manifest.json",
    regex: /raw\.githubusercontent\.com\/[^\s"'`]*model-manifest\.json/i,
  },
  {
    label: "storage.googleapis.com/antigravity-public",
    regex: /storage\.googleapis\.com\/antigravity-public/i,
  },
  {
    label: "antigravity-cli-auto-updater",
    regex: /antigravity-cli-auto-updater/i,
  },
  {
    label: "storage.googleapis.com/chrome-for-testing-public",
    regex: /storage\.googleapis\.com\/chrome-for-testing-public/i,
  },
  {
    label: "releases.openai.com/codex/channels",
    regex: /releases\.openai\.com\/codex\/channels/i,
  },
  {
    label: "downloads.claude.ai/claude-code-releases",
    regex: /downloads\.claude\.ai\/claude-code-releases/i,
  },
  { label: "registry.npmjs.org", regex: /registry\.npmjs\.org/i },
  { label: "cdn.agentclientprotocol.com", regex: /cdn\.agentclientprotocol\.com/i },
  { label: "t3.codes", regex: /\bt3\.codes\b/i },
];

const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  "testkit",
  "testUtils",
  "testFixtures",
  "oxlint-plugin-hobotnica",
]);

const APP_AND_PACKAGE_EXTENSIONS = new Set([".ts", ".tsx", ".rs", ".css", ".html"]);
const PACKAGING_LINUX_EXTENSIONS = new Set([".sh", ".lua", ".service", ".desktop"]);
const SCRIPT_EXTENSIONS = new Set([".ts", ".mjs", ".sh"]);
const SERVER_SCRIPT_EXTENSIONS = new Set([".ts"]);
const TEST_FILE_PATTERN = /\.(?:test|testkit)\.[^.]+$/u;
const WEB_SOURCE_FILE = /\.(?:css|html)$/i;
const WEB_URL = /(?:https?:\/\/|(?<=[\s"'(=])\/\/)([^/\s"'<>\x60)]+)/gi;
const LOOPBACK_AUTHORITY = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function walkMatchingFiles(
  rootDir: string,
  extensions: ReadonlySet<string>,
  results: Array<string>,
): void {
  if (!NodeFS.existsSync(rootDir)) return;
  for (const item of NodeFS.readdirSync(rootDir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (!EXCLUDED_DIRS.has(item.name)) {
        walkMatchingFiles(NodePath.join(rootDir, item.name), extensions, results);
      }
      continue;
    }
    if (!item.isFile()) continue;
    const ext = NodePath.extname(item.name);
    if (!extensions.has(ext) || TEST_FILE_PATTERN.test(item.name)) continue;
    results.push(NodePath.join(rootDir, item.name));
  }
}

function collectProductionSourceFiles(repoRoot: string): ReadonlyArray<string> {
  const results = [
    NodePath.join(repoRoot, "apps/cockpit/index.html"),
    NodePath.join(repoRoot, "apps/desktop/fallback/index.html"),
    NodePath.join(repoRoot, "apps/desktop/tauri.conf.json"),
  ];
  for (const parent of ["apps", "packages"]) {
    const parentDir = NodePath.join(repoRoot, parent);
    if (!NodeFS.existsSync(parentDir)) continue;
    for (const entry of NodeFS.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || EXCLUDED_DIRS.has(entry.name)) continue;
      walkMatchingFiles(
        NodePath.join(parentDir, entry.name, "src"),
        APP_AND_PACKAGE_EXTENSIONS,
        results,
      );
    }
  }
  walkMatchingFiles(
    NodePath.join(repoRoot, "packaging/linux"),
    PACKAGING_LINUX_EXTENSIONS,
    results,
  );
  walkMatchingFiles(NodePath.join(repoRoot, "scripts"), SCRIPT_EXTENSIONS, results);
  walkMatchingFiles(
    NodePath.join(repoRoot, "apps/server/scripts"),
    SERVER_SCRIPT_EXTENSIONS,
    results,
  );
  return results;
}

describe("zero-phone-home audit", () => {
  it("contains zero forbidden upstream/updater URLs across all production source files", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
    const files = collectProductionSourceFiles(repoRoot);
    expect(files.length).toBeGreaterThan(200);
    const relativeFiles = files.map((file) =>
      NodePath.relative(repoRoot, file).replaceAll("\\", "/"),
    );
    expect(
      relativeFiles.some((file) => file.startsWith("apps/desktop/src/") && file.endsWith(".rs")),
    ).toBe(true);
    expect(relativeFiles.some((file) => file.startsWith("packaging/linux/"))).toBe(true);
    expect(relativeFiles.some((file) => file.startsWith("scripts/"))).toBe(true);
    expect(relativeFiles).toContain("apps/cockpit/index.html");
    expect(relativeFiles).toContain("apps/cockpit/src/styles/tokens.css");
    expect(relativeFiles).toContain("apps/desktop/fallback/index.html");
    expect(relativeFiles).toContain("apps/desktop/tauri.conf.json");
    expect(relativeFiles.some((file) => file.startsWith("apps/server/scripts/"))).toBe(true);

    const violations: Array<string> = [];
    for (const absolutePath of files) {
      const relativePath = NodePath.relative(repoRoot, absolutePath).replaceAll("\\", "/");
      const webSource = WEB_SOURCE_FILE.test(relativePath);
      const lines = NodeFS.readFileSync(absolutePath, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        if (webSource) {
          for (const [url, authority] of line.matchAll(WEB_URL)) {
            if (!LOOPBACK_AUTHORITY.test(authority!)) {
              violations.push(`${relativePath}:${index + 1} [external URL]: ${url}`);
            }
          }
        }
        for (const { label, regex } of FORBIDDEN_UPSTREAM_PATTERNS) {
          if (regex.test(line)) {
            violations.push(`${relativePath}:${index + 1} [${label}]: ${line.trim()}`);
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it.effect(
    "PreviewBrowser resolves the first executable system candidate or HOBOTNICA_BROWSER_EXECUTABLE locally and never downloads on missing paths",
    () => {
      let httpCalls = 0;
      const trapHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => {
          httpCalls += 1;
          return Effect.die("PreviewBrowser must never make HTTP calls");
        }),
      );

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-no-phone-home-" });

        expect(
          PreviewBrowser.SYSTEM_BROWSER_CANDIDATES.every((candidate) =>
            NodePath.posix.isAbsolute(candidate),
          ),
        ).toBe(true);
        const missingCandidate = NodePath.join(baseDir, "missing-chromium");
        const nonExecutableCandidate = NodePath.join(baseDir, "plain-chromium");
        const firstExecutableCandidate = NodePath.join(baseDir, "system-chromium");
        const laterExecutableCandidate = NodePath.join(baseDir, "system-chrome");
        yield* fs.writeFileString(nonExecutableCandidate, "", { mode: 0o644 });
        yield* fs.writeFileString(firstExecutableCandidate, "", { mode: 0o755 });
        yield* fs.writeFileString(laterExecutableCandidate, "", { mode: 0o755 });
        // NTFS cannot enforce POSIX modes, so only other hosts can skip a non-executable file.
        const hostPlatform = HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
        const systemBrowser = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: {},
          systemCandidates: [
            missingCandidate,
            nonExecutableCandidate,
            firstExecutableCandidate,
            laterExecutableCandidate,
          ],
        }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
        expect(yield* systemBrowser.executable).toBe(
          hostPlatform === "win32" ? nonExecutableCandidate : firstExecutableCandidate,
        );

        const noSystemBrowser = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: {},
          systemCandidates:
            hostPlatform === "win32"
              ? [missingCandidate]
              : [missingCandidate, nonExecutableCandidate],
        }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
        const notFound = yield* noSystemBrowser.executable.pipe(Effect.flip);
        expect(notFound._tag).toBe("PreviewBrowserInstallError");
        expect(notFound.message).toContain(missingCandidate);

        const customBinary = NodePath.join(baseDir, "custom-chromium");
        yield* fs.writeFileString(customBinary, "#!/bin/sh\necho 'Chromium 140.0.0.0'\n", {
          mode: 0o755,
        });
        const overrideBrowser = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: { HOBOTNICA_BROWSER_EXECUTABLE: customBinary },
        }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
        expect(yield* overrideBrowser.executable).toBe(customBinary);

        const missingPath = NodePath.join(baseDir, "nonexistent-browser-binary");
        const missingBrowser = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: { HOBOTNICA_BROWSER_EXECUTABLE: missingPath },
        }).pipe(Effect.provideService(HostProcess.Platform, hostPlatform));
        const error = yield* missingBrowser.executable.pipe(Effect.flip);
        expect(error._tag).toBe("PreviewBrowserInstallError");
        expect(error.message).toContain(missingPath);
        expect(httpCalls).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, trapHttp)));
    },
  );

  it.effect("the bundled model catalog and ProviderLatestVersions make zero HTTP calls", () => {
    let httpCalls = 0;
    const trapHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => {
        httpCalls += 1;
        return Effect.die("Offline layers must never make HTTP calls");
      }),
    );

    return Effect.gen(function* () {
      const catalog = yield* ModelCatalog.ModelCatalog;
      const codex = ProviderDriverKind.make("codex");
      const models = (yield* catalog.current(codex))?.models;
      expect(models?.length).toBeGreaterThan(0);
      expect(catalog.bundled(codex)?.models.map(({ slug }) => slug)).toEqual(
        models?.map(({ slug }) => slug),
      );

      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      let lookupExecuted = false;
      const version = yield* latestVersions.cached(
        "@openai/codex",
        Effect.sync(() => {
          lookupExecuted = true;
          return "9.9.9";
        }),
      );
      expect(version).toBeNull();
      expect(lookupExecuted).toBe(false);
      expect(httpCalls).toBe(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ModelManifest.layerModelCatalog.pipe(Layer.provide(ModelManifest.layerBundledOnly)),
          ProviderLatestVersions.layer,
          trapHttp,
        ),
      ),
    );
  });
});
