// @effect-diagnostics nodeBuiltinImport:off -- Browser tests resolve their Chromium on disk before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { chromium } from "playwright-core";

import { SYSTEM_BROWSER_CANDIDATES } from "../preview/PreviewBrowser.ts";

type TestBrowserEnv = Readonly<Record<string, string | undefined>>;

const isExecutable = (path: string) => {
  try {
    NodeFS.accessSync(path, NodeFS.constants.X_OK);
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

const bundledExecutable = () => {
  try {
    return chromium.executablePath();
  } catch {
    return undefined;
  }
};

const PLAYWRIGHT_EXECUTABLE = /^(?:chrome|chrome-headless-shell|headless_shell)(?:\.exe)?$/;

const listDirectory = (dir: string) => {
  try {
    return NodeFS.readdirSync(dir).toSorted().toReversed();
  } catch {
    return [];
  }
};

// Playwright's browser directory holds <install>/<build>/<name>, such as
// chromium_headless_shell-1200/chrome-headless-shell-linux64/chrome-headless-shell, a layout
// `vp exec playwright install --only-shell` leaves without the full Chromium Playwright names.
const playwrightInstall = (download: string) => {
  const segments = download.split(/[\\/]/);
  const install = segments.findLastIndex((segment) => segment.startsWith("chromium"));
  if (install < 1) return undefined;
  const dir = segments.slice(0, install).join(NodePath.sep) || NodePath.sep;
  for (const name of listDirectory(dir)) {
    if (!name.startsWith("chromium")) continue;
    for (const build of listDirectory(NodePath.join(dir, name))) {
      for (const file of listDirectory(NodePath.join(dir, name, build))) {
        const path = NodePath.join(dir, name, build, file);
        if (PLAYWRIGHT_EXECUTABLE.test(file) && isExecutable(path)) return path;
      }
    }
  }
  return undefined;
};

/**
 * The Chromium a real-browser test launches: a configured one, a system one, then Playwright's own
 * download, full or headless shell. Locally a missing browser is undefined so callers can skip; CI must have one, so it
 * fails there instead of passing a job that ran nothing. Call it from a test or hook, never at
 * import, so non-browser files that share a module never need a browser.
 */
export const testBrowserExecutable = (
  env: TestBrowserEnv = process.env,
  candidates: ReadonlyArray<string> = SYSTEM_BROWSER_CANDIDATES,
  bundled: () => string | undefined = bundledExecutable,
): string | undefined => {
  const configured =
    env.HOBOTNICA_BROWSER_EXECUTABLE?.trim() || env.HOBOTNICA_TEST_HEADLESS_SHELL?.trim();
  if (configured) {
    if (isExecutable(configured)) return configured;
    throw new Error(`The configured test browser ${configured} is missing or not executable.`);
  }
  const found = candidates.find(isExecutable);
  if (found) return found;
  const download = bundled();
  if (download && isExecutable(download)) return download;
  const installed = download ? playwrightInstall(download) : undefined;
  if (installed) return installed;
  if (env.CI) {
    throw new Error(
      "No Chromium for the browser tests. Set HOBOTNICA_BROWSER_EXECUTABLE (the setup-chromium action does).",
    );
  }
  return undefined;
};

/** Launch options for Playwright; with no local browser, Playwright reports its own install hint. */
export const testBrowserLaunchOptions = (env: TestBrowserEnv = process.env) => {
  const executablePath = testBrowserExecutable(env);
  return executablePath ? { executablePath } : {};
};

export const MISSING_TEST_BROWSER =
  "No local Chromium: set HOBOTNICA_BROWSER_EXECUTABLE or install Chromium or Chrome to run this test.";
