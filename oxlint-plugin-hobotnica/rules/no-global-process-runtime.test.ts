import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-global-process-runtime");

describe("hobotnica/no-global-process-runtime", () => {
  rule.valid(
    "allows injected host process references",
    `
      import * as HostProcess from "@hobotnica/shared/HostProcess";
      import * as Effect from "effect/Effect";

      export const isWindows = Effect.map(HostProcess.Platform, (platform) => platform === "win32");
    `,
  );

  rule.valid(
    "allows unrelated process members",
    `
      process.exitCode = 1;
      const nodeEnv = process.env.NODE_ENV;
    `,
  );

  rule.valid(
    "allows unrelated node os imports",
    `
      import { tmpdir } from "node:os";

      export const tempDirectory = tmpdir();
    `,
  );

  rule.invalid(
    "reports direct platform reads",
    `
      export const isWindows = process.platform === "win32";
    `,
    (output) => {
      assert.match(output, /Use HostProcess\.Platform/);
    },
  );

  rule.invalid(
    "reports direct architecture reads",
    `
      export const isArm = process.arch === "arm64";
    `,
    (output) => {
      assert.match(output, /Use HostProcess\.Architecture/);
    },
  );

  rule.invalid(
    "reports globalThis process platform reads",
    `
      export const terminalName = globalThis.process.platform === "win32" ? "xterm-color" : "xterm-256color";
    `,
  );

  rule.invalid(
    "reports node os namespace platform reads",
    `
      import * as NodeOS from "node:os";

      export const isWindows = NodeOS.platform() === "win32";
    `,
    (output) => {
      assert.match(output, /Use HostProcess\.Platform/);
    },
  );

  rule.invalid(
    "reports renamed node os architecture imports",
    `
      import { arch as hostArch } from "node:os";

      export const isArm = hostArch() === "arm64";
    `,
    (output) => {
      assert.match(output, /Use HostProcess\.Architecture/);
    },
  );

  rule.invalid(
    "reports default node os platform reads",
    `
      import os from "node:os";

      export const isWindows = os.platform() === "win32";
    `,
  );
  rule.valid(
    "allows lexically shadowed process bindings and dynamic keys",
    `
      import * as NodeProcess from "node:process";

      export function readShadowed(process: { platform: string; arch: string }) {
        const { platform } = process;
        return [process.platform, process.arch, platform];
      }

      export function readShadowedImport(NodeProcess: { platform: string }) {
        return NodeProcess.platform;
      }

      export function readDynamic(platform: "exitCode") {
        return [process[platform], NodeProcess[platform]];
      }
    `,
  );

  rule.invalid(
    "reports node:process namespace, default, and named imports",
    `
      import * as NodeProcess from "node:process";
      import proc, { platform } from "node:process";

      export const values = [NodeProcess.platform, proc.arch, platform];
    `,
    undefined,
    3,
  );

  rule.invalid(
    "reports destructuring platform or arch from process, globalThis.process, or NodeProcess",
    `
      import * as NodeProcess from "node:process";

      const { platform } = process;
      const { arch } = globalThis.process;
      const { platform: nodePlatform } = NodeProcess;
      export const values = [platform, arch, nodePlatform];
    `,
    undefined,
    3,
  );

  rule.invalid(
    "reports static computed process platform reads",
    `
      export const isWindows = process["platform"] === "win32";
    `,
  );
});
