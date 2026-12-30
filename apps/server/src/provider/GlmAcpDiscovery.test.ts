import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, type ProviderInstanceConfig } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import {
  discoverLocalGlmAcpExecutable,
  GLM_ACP_BINARY_NAME,
  GLM_ACP_INSTANCE_ID,
  isGlmAcpRepairCandidate,
} from "./GlmAcpDiscovery.ts";

const writeFileWithMode = Effect.fnUntraced(function* (
  filePath: string,
  options: { readonly executable: boolean; readonly mtimeSeconds?: number },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, "#!/bin/sh\nexit 0\n");
  yield* fileSystem.chmod(filePath, options.executable ? 0o755 : 0o644);
  if (options.mtimeSeconds !== undefined) {
    yield* fileSystem.utimes(filePath, options.mtimeSeconds, options.mtimeSeconds);
  }
});

const runDiscovery = (options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly cwd: string;
}) =>
  discoverLocalGlmAcpExecutable().pipe(
    Effect.provideService(HostProcess.Environment, options.env),
    Effect.provideService(HostProcess.HomeDirectory, options.homeDir),
    Effect.provideService(HostProcess.WorkingDirectory, options.cwd),
    Effect.provideService(HostProcess.Platform, "linux"),
  );

describe("GlmAcpDiscovery", () => {
  it("exports the canonical GLM ACP instance id and binary name", () => {
    expect(GLM_ACP_INSTANCE_ID).toBe("glm-acp");
    expect(GLM_ACP_BINARY_NAME).toBe("glm-acp-agent");
  });

  describe("isGlmAcpRepairCandidate", () => {
    const acp = (displayName?: string): ProviderInstanceConfig => ({
      driver: ProviderDriverKind.make("acpRegistry"),
      ...(displayName === undefined ? {} : { displayName }),
    });

    it("matches acpRegistry instances by instanceId or displayName containing glm", () => {
      expect(isGlmAcpRepairCandidate("glm-acp", acp())).toBe(true);
      expect(isGlmAcpRepairCandidate("my-GLM-local", acp("Custom"))).toBe(true);
      expect(isGlmAcpRepairCandidate("custom-acp", acp("Zhipu GLM"))).toBe(true);
    });

    it("rejects non-acpRegistry drivers and unrelated acpRegistry instances", () => {
      expect(
        isGlmAcpRepairCandidate("glm-codex", {
          driver: ProviderDriverKind.make("codex"),
          displayName: "GLM",
        }),
      ).toBe(false);
      expect(isGlmAcpRepairCandidate("devReplay", acp("Replay (dev)"))).toBe(false);
    });

    it("lets a configured executable or agent decide over a GLM-looking name", () => {
      const withConfig = (
        displayName: string,
        config: Record<string, unknown>,
      ): ProviderInstanceConfig => ({ ...acp(displayName), config });
      expect(
        isGlmAcpRepairCandidate(
          "opencode-glm",
          withConfig("OpenCode (GLM)", { source: "local", commandPath: "/usr/bin/opencode" }),
        ),
      ).toBe(false);
      expect(
        isGlmAcpRepairCandidate(
          "work",
          withConfig("Work", { source: "local", commandPath: "/opt/old/glm-acp-agent" }),
        ),
      ).toBe(true);
      expect(
        isGlmAcpRepairCandidate(
          "zhipu",
          withConfig("Zhipu", { source: "registry", agentId: "glm-acp-agent" }),
        ),
      ).toBe(true);
      expect(
        isGlmAcpRepairCandidate(
          "glm-kimi",
          withConfig("GLM", { source: "registry", agentId: "kimi" }),
        ),
      ).toBe(false);
      expect(
        isGlmAcpRepairCandidate(
          "zhipu",
          withConfig("Zhipu", { source: "registry", agentId: "glm" }),
        ),
      ).toBe(false);
      // A configured executable decides even for the canonical id.
      expect(
        isGlmAcpRepairCandidate(
          GLM_ACP_INSTANCE_ID,
          withConfig("GLM", { source: "local", commandPath: "/usr/bin/opencode" }),
        ),
      ).toBe(false);
      expect(
        isGlmAcpRepairCandidate(
          GLM_ACP_INSTANCE_ID,
          withConfig("Agent", { source: "local", commandPath: "/opt/glm/glm-acp-agent" }),
        ),
      ).toBe(true);
      // With neither an executable nor an agent, the canonical id is GLM's.
      expect(
        isGlmAcpRepairCandidate(GLM_ACP_INSTANCE_ID, withConfig("Agent", { source: "local" })),
      ).toBe(true);
    });
  });

  effectIt.effect("prefers HOBOTNICA_GLM_ACP_AGENT override over PATH and XDG share", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "glm-discovery-env-" }),
      );
      const homeDir = path.join(root, "home");
      const overrideBin = path.join(root, "override", GLM_ACP_BINARY_NAME);
      const pathDir = path.join(root, "path-bin");
      const pathBin = path.join(pathDir, GLM_ACP_BINARY_NAME);
      const xdgDataHome = path.join(root, "xdg-share");
      const xdgBin = path.join(xdgDataHome, GLM_ACP_BINARY_NAME, "39ecd3f", GLM_ACP_BINARY_NAME);

      yield* writeFileWithMode(overrideBin, { executable: true });
      yield* writeFileWithMode(pathBin, { executable: true });
      yield* writeFileWithMode(xdgBin, { executable: true });

      const discovered = yield* runDiscovery({
        env: {
          HOBOTNICA_GLM_ACP_AGENT: `  ${overrideBin}  `,
          PATH: pathDir,
          XDG_DATA_HOME: xdgDataHome,
        },
        homeDir,
        cwd: root,
      });

      expect(discovered).toBe(overrideBin);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "ignores a relative HOBOTNICA_GLM_ACP_AGENT and prefers PATH over XDG share",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "glm-discovery-path-" }),
        );
        const homeDir = path.join(root, "home");
        const pathDir = path.join(root, "path-bin");
        const pathBin = path.join(pathDir, GLM_ACP_BINARY_NAME);
        const xdgDataHome = path.join(root, "xdg-share");
        const xdgBin = path.join(xdgDataHome, GLM_ACP_BINARY_NAME, "39ecd3f", GLM_ACP_BINARY_NAME);

        yield* writeFileWithMode(pathBin, { executable: true });
        yield* writeFileWithMode(xdgBin, { executable: true });

        const discovered = yield* runDiscovery({
          env: {
            HOBOTNICA_GLM_ACP_AGENT: `./${GLM_ACP_BINARY_NAME}`,
            PATH: pathDir,
            XDG_DATA_HOME: xdgDataHome,
          },
          homeDir,
          cwd: pathDir,
        });

        expect(discovered).toBe(pathBin);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect("picks the newest mtime across XDG share commit-hash directories", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "glm-discovery-xdg-" }),
      );
      const homeDir = path.join(root, "home");
      const xdgDataHome = path.join(homeDir, ".local", "share");
      const olderHashDir = path.join(xdgDataHome, GLM_ACP_BINARY_NAME, "ff99aa0");
      const newestHashDir = path.join(xdgDataHome, GLM_ACP_BINARY_NAME, "0a1b2c3");
      const middleHashDir = path.join(xdgDataHome, GLM_ACP_BINARY_NAME, "39ecd3f");

      const olderBin = path.join(olderHashDir, GLM_ACP_BINARY_NAME);
      const newestBin = path.join(newestHashDir, GLM_ACP_BINARY_NAME);
      const middleBin = path.join(middleHashDir, GLM_ACP_BINARY_NAME);

      yield* writeFileWithMode(olderBin, { executable: true, mtimeSeconds: 1_700_000_000 });
      yield* writeFileWithMode(newestBin, { executable: true, mtimeSeconds: 1_700_000_200 });
      yield* writeFileWithMode(middleBin, { executable: true, mtimeSeconds: 1_700_000_100 });

      yield* fileSystem.utimes(olderHashDir, 1_700_000_000, 1_700_000_000);
      yield* fileSystem.utimes(newestHashDir, 1_700_000_200, 1_700_000_200);
      yield* fileSystem.utimes(middleHashDir, 1_700_000_100, 1_700_000_100);

      const discovered = yield* runDiscovery({
        env: { PATH: "" },
        homeDir,
        cwd: root,
      });

      expect(discovered).toBe(newestBin);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "rejects non-executable files and paths inside ~/.t3 (direct and symlinked)",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "glm-discovery-reject-" }),
        );
        const homeDir = path.join(root, "home");

        const stockT3Bin = path.join(homeDir, ".t3", "bin", GLM_ACP_BINARY_NAME);
        yield* writeFileWithMode(stockT3Bin, { executable: true });

        const symlinkDir = path.join(root, "symlink-bin");
        yield* fileSystem.makeDirectory(symlinkDir, { recursive: true });
        const symlinkToStockT3 = path.join(symlinkDir, GLM_ACP_BINARY_NAME);
        yield* fileSystem.symlink(stockT3Bin, symlinkToStockT3);

        const nonExecDir = path.join(root, "non-exec-bin");
        const nonExecBin = path.join(nonExecDir, GLM_ACP_BINARY_NAME);
        yield* writeFileWithMode(nonExecBin, { executable: false });

        const xdgDataHome = path.join(root, "xdg-share");
        const xdgNonExecBin = path.join(
          xdgDataHome,
          GLM_ACP_BINARY_NAME,
          "bad1111",
          GLM_ACP_BINARY_NAME,
        );
        yield* writeFileWithMode(xdgNonExecBin, { executable: false });

        const rejected = yield* runDiscovery({
          env: {
            HOBOTNICA_GLM_ACP_AGENT: stockT3Bin,
            PATH: `${symlinkDir}:${nonExecDir}`,
            XDG_DATA_HOME: xdgDataHome,
          },
          homeDir,
          cwd: root,
        });

        expect(rejected).toBeNull();

        const validFallback = path.join(
          xdgDataHome,
          GLM_ACP_BINARY_NAME,
          "good222",
          GLM_ACP_BINARY_NAME,
        );
        yield* writeFileWithMode(validFallback, { executable: true });

        const recovered = yield* runDiscovery({
          env: {
            HOBOTNICA_GLM_ACP_AGENT: symlinkToStockT3,
            PATH: `${path.dirname(stockT3Bin)}:${nonExecDir}`,
            XDG_DATA_HOME: xdgDataHome,
          },
          homeDir,
          cwd: root,
        });

        expect(recovered).toBe(validFallback);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
