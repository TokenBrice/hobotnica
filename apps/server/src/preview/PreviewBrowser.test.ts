import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as PreviewBrowser from "./PreviewBrowser.ts";
import { playwrightChromiumDefaultArgs } from "./ServerBrowserContexts.ts";

// NTFS cannot enforce POSIX modes; choose the host platform.
const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
const executableName =
  hostPlatform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";

const writeExecutable = Effect.fn("test.writeExecutable")(function* (
  filePath: string,
  mode = 0o755,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, "#!/bin/sh\necho 'Google Chrome 140.0.7339.127'\n");
  if (hostPlatform !== "win32") {
    yield* fs.chmod(filePath, mode);
  }
});

it.layer(NodeServices.layer)("PreviewBrowser", (it) => {
  it.effect(
    "resolves HOBOTNICA_BROWSER_EXECUTABLE first and fails cleanly when it is missing or not executable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-preview-browser-" });
        const customBinary = path.join(baseDir, "custom-chrome");
        const systemBinary = path.join(baseDir, "system-chrome");
        yield* writeExecutable(customBinary);
        yield* writeExecutable(systemBinary);

        const resolved = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: { HOBOTNICA_BROWSER_EXECUTABLE: customBinary },
          systemCandidates: [systemBinary],
        }).pipe(
          Effect.flatMap((browser) => browser.executable),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.Architecture, "x64"),
        );
        expect(resolved).toBe(customBinary);

        // A missing override MUST fail cleanly instead of falling back to system binaries or downloading.
        const missingPath = path.join(baseDir, "does-not-exist-chrome");
        const missingBrowser = yield* PreviewBrowser.makePreviewBrowser({
          baseDir,
          env: { HOBOTNICA_BROWSER_EXECUTABLE: missingPath },
          systemCandidates: [systemBinary],
        }).pipe(
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.provideService(HostProcess.Architecture, "x64"),
        );
        const missingError = yield* missingBrowser.executable.pipe(Effect.flip);
        expect(missingError._tag).toBe("PreviewBrowserInstallError");
        expect(missingError.message).toContain("HOBOTNICA_BROWSER_EXECUTABLE");
        expect(missingError.message).toContain(missingPath);
        expect(yield* missingBrowser.installed).toEqual(Option.none());

        if (hostPlatform !== "win32") {
          const nonExecutable = path.join(baseDir, "not-executable-chrome");
          yield* writeExecutable(nonExecutable, 0o644);
          const nonExecError = yield* PreviewBrowser.makePreviewBrowser({
            baseDir,
            env: { HOBOTNICA_BROWSER_EXECUTABLE: nonExecutable },
            systemCandidates: [systemBinary],
          }).pipe(
            Effect.flatMap((browser) => browser.executable),
            Effect.flip,
            Effect.provideService(HostProcess.Platform, hostPlatform),
            Effect.provideService(HostProcess.Architecture, "x64"),
          );
          expect(nonExecError._tag).toBe("PreviewBrowserInstallError");
          expect(nonExecError.message).toContain(nonExecutable);
        }
      }),
  );

  it.effect("resolves system Chromium/Chrome candidates in strict order before baseDir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-preview-browser-" });
      const firstCandidate = path.join(baseDir, "sys", "chromium");
      const secondCandidate = path.join(baseDir, "sys", "google-chrome-stable");
      const managedCandidate = path.join(baseDir, "browser", executableName);
      yield* writeExecutable(secondCandidate);
      yield* writeExecutable(managedCandidate);

      const browser = yield* PreviewBrowser.makePreviewBrowser({
        baseDir,
        env: {},
        systemCandidates: [firstCandidate, secondCandidate],
      }).pipe(
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.Architecture, "x64"),
      );

      expect(yield* browser.executable).toBe(secondCandidate);
      expect(yield* browser.installed).toEqual(Option.some(secondCandidate));

      // Once the higher-priority candidate appears, strict ordering picks it.
      yield* writeExecutable(firstCandidate);
      expect(yield* browser.executable).toBe(firstCandidate);
    }),
  );

  it.effect("falls back to explicit opt-in browser paths inside Hobotnica baseDir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-preview-browser-" });
      const legacyOlder = path.join(
        baseDir,
        "tools",
        "chrome-headless-shell",
        hostPlatform === "win32" ? "win64" : "linux64",
        "140.0.0.1",
        executableName,
      );
      const legacyNewer = path.join(
        baseDir,
        "tools",
        "chrome-headless-shell",
        hostPlatform === "win32" ? "win64" : "linux64",
        "158.0.0.2",
        executableName,
      );
      yield* writeExecutable(legacyOlder);
      yield* writeExecutable(legacyNewer);

      const browser = yield* PreviewBrowser.makePreviewBrowser({
        baseDir,
        env: {},
        systemCandidates: [path.join(baseDir, "missing-system-chrome")],
      }).pipe(
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.Architecture, "x64"),
      );

      expect(yield* browser.executable).toBe(legacyNewer);

      // Direct <baseDir>/browser/chrome-headless-shell takes precedence over legacy tools path.
      const directManaged = path.join(baseDir, "browser", executableName);
      yield* writeExecutable(directManaged);
      expect(yield* browser.executable).toBe(directManaged);
      expect(yield* browser.installed).toEqual(Option.some(directManaged));
    }),
  );

  it.effect("returns an actionable error and never downloads when no local browser exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "hobotnica-preview-browser-" });
      const browser = yield* PreviewBrowser.makePreviewBrowser({
        baseDir,
        env: {},
        systemCandidates: [path.join(baseDir, "absent-chrome")],
      }).pipe(
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.Architecture, "x64"),
      );

      const error = yield* browser.executable.pipe(Effect.flip);
      expect(error._tag).toBe("PreviewBrowserInstallError");
      expect(error.message).toContain("HOBOTNICA_BROWSER_EXECUTABLE");
      expect(error.message).toContain("hobotnica browser setup");
      expect(yield* browser.installed).toEqual(Option.none());
      expect(yield* fs.exists(path.join(baseDir, "tools"))).toBe(false);
    }),
  );

  it("declares all required anti-phone-home Chromium flags without duplicates", () => {
    const required = [
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-pings",
      "--disable-domain-reliability",
      "--metrics-recording-only",
      "--disable-default-apps",
      "--no-first-run",
      "--disable-client-side-phishing-detection",
      "--disable-breakpad",
    ];
    for (const flag of required) {
      expect(PreviewBrowser.ANTI_PHONE_HOME_CHROMIUM_ARGS).toContain(flag);
    }
    expect(new Set(PreviewBrowser.ANTI_PHONE_HOME_CHROMIUM_ARGS).size).toBe(
      PreviewBrowser.ANTI_PHONE_HOME_CHROMIUM_ARGS.length,
    );
  });

  const effectiveFeatureFlags = (defaults: ReadonlyArray<string>) => {
    const { args, ignoreDefaultArgs } = PreviewBrowser.antiPhoneHomeChromiumOptions(defaults);
    return [...defaults, ...args].filter(
      (arg) => arg.startsWith("--disable-features=") && !ignoreDefaultArgs.includes(arg),
    );
  };

  it.effect("preserves Playwright's disabled features in one Chromium switch", () =>
    Effect.gen(function* () {
      const defaults = yield* Effect.promise(playwrightChromiumDefaultArgs);
      const prefix = "--disable-features=";
      const disabled = defaults.filter((arg) => arg.startsWith(prefix));
      const features = disabled.flatMap((arg) => arg.slice(prefix.length).split(","));
      expect(features).toEqual(
        expect.arrayContaining([
          "NetworkTimeServiceQuerying",
          "AimEnabled",
          "PreconnectToSearch",
          "HttpsUpgrades",
        ]),
      );
      const effective = effectiveFeatureFlags(defaults);
      expect(effective).toHaveLength(1);
      const merged = effective[0]!.slice(prefix.length).split(",");
      expect(merged).toEqual(
        expect.arrayContaining([...features, "OptimizationHints", "MediaRouter", "Translate"]),
      );
      expect(new Set(merged).size).toBe(merged.length);
      expect(merged).not.toContain("WebAssemblyTrapHandler");
    }),
  );

  it("keeps an already complete Playwright switch through exact-value filtering", () => {
    const flag = "--disable-features=MediaRouter,OptimizationHints,Translate";
    expect(effectiveFeatureFlags([flag])).toEqual([flag]);
  });
});
