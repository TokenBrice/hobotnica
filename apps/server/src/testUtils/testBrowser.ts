// @effect-diagnostics nodeBuiltinImport:off - Browser tests resolve their Chromium on disk before any Effect runtime exists.
import * as NodeFS from "node:fs";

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

/**
 * The Chromium a real-browser test launches: a configured one, a system one, then Playwright's own
 * download. Locally a missing browser is undefined so callers can skip; CI must have one, so it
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
