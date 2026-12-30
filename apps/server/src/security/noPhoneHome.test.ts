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
const EXTERNAL_URL = /https?:\/\/(\[[^\]]+\]|[^/\s"'`<>(),;\\]+)(?:\/[^\s"'`<>(),;\\]*)?/gi;
const LOOPBACK_AUTHORITY = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])$/i;

/**
 * Explicit allowlist of external HTTP(S) hosts permitted in scanned non-test production source files.
 * Adding any new external host requires documenting why it is requested or non-networked here.
 */
const ALLOWED_EXTERNAL_HOSTS: ReadonlySet<string> = new Set([
  // Provider APIs & OAuth (explicitly requested by configured providers / user actions)
  "accounts.google.com",
  "antigravity.google",
  "api.anthropic.com",
  "api.openai.com",
  "api.z.ai",
  "auth.openai.com",
  "chatgpt.com",
  // GitHub & source-control integrations
  "api.github.com",
  "cli.github.com",
  "dev.azure.com",
  "github.com",
  // Protocol, XML namespace, schema URIs & documentation comments (never fetched)
  "agent-plugins.org",
  "agentclientprotocol.com",
  "developers.openai.com",
  "fetch.spec.whatwg.org",
  "platform.claude.com",
  "purl.oclc.org",
  "schema.tauri.app",
  "schemas.openxmlformats.org",
  "www.w3.org",
  // Synthetic local / RFC 2606 placeholder origins & Rust inline #[cfg(test)] fixtures
  "127.0.0.2",
  "app.hobotnica.local",
  "cockpit.example",
  "evil.example",
  "example.com",
  "example.invalid",
  "example.test",
  "hobotnica-page.localhost",
  "hobotnica.invalid",
  "hobotnica.local",
  "media.invalid",
  "tauri.localhost",
]);

/** Fixture-only hosts permitted solely inside their owning test-corpus / mock script files. */
const FILE_SCOPED_FIXTURE_HOSTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["packages/shared/src/testing/markdownTextCorpus.ts", new Set(["a.com", "b.com", "x", "x.com"])],
  ["apps/server/scripts/acp-mock-agent.ts", new Set(["vertexaisearch.cloud.google.com"])],
]);

function extractStaticExternalHost(rawAuthority: string): string | null {
  const authority = rawAuthority.split(/[?#]/, 1)[0] ?? "";
  const atIndex = authority.lastIndexOf("@");
  let hostAndPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  // Skip JS/shell (`${...}`, `[${...}]`) and Rust format (`{...}`) dynamic host interpolations.
  if (
    hostAndPort.startsWith("${") ||
    hostAndPort.startsWith("[${") ||
    /^\{[^}]+\}(?::|$)/.test(hostAndPort)
  ) {
    return null;
  }
  const templateIndex = hostAndPort.indexOf("${");
  if (templateIndex !== -1) {
    const staticPrefix = hostAndPort.slice(0, templateIndex);
    // Dynamic subdomains such as `https://api.${host}` carry no static target host.
    if (staticPrefix.length === 0 || staticPrefix.endsWith(".")) return null;
    hostAndPort = staticPrefix;
  }
  const host = hostAndPort.startsWith("[")
    ? (/^\[[^\]]+\]/.exec(hostAndPort)?.[0] ?? "")
    : (hostAndPort.split(":", 1)[0] ?? "");
  const normalized = host.toLowerCase().replace(/\.+$/u, "");
  return normalized.length > 0 ? normalized : null;
}

function findUnlistedExternalHosts(
  line: string,
  relativePath?: string,
): ReadonlyArray<{ readonly url: string; readonly host: string }> {
  const unlisted: Array<{ readonly url: string; readonly host: string }> = [];
  const fileScoped =
    relativePath === undefined ? undefined : FILE_SCOPED_FIXTURE_HOSTS.get(relativePath);
  for (const [url, rawAuthority] of line.matchAll(EXTERNAL_URL)) {
    const host = extractStaticExternalHost(rawAuthority!);
    if (host === null || LOOPBACK_HOST.test(host)) continue;
    if (ALLOWED_EXTERNAL_HOSTS.has(host) || fileScoped?.has(host)) continue;
    unlisted.push({ url, host });
  }
  return unlisted;
}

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
        for (const { url, host } of findUnlistedExternalHosts(line, relativePath)) {
          violations.push(`${relativePath}:${index + 1} [unlisted host: ${host}]: ${url}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("catches unlisted external host URLs via the allowlist helper", () => {
    expect(
      findUnlistedExternalHosts(
        'await fetch("https://unexpected-telemetry.example.net/ping");',
        "apps/server/src/server.ts",
      ),
    ).toEqual([
      {
        url: "https://unexpected-telemetry.example.net/ping",
        host: "unexpected-telemetry.example.net",
      },
    ]);

    expect(
      findUnlistedExternalHosts(
        'const urls = ["http://evil-beacon.example.org:8443/report", "https://user:pass@rogue.example.net/data", "https://[2001:db8::1]/ping", `https://rogue.example.net${path}`];',
        "apps/server/src/server.ts",
      ).map(({ host }) => host),
    ).toEqual([
      "evil-beacon.example.org",
      "rogue.example.net",
      "[2001:db8::1]",
      "rogue.example.net",
    ]);

    // File-scoped fixture hosts must still be caught outside their owning fixture file.
    expect(
      findUnlistedExternalHosts('const u = "https://x.com/ping";', "apps/server/src/server.ts"),
    ).toEqual([{ url: "https://x.com/ping", host: "x.com" }]);
    expect(
      findUnlistedExternalHosts(
        'const u = "https://x.com/ping";',
        "packages/shared/src/testing/markdownTextCorpus.ts",
      ),
    ).toEqual([]);

    // Allowlisted hosts, loopback URLs, and dynamic host templates pass.
    expect(
      findUnlistedExternalHosts(
        'const ok = ["https://api.github.com/repos/org/repo", "http://127.0.0.1:3873/api", "http://localhost:5833", "http://[::1]:3873", `https://${host}/path`, `https://api.${host}/graphql`];',
        "apps/server/src/server.ts",
      ),
    ).toEqual([]);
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
