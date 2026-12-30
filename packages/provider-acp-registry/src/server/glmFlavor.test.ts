import { type ProviderInstanceEnvironment, SecretProviderId } from "@hobotnica/contracts";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as EffectAcpErrors from "effect-acp/errors";

import { AcpRegistrySettings } from "../settings.ts";
import {
  acpErrorDataDetail,
  acpRegistryMaxConcurrentDelegatedSessions,
  classifyAcpProviderErrorText,
  glmUnfinishedStopMessage,
  glmUnsolicitedCancelFailure,
  isGenericAcpErrorMessage,
  isGlmAcpRegistrySettings,
  isGlmHttpMcpStartupError,
  resolveAcpRegistryProcessEnvironment,
  withEphemeralGlmSessionDirectory,
} from "./glmFlavor.ts";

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

  describe("provider error text", () => {
    it("reads the error text an ACP SDK puts in JSON-RPC data", () => {
      expect(acpErrorDataDetail({ details: "429 Rate limit reached for requests" })).toBe(
        "429 Rate limit reached for requests",
      );
      expect(acpErrorDataDetail({ message: "503 Service Unavailable" })).toBe(
        "503 Service Unavailable",
      );
      expect(acpErrorDataDetail("401 Unauthorized")).toBe("401 Unauthorized");
      expect(acpErrorDataDetail({ details: "  " })).toBeUndefined();
      expect(acpErrorDataDetail({ details: 42 })).toBeUndefined();
      expect(acpErrorDataDetail(undefined)).toBeUndefined();
    });

    it("keeps concurrency 429s retryable and only an exhausted quota window a usage limit", () => {
      expect(classifyAcpProviderErrorText("429 Rate limit reached for requests", true)).toEqual({
        class: "provider_error",
        code: "429",
        retryable: true,
      });
      expect(
        classifyAcpProviderErrorText(
          '{"error":{"code":"1302","message":"High concurrency"}}',
          true,
        ),
      ).toEqual({ class: "provider_error", code: "429", retryable: true });
      expect(
        classifyAcpProviderErrorText(
          '429 {"code":"1308","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-12-05 18:13:41"}',
          true,
        ),
      ).toEqual({
        class: "usage_limit",
        code: "1308",
        retryable: false,
        resetAt: "2026-12-05T18:13:41+08:00",
      });
      expect(
        classifyAcpProviderErrorText(
          "429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-05T18:13:41+08:00",
          true,
        ),
      ).toEqual({
        class: "usage_limit",
        code: "429",
        retryable: false,
        resetAt: "2026-12-05T18:13:41+08:00",
      });
      expect(classifyAcpProviderErrorText("Weekly limit exhausted", true)?.class).toBe(
        "usage_limit",
      );
    });

    it("classifies auth, context overflow and upstream transient failures for GLM", () => {
      expect(classifyAcpProviderErrorText("401 Invalid API key", true)).toEqual({
        class: "permission_error",
        code: "401",
        retryable: false,
      });
      expect(
        classifyAcpProviderErrorText(
          "No API key found. Set the Z_AI_API_KEY environment variable.",
          true,
        ),
      ).toEqual({ class: "permission_error", code: undefined, retryable: false });
      expect(classifyAcpProviderErrorText('400 {"code":"1261"} Context too large', true)).toEqual({
        class: "validation_error",
        code: "1261",
        retryable: false,
      });
      expect(classifyAcpProviderErrorText("503 Service Unavailable", true)).toEqual({
        class: "transport_error",
        code: "503",
        retryable: true,
      });
      expect(
        classifyAcpProviderErrorText(
          "ModelStreamIdleTimeoutError: No provider stream data for 300000ms",
          true,
        ),
      ).toEqual({ class: "transport_error", code: "stream_idle_timeout", retryable: true });
    });

    it("reads only a leading HTTP status for agents other than GLM", () => {
      expect(classifyAcpProviderErrorText("429 Too Many Requests", false)?.code).toBe("429");
      expect(classifyAcpProviderErrorText("Usage limit reached for 5 hour", false)).toBeUndefined();
      expect(classifyAcpProviderErrorText("Context too large", false)).toBeUndefined();
      expect(classifyAcpProviderErrorText("Rate limit exceeded for agent.", false)).toBeUndefined();
    });

    it("reads a reset time only when the text states its zone", () => {
      const resetAt = (text: string) =>
        classifyAcpProviderErrorText(`Usage limit reached. Resets at ${text}`, true)?.resetAt;
      expect(resetAt("2026-12-05 18:13:41")).toBeUndefined();
      expect(resetAt("2026-12-05T10:13:41Z")).toBe("2026-12-05T10:13:41Z");
      expect(resetAt("2026-12-05 18:13:41 UTC+8")).toBe("2026-12-05T18:13:41+08:00");
      expect(resetAt("2026-12-05 18:13 +0800")).toBe("2026-12-05T18:13+08:00");
      expect(resetAt("2026-12-05 18:13:41 GMT")).toBe("2026-12-05T18:13:41Z");
    });

    it("reads only a time the text calls a reset", () => {
      const classify = (text: string) => classifyAcpProviderErrorText(text, true)?.resetAt;
      expect(
        classify(
          "Observed at 2026-12-05T09:00:00Z: usage limit reached. Your limit will reset at 2026-12-05T10:13:41Z",
        ),
      ).toBe("2026-12-05T10:13:41Z");
      expect(classify("Usage limit reached at 2026-12-05T09:00:00Z")).toBeUndefined();
      expect(classify('{"code":"1308","resetAt":"2026-12-05T10:13:41+08:00"}')).toBe(
        "2026-12-05T10:13:41+08:00",
      );
    });

    it("rejects a reset zone that is not attached, not on the line, or out of range", () => {
      const resetAt = (text: string) =>
        classifyAcpProviderErrorText(`Usage limit reached. Resets at ${text}`, true)?.resetAt;
      // Z.AI's own name is not a Zulu suffix.
      expect(resetAt("2026-12-05 18:13:41 Z.AI support")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41Z.AI")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41\nZ.AI")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41\nUTC+8")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41 UTC+12345")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41 UTC+15")).toBeUndefined();
      expect(resetAt("2026-12-05 18:13:41 +08:60")).toBeUndefined();
      expect(resetAt("2026-02-31 18:13:41 UTC")).toBeUndefined();
      expect(resetAt("2028-02-29T18:13:41Z")).toBe("2028-02-29T18:13:41Z");
      expect(resetAt("2026-12-05 18:13:41 UTC+14")).toBe("2026-12-05T18:13:41+14:00");
    });

    it("reads a zoneless 5-hour reset as UTC+8 and stores it as UTC", () => {
      const recorded =
        "429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-07 03:01:03";
      const classified = classifyAcpProviderErrorText(recorded, true);
      expect(classified).toEqual({
        class: "usage_limit",
        code: "429",
        retryable: false,
        resetAt: "2026-12-07T03:01:03+08:00",
      });
      expect(
        makeProviderFailure({
          class: "usage_limit",
          message: recorded,
          retryable: false,
          resetAt: classified?.resetAt ?? null,
        }).resetAt,
      ).toBe("2026-12-06T19:01:03.000Z");
    });

    it("reads a zoneless 5-hour reset only at the end of its own segment", () => {
      const resetAt = (text: string, detail?: string) =>
        classifyAcpProviderErrorText(text, true, detail)?.resetAt;
      // A valid explicit zone keeps its own zone.
      expect(resetAt("Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41 UTC")).toBe(
        "2026-12-05T18:13:41Z",
      );
      expect(resetAt("Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41. Done")).toBe(
        "2026-12-05T18:13:41+08:00",
      );
      expect(resetAt("Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41.")).toBe(
        "2026-12-05T18:13:41+08:00",
      );
      expect(
        resetAt(
          '{"code":"1308","message":"Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41"}',
        ),
      ).toBe("2026-12-05T18:13:41+08:00");
      for (const suffix of [
        " Z.AI support",
        "Z.AI",
        "\nZ.AI",
        "\nUTC+8",
        " UTC+12345",
        " UTC+15",
        " +08:60",
        ".5",
        "\nPlease retry",
        " 2026-12-06",
      ]) {
        expect(
          resetAt(`Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41${suffix}`),
        ).toBeUndefined();
      }
      expect(
        resetAt("Usage limit reached for 5 hour. Resets at 2026-02-31 18:13:41"),
      ).toBeUndefined();
      // The weekly wording keeps the reset unknown.
      expect(resetAt("Weekly limit reached. Resets at 2026-12-12 18:13:41")).toBeUndefined();
      expect(
        resetAt(
          "429 Too Many Requests",
          "Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41",
        ),
      ).toBe("2026-12-05T18:13:41+08:00");
      // The wording and the time must share a segment.
      expect(
        resetAt("Usage limit reached for 5 hour", "Resets at 2026-12-05 18:13:41"),
      ).toBeUndefined();
      // A reset ending the text is read from the text alone while a detail is present.
      expect(
        resetAt("Usage limit reached for 5 hour. Resets at 2026-12-05 18:13:41", "code 1308"),
      ).toBe("2026-12-05T18:13:41+08:00");
    });

    it("puts Z.AI business codes before quota wording", () => {
      expect(classifyAcpProviderErrorText("429 Too Many Requests", true, "1308: Plan cap")).toEqual(
        {
          class: "usage_limit",
          code: "1308",
          retryable: false,
        },
      );
      expect(classifyAcpProviderErrorText("1302: Busy", true, "1308: Plan cap")?.code).toBe("429");
      expect(
        classifyAcpProviderErrorText(
          '429 {"code":"1302","message":"High concurrency, retry within 5 hours usage limit"}',
          true,
        ),
      ).toEqual({ class: "provider_error", code: "429", retryable: true });
      expect(classifyAcpProviderErrorText("1308: Usage limit reached", true)).toEqual({
        class: "usage_limit",
        code: "1308",
        retryable: false,
      });
      expect(classifyAcpProviderErrorText("code: 1310 weekly cap", true)?.code).toBe("1310");
      expect(classifyAcpProviderErrorText('{"code":1261}', true)).toEqual({
        class: "validation_error",
        code: "1261",
        retryable: false,
      });
    });

    it("needs a delimited business code and a delimited HTTP status", () => {
      expect(
        classifyAcpProviderErrorText("tool failed at /build/code1308/output", true),
      ).toBeUndefined();
      expect(classifyAcpProviderErrorText("error_code=1308 in log", true)).toBeUndefined();
      expect(classifyAcpProviderErrorText("503:17 syntax error", true)).toBeUndefined();
      expect(classifyAcpProviderErrorText("503:17 syntax error", false)).toBeUndefined();
      expect(classifyAcpProviderErrorText("HTTP 503", false)?.code).toBe("503");
    });

    it("needs quota context for a time window and keeps a status other than 429", () => {
      expect(classifyAcpProviderErrorText("the build ran for 5 hours", true)).toBeUndefined();
      expect(classifyAcpProviderErrorText("5 hours usage limit", true)?.class).toBe("usage_limit");
      expect(classifyAcpProviderErrorText("five-hour quota", true)?.class).toBe("usage_limit");
      expect(classifyAcpProviderErrorText("Monthly usage limit hit", true)?.class).toBe(
        "usage_limit",
      );
      expect(classifyAcpProviderErrorText("Quota exhausted for today", true)?.class).toBe(
        "usage_limit",
      );
      expect(classifyAcpProviderErrorText("503 backend down: 5 hours quota", true)).toEqual({
        class: "transport_error",
        code: "503",
        retryable: true,
      });
      expect(classifyAcpProviderErrorText("400 tool ran for 5 hours", true)).toBeUndefined();
    });

    it("classifies whitespace floods and reads only the start of oversized errors", () => {
      const flood = " ".repeat(60_000);
      expect(
        classifyAcpProviderErrorText(`429 usage limit reached, resets at${flood}x`, true),
      ).toEqual({ class: "usage_limit", code: "429", retryable: false });
      expect(classifyAcpProviderErrorText(`API Error${flood}x`, true)).toBeUndefined();
      expect(isGenericAcpErrorMessage(`${flood}x`)).toBe(false);
      expect(isGenericAcpErrorMessage(" Internal error. ")).toBe(true);
      expect(
        classifyAcpProviderErrorText(`failed${flood}rate limit reached`, true),
      ).toBeUndefined();
      for (const separator of [" at ", " at: ", "  = ", " time:", " "]) {
        expect(
          classifyAcpProviderErrorText(`1308: resets${separator}2026-12-05T10:13:41Z`, true)
            ?.resetAt,
        ).toBe("2026-12-05T10:13:41Z");
      }
    });

    it("never treats an unpaid or expired plan as a transient 429", () => {
      for (const text of [
        "429 Insufficient balance or no resource package. Please recharge.",
        "Your plan has expired",
        '{"code":"1113","message":"Insufficient account balance"}',
      ]) {
        const classified = classifyAcpProviderErrorText(text, true);
        expect(classified?.class).toBe("usage_limit");
        expect(classified?.retryable).toBe(false);
      }
      expect(classifyAcpProviderErrorText('{"code":"1113"}', true)?.code).toBe("1113");
    });

    it("reads GLM codes from the error data when the message names only a status", () => {
      expect(
        classifyAcpProviderErrorText(
          "429 Too Many Requests",
          true,
          '{"code":"1308","message":"Usage limit reached. Resets at 2026-12-05T10:13:41Z"}',
        ),
      ).toEqual({
        class: "usage_limit",
        code: "1308",
        retryable: false,
        resetAt: "2026-12-05T10:13:41Z",
      });
      // The data never supplies an HTTP status.
      expect(classifyAcpProviderErrorText("Request failed", true, "503 upstream")).toBeUndefined();
    });

    it("redacts literal secrets before cutting oversized error data", () => {
      const secret = "zai-key.0123456789abcdefTAIL";
      const redact = (text: string) => text.split(secret).join("[redacted]");
      // The secret straddles the 64 KiB cut.
      const detail = `${"x".repeat(65_536 - 12)}${secret} more`;
      const cut = acpErrorDataDetail({ details: detail }, redact);
      expect(cut).toBeDefined();
      expect(cut).not.toContain("zai-key");
      expect(cut).not.toContain("0123456789ab");
      expect(cut).not.toContain("TAIL");
      expect(cut?.length).toBe(65_536);
      expect(acpErrorDataDetail({ details: "y".repeat(524_289) }, redact)).toBeUndefined();
    });
  });

  it("names the GLM settings that raise the output token limit", () => {
    const message = glmUnfinishedStopMessage("max_tokens");
    expect(message).toContain("ACP_GLM_MAX_TOKENS");
    expect(message).toContain("thought_level");
    expect(glmUnfinishedStopMessage("refusal")).toBeUndefined();
  });

  it("fails a cancelled stop only after a GLM connection-lost notice ends the reply", () => {
    for (const notice of [
      "Connection lost. Send a message to continue.",
      "Connection lost before a reply was saved. Your message is still in the session. Send another message to continue.",
    ]) {
      expect(glmUnsolicitedCancelFailure(`Partial work\n\n${notice}\n`)).toEqual({
        class: "transport_error",
        code: "connection_lost",
        retryable: true,
        message: notice,
      });
    }
    expect(glmUnsolicitedCancelFailure("")).toBeUndefined();
    expect(
      glmUnsolicitedCancelFailure("Connection lost. Send a message to continue. Then I resumed."),
    ).toBeUndefined();
  });
  describe("maxConcurrentDelegatedSessions", () => {
    const decode = Schema.decodeUnknownExit(AcpRegistrySettings);

    it("decodes settings saved before the field existed without adding it", () => {
      const settings = decodeSettings({ source: "local", commandPath: "/opt/glm/bin/glm" });
      expect(Object.hasOwn(settings, "maxConcurrentDelegatedSessions")).toBe(false);
    });

    it.each([0, 65, 1.5, "3"])("rejects %j", (value) => {
      expect(Exit.isFailure(decode({ maxConcurrentDelegatedSessions: value }))).toBe(true);
    });

    it.each([1, 20, 64])("accepts %j", (value) => {
      expect(decodeSettings({ maxConcurrentDelegatedSessions: value })).toMatchObject({
        maxConcurrentDelegatedSessions: value,
      });
    });

    it("defaults GLM to 3 and honors an explicit cap", () => {
      expect(acpRegistryMaxConcurrentDelegatedSessions(glmSettings)).toBe(3);
      expect(
        acpRegistryMaxConcurrentDelegatedSessions(
          decodeSettings({
            source: "local",
            commandPath: "/opt/glm/bin/glm-acp-agent",
            maxConcurrentDelegatedSessions: 20,
          }),
        ),
      ).toBe(20);
    });

    it("leaves other agents on the server default unless set", () => {
      const devin = decodeSettings({ source: "registry", agentId: "devin" });
      expect(acpRegistryMaxConcurrentDelegatedSessions(devin)).toBeUndefined();
      expect(
        acpRegistryMaxConcurrentDelegatedSessions({ ...devin, maxConcurrentDelegatedSessions: 7 }),
      ).toBe(7);
    });
  });

  describe("HTTP MCP startup failures", () => {
    const setupError = (method: string | undefined, details: string, code = -32603) =>
      new EffectAcpErrors.AcpRequestError({
        code,
        errorMessage: "Internal error",
        data: { details },
        ...(method === undefined ? {} : { method }),
      });

    it.each(["session/new", "session/load", "session/resume", "session/fork"])(
      "retries %s without HTTP MCP when the MCP connection failed",
      (method) => {
        expect(
          isGlmHttpMcpStartupError(
            setupError(method, "MCP hobotnica initialize failed: HTTP 401: unauthorized"),
          ),
        ).toBe(true);
        expect(isGlmHttpMcpStartupError(setupError(method, "fetch failed"))).toBe(true);
      },
    );

    it("keeps other setup failures and prompt failures as they are", () => {
      expect(isGlmHttpMcpStartupError(setupError("session/new", "Agent is shutting down"))).toBe(
        false,
      );
      expect(
        isGlmHttpMcpStartupError(setupError("session/prompt", "MCP hobotnica tools/call failed")),
      ).toBe(false);
      expect(
        isGlmHttpMcpStartupError(setupError("session/new", "MCP hobotnica failed", -32602)),
      ).toBe(false);
      expect(isGlmHttpMcpStartupError(setupError(undefined, "MCP hobotnica failed"))).toBe(false);
    });
  });

  describe("ephemeral session directory", () => {
    const withDirectory = (
      settings: typeof glmSettings,
      environment: NodeJS.ProcessEnv,
      platform: NodeJS.Platform = "linux",
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const scope = yield* Scope.make();
        const resolved = yield* withEphemeralGlmSessionDirectory(
          settings,
          environment,
          "hobotnica-glm-probe-",
        ).pipe(Scope.provide(scope));
        const directory = resolved.ACP_GLM_SESSION_DIR;
        const existed = directory === undefined ? false : yield* fs.exists(directory);
        yield* Scope.close(scope, Exit.void);
        const remains = directory === undefined ? false : yield* fs.exists(directory);
        return { resolved, existed, remains };
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(HostProcess.Platform, platform),
      );

    it.effect("replaces the user's GLM session directory for the scope's lifetime", () =>
      Effect.gen(function* () {
        const { resolved, existed, remains } = yield* withDirectory(glmSettings, {
          PATH: "/usr/bin",
          ACP_GLM_SESSION_DIR: "/home/test/.local/state/glm-acp-agent/sessions",
        });
        expect(resolved.PATH).toBe("/usr/bin");
        expect(resolved.ACP_GLM_SESSION_DIR).not.toBe(
          "/home/test/.local/state/glm-acp-agent/sessions",
        );
        expect(resolved.ACP_GLM_SESSION_DIR).toContain("hobotnica-glm-probe-");
        expect(existed).toBe(true);
        expect(remains).toBe(false);
      }),
    );

    it.effect("drops a differently cased inherited name on Windows", () =>
      Effect.gen(function* () {
        const { resolved } = yield* withDirectory(
          glmSettings,
          { acp_glm_session_dir: "C:\\Users\\test\\sessions" },
          "win32",
        );
        expect(Object.keys(resolved)).toEqual(["ACP_GLM_SESSION_DIR"]);
      }),
    );

    it.effect("leaves other agents' environment untouched", () =>
      Effect.gen(function* () {
        const environment = { PATH: "/usr/bin" };
        const { resolved } = yield* withDirectory(
          decodeSettings({ source: "registry", agentId: "devin" }),
          environment,
        );
        expect(resolved).toBe(environment);
      }),
    );
  });
});
