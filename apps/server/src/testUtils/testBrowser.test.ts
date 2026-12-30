import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@hobotnica/shared/HostProcess";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { testBrowserExecutable, testBrowserLaunchOptions } from "./testBrowser.ts";

let dir = "";
let configured = "";
let headlessShell = "";
let system = "";
let bundled = "";
let notExecutable = "";
let missing = "";
let fullChromium = "";
let shell = "";

beforeAll(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-test-browser-"));
  const write = (name: string, mode: number) => {
    const path = NodePath.join(dir, name);
    NodeFS.writeFileSync(path, "#!/bin/sh\n", { mode });
    return path;
  };
  configured = write("configured", 0o755);
  headlessShell = write("headless-shell", 0o755);
  system = write("system", 0o755);
  bundled = write("bundled", 0o755);
  notExecutable = write("not-executable", 0o644);
  missing = NodePath.join(dir, "missing");
  const playwright = NodePath.join(dir, "ms-playwright");
  const writeInstall = (install: string, build: string, name: string, mode: number) => {
    NodeFS.mkdirSync(NodePath.join(playwright, install, build), { recursive: true });
    return write(NodePath.join("ms-playwright", install, build, name), mode);
  };
  fullChromium = NodePath.join(playwright, "chromium-1200", "chrome-linux", "chrome");
  shell = writeInstall(
    "chromium_headless_shell-1200",
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
    0o755,
  );
  writeInstall("chromium_headless_shell-1300", "chrome-linux", "headless_shell", 0o644);
});

afterAll(() => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("test browser", () => {
  it("prefers the configured browser, then the headless shell, a system browser, and Playwright's", () => {
    const resolve = (env: Record<string, string>, candidates: Array<string>, download?: string) =>
      testBrowserExecutable(env, candidates, () => download);

    expect(
      resolve(
        { HOBOTNICA_BROWSER_EXECUTABLE: configured, HOBOTNICA_TEST_HEADLESS_SHELL: headlessShell },
        [system],
      ),
    ).toBe(configured);
    expect(resolve({ HOBOTNICA_TEST_HEADLESS_SHELL: headlessShell }, [system])).toBe(headlessShell);
    expect(resolve({}, [missing, notExecutable, system], bundled)).toBe(system);
    expect(resolve({}, [missing], bundled)).toBe(bundled);
  });

  it("finds Playwright's headless shell when its full Chromium is not installed", () => {
    expect(testBrowserExecutable({}, [missing], () => fullChromium)).toBe(shell);
    expect(testBrowserExecutable({ CI: "true" }, [missing], () => fullChromium)).toBe(shell);
  });

  it("leaves a missing browser to the test locally but fails it in CI", () => {
    expect(testBrowserExecutable({}, [missing], () => missing)).toBeUndefined();
    expect(() => testBrowserExecutable({ CI: "true" }, [missing], () => undefined)).toThrow(
      "HOBOTNICA_BROWSER_EXECUTABLE",
    );
  });

  it("refuses a configured browser it cannot run instead of falling back", () => {
    for (const path of [missing, notExecutable]) {
      expect(() =>
        testBrowserExecutable({ HOBOTNICA_BROWSER_EXECUTABLE: path }, [system], () => bundled),
      ).toThrow(path);
    }
    expect(testBrowserLaunchOptions({ HOBOTNICA_BROWSER_EXECUTABLE: configured })).toEqual({
      executablePath: configured,
    });
  });
});
