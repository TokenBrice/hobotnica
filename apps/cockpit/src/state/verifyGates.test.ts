import type { WireServerSettings } from "@hobotnica/contracts/cockpitWireTypes";
import { describe, expect, it } from "vite-plus/test";

import {
  buildVerifyGatesPatch,
  computeVerifyGateHash,
  diffVerifyGateDefinitions,
  upsertApprovedGate,
} from "./verifyGates.ts";

describe("verify gate helpers", () => {
  it("hashes definitions with the server's canonical defaults and key order", async () => {
    await expect(
      computeVerifyGateHash({ name: "check", command: "vp run check:changed" }),
    ).resolves.toBe("9a0d90d8f0b15db6f8125a8cda5186155ce9eb62ec26a96ecb96cf4524cc340e");
    await expect(
      computeVerifyGateHash({
        name: "check",
        command: "vp run check:changed",
        cwd: ".",
        timeoutMs: 60_000,
        isolatedCheckout: false,
        maxConsecutiveFailures: 3,
      }),
    ).resolves.toBe("9a0d90d8f0b15db6f8125a8cda5186155ce9eb62ec26a96ecb96cf4524cc340e");
    await expect(
      computeVerifyGateHash({
        name: "check",
        command: "vp run check:changed",
        cwd: "apps/cockpit",
        timeoutMs: 120_000,
        isolatedCheckout: true,
        maxConsecutiveFailures: 5,
      }),
    ).resolves.toBe("77426e57389b914f12d0c5fddc6e1e1fe383ef96a481819d99758895ee91ffe1");
  });

  it("resends the whole project entry but leaves provider instances to the server", () => {
    const settings = {
      projectSettingsOverrides: {
        "proj-1": {
          defaultRuntimeMode: "approval-required",
          sourceControlWritingStyle: "legacy",
          providerInstances: { secret: {} },
        },
      },
    } as unknown as WireServerSettings;
    const gate = {
      name: "check",
      command: "true",
      definitionHash: "f".repeat(64),
      approvedAt: "2026-11-29T10:00:00.000Z",
    };
    expect(buildVerifyGatesPatch(settings, "proj-1", [gate])).toEqual({
      projectSettingsOverrides: {
        "proj-1": { defaultRuntimeMode: "approval-required", verifyGates: [gate] },
      },
    });
  });

  it("replaces a same-name approval in place and reports changed fields", () => {
    const a = { name: "a", command: "x", definitionHash: "1", approvedAt: "t" };
    const b = { name: "b", command: "y", definitionHash: "2", approvedAt: "t" };
    const next = { ...a, command: "z", definitionHash: "3" };
    expect(upsertApprovedGate([a, b], next)).toEqual([next, b]);
    expect(upsertApprovedGate([a, b], { ...next, name: "b" }, "a")).toEqual([
      { ...next, name: "b" },
    ]);
    expect(diffVerifyGateDefinitions(a, { name: "a", command: "z", cwd: "pkg" })).toEqual([
      { field: "command", approved: "x", proposed: "z" },
      { field: "cwd", approved: ".", proposed: "pkg" },
    ]);
  });
});
