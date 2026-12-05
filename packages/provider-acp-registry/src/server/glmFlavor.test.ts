import { type ProviderInstanceEnvironment, SecretProviderId } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { isGlmAcpRegistrySettings, resolveAcpRegistryProcessEnvironment } from "./glmFlavor.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const glmSettings = decodeSettings({ source: "registry", agentId: "glm-acp-agent" });
const host = {
  PATH: "/usr/bin",
  Z_AI_API_KEY: "host-key.Ambient0001",
  ZAI_API_KEY: "host-alias.Ambient02",
};
const literal = (name: string, value: string) => ({ name, value, sensitive: true });
const legacyReference = (name: string) => ({
  name,
  value: { provider: SecretProviderId.make("personal"), reference: "op://Private/GLM/key" },
  sensitive: true,
});
const resolve = (
  instanceEnvironment: ProviderInstanceEnvironment,
  hostEnvironment: NodeJS.ProcessEnv = host,
  settings = glmSettings,
  platform: NodeJS.Platform = "linux",
) =>
  resolveAcpRegistryProcessEnvironment({ settings, instanceEnvironment, hostEnvironment }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, "/home/test"),
    Effect.provideService(HostProcess.Platform, platform),
  );

describe("glmFlavor", () => {
  it("detects GLM by registry agent id or local executable name only", () => {
    const isGlm = (input: Record<string, unknown>) =>
      isGlmAcpRegistrySettings(decodeSettings(input));
    expect(isGlm({ source: "registry", agentId: "glm-acp-agent" })).toBe(true);
    expect(isGlm({ source: "local", commandPath: "/opt/bin/glm" })).toBe(true);
    expect(isGlm({ source: "local", commandPath: "C:\\Tools\\glm-acp-agent.exe" })).toBe(true);
    expect(isGlm({ source: "registry", agentId: "devin" })).toBe(false);
    expect(isGlm({ source: "local", commandPath: "/opt/bin/wrapper" })).toBe(false);
    // A local source ignores a stale registry agent id.
    expect(
      isGlm({ source: "local", agentId: "glm-acp-agent", commandPath: "/opt/bin/agent" }),
    ).toBe(false);
    // Like the catalog, a registry row with a commandPath runs that local executable.
    expect(
      isGlm({ source: "registry", agentId: "", commandPath: "/opt/glm/bin/glm-acp-agent" }),
    ).toBe(true);
    expect(
      isGlm({
        source: "registry",
        agentId: "glm-acp-agent",
        commandPath: "/opt/other/bin/other-agent",
      }),
    ).toBe(false);
  });

  describe("GLM API key bridging", () => {
    it.effect("lets an instance ZAI_API_KEY override an inherited Z_AI_API_KEY", () =>
      Effect.gen(function* () {
        const { environment } = yield* resolve([literal("ZAI_API_KEY", "instance-alias.Secret1")]);
        expect(environment.Z_AI_API_KEY).toBe("instance-alias.Secret1");
      }),
    );

    it.effect("bridges the host ZAI_API_KEY when no Z_AI_API_KEY is set", () =>
      Effect.gen(function* () {
        const { Z_AI_API_KEY: _unset, ...hostAliasOnly } = host;
        expect((yield* resolve([], hostAliasOnly)).environment.Z_AI_API_KEY).toBe(
          "host-alias.Ambient02",
        );
        expect(
          (yield* resolve([], { ...hostAliasOnly, Z_AI_API_KEY: " " })).environment.Z_AI_API_KEY,
        ).toBe("host-alias.Ambient02");
        expect((yield* resolve([])).environment.Z_AI_API_KEY).toBe("host-key.Ambient0001");
      }),
    );

    it.effect("keeps an explicit instance Z_AI_API_KEY over both aliases", () =>
      Effect.gen(function* () {
        const { environment } = yield* resolve([
          literal("Z_AI_API_KEY", "instance-key.Secret0001"),
          literal("ZAI_API_KEY", "instance-alias.Secret1"),
        ]);
        expect(environment.Z_AI_API_KEY).toBe("instance-key.Secret0001");
      }),
    );

    it.effect("lets a blank instance Z_AI_API_KEY fall through to the alias", () =>
      Effect.gen(function* () {
        const withAlias = yield* resolve([
          literal("Z_AI_API_KEY", ""),
          literal("ZAI_API_KEY", "instance-alias.Secret1"),
        ]);
        expect(withAlias.environment.Z_AI_API_KEY).toBe("instance-alias.Secret1");
        // A blank instance key also hides the server's own, so the host alias bridges instead.
        const hostAlias = yield* resolve([literal("Z_AI_API_KEY", "  ")]);
        expect(hostAlias.environment.Z_AI_API_KEY).toBe("host-alias.Ambient02");
      }),
    );

    it.effect("never resurrects the host alias over an instance alias set to empty", () =>
      Effect.gen(function* () {
        const { Z_AI_API_KEY: _unset, ...hostAliasOnly } = host;
        const { environment, sensitiveValues } = yield* resolve(
          [literal("ZAI_API_KEY", "")],
          hostAliasOnly,
        );
        expect(environment.Z_AI_API_KEY).toBeUndefined();
        expect(environment.ZAI_API_KEY).toBe("");
        expect(sensitiveValues).toEqual([]);
      }),
    );

    it.effect("matches the key names without regard to case on Windows", () =>
      Effect.gen(function* () {
        const { environment, sensitiveValues } = yield* resolve(
          [literal("zai_api_key", "instance-alias.Secret1")],
          { Path: "C:\\Windows", Z_Ai_Api_Key: "host-key.Ambient0001" },
          glmSettings,
          "win32",
        );
        expect(environment.Z_AI_API_KEY).toBe("instance-alias.Secret1");
        expect(environment.Z_Ai_Api_Key).toBeUndefined();
        expect(environment.ZAI_API_KEY).toBe("instance-alias.Secret1");
        expect(sensitiveValues).toEqual(["instance-alias.Secret1"]);

        const inherited = yield* resolve(
          [],
          { Zai_Api_Key: "host-alias.Ambient02" },
          glmSettings,
          "win32",
        );
        expect(inherited.environment.Z_AI_API_KEY).toBe("host-alias.Ambient02");
        expect(inherited.sensitiveValues).toEqual(["host-alias.Ambient02"]);

        const legacy = yield* resolve(
          [legacyReference("z_ai_api_key")],
          { Z_Ai_Api_Key: "host-key.Ambient0001", zai_api_key: "host-alias.Ambient02" },
          glmSettings,
          "win32",
        );
        expect(Object.keys(legacy.environment)).toEqual([]);
      }),
    );

    it.effect("never falls back to an inherited key for a legacy secret reference", () =>
      Effect.gen(function* () {
        for (const instanceEnvironment of [
          [legacyReference("Z_AI_API_KEY")],
          [legacyReference("ZAI_API_KEY")],
          [literal("Z_AI_API_KEY", "instance-key.Secret0001"), legacyReference("ZAI_API_KEY")],
        ]) {
          const { environment } = yield* resolve(instanceEnvironment);
          expect(environment.Z_AI_API_KEY).toBeUndefined();
          expect(environment.ZAI_API_KEY).toBeUndefined();
          expect(environment.PATH).toBe("/usr/bin");
        }
      }),
    );

    it.effect("leaves the environment of other agents alone", () =>
      Effect.gen(function* () {
        const { environment } = yield* resolve(
          [literal("ZAI_API_KEY", "instance-alias.Secret1")],
          host,
          decodeSettings({ source: "registry", agentId: "devin" }),
        );
        expect(environment.Z_AI_API_KEY).toBe("host-key.Ambient0001");
        expect(environment.ZAI_API_KEY).toBe("instance-alias.Secret1");
      }),
    );
  });

  it.effect("collects sensitive instance values, plus both GLM keys for GLM", () =>
    Effect.gen(function* () {
      const instanceEnvironment = [
        literal("ZAI_API_KEY", "instance-alias.Secret1"),
        { name: "GLM_REGION", value: "intl", sensitive: false },
        legacyReference("OTHER_TOKEN"),
      ];
      expect(
        (yield* resolve(
          instanceEnvironment,
          host,
          decodeSettings({ source: "registry", agentId: "devin" }),
        )).sensitiveValues,
      ).toEqual(["instance-alias.Secret1"]);
      expect((yield* resolve(instanceEnvironment)).sensitiveValues).toEqual([
        "instance-alias.Secret1",
      ]);
      // Distinct canonical and alias secrets are both kept, the inherited one too.
      expect(
        (yield* resolve([
          literal("Z_AI_API_KEY", "instance-key.Secret0001"),
          literal("ZAI_API_KEY", "instance-alias.Secret1"),
        ])).sensitiveValues,
      ).toEqual(["instance-key.Secret0001", "instance-alias.Secret1"]);
      expect((yield* resolve([])).sensitiveValues).toEqual([
        "host-key.Ambient0001",
        "host-alias.Ambient02",
      ]);
    }),
  );
});
