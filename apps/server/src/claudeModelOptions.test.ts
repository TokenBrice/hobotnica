import { describe, expect, it } from "@effect/vitest";

import { ProviderInstanceId, type ModelSelection } from "@hobotnica/contracts";

import { compileClaudeModelSelection } from "./claudeModelOptions.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  scopeClaudeModelCatalog,
} from "./provider/ClaudeModelCatalog.ts";

const selection = (
  model: string,
  options: NonNullable<ModelSelection["options"]>,
): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claude_test"),
  model,
  options,
});

describe("compileClaudeModelSelection", () => {
  it("compiles context, effort, and settings together", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-4-6", [
          { id: "contextWindow", value: "1m" },
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ]),
      ),
    ).toMatchObject({
      apiModelId: "claude-opus-4-6[1m]",
      effort: "max",
      settings: { fastMode: true },
    });
  });

  it("runs Ultracode at the chosen effort and reads the old Ultracode effort as xhigh", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ]),
      ),
    ).toMatchObject({ effort: "high", settings: { ultracode: true } });
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-5", [{ id: "effort", value: "ultracode" }]),
      ),
    ).toMatchObject({ effort: "xhigh", settings: { ultracode: true } });
    const legacyTurnedOff = compileClaudeModelSelection(
      selection("claude-opus-5-5", [
        { id: "effort", value: "ultracode" },
        { id: "ultracode", value: false },
      ]),
    );
    expect(legacyTurnedOff.effort).toBe("xhigh");
    expect(legacyTurnedOff.settings.ultracode).toBe(false);
    expect(
      compileClaudeModelSelection(selection("claude-opus-5-5", [{ id: "effort", value: "high" }]))
        .settings,
    ).not.toHaveProperty("ultracode");
  });

  it("keeps old Ultracode defaults and selections at Extra High on custom models", () => {
    const customModel = (slug: string, choices: ReadonlyArray<string>) => ({
      slug,
      name: slug,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select" as const,
            currentValue: "ultracode",
            options: choices.map((id) => ({ id, label: id, isDefault: id === "ultracode" })),
          },
        ],
      },
    });
    const catalog = scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, [
      customModel("claude-custom-tuned", ["high", "xhigh", "ultracode"]),
      customModel("claude-custom-no-xhigh", ["high", "ultracode"]),
    ]);

    for (const model of ["claude-custom-tuned", "claude-custom-no-xhigh"]) {
      expect(compileClaudeModelSelection(selection(model, []), catalog)).toMatchObject({
        effort: "xhigh",
        settings: { ultracode: true },
      });
      expect(
        compileClaudeModelSelection(
          selection(model, [{ id: "effort", value: "ultracode" }]),
          catalog,
        ),
      ).toMatchObject({ effort: "xhigh", settings: { ultracode: true } });
    }
  });

  it("uses the model default SDK effort alongside prompt-injected effort", () => {
    expect(
      compileClaudeModelSelection(
        selection("claude-sonnet-4-6", [{ id: "effort", value: "ultrathink" }]),
      ),
    ).toMatchObject({ effort: "high", promptEffort: "ultrathink" });
  });

  it("ignores thinking for catalog models without a thinking option", () => {
    expect(
      compileClaudeModelSelection(selection("claude-opus-5-5", [{ id: "thinking", value: false }]))
        .settings,
    ).not.toHaveProperty("alwaysThinkingEnabled");
  });

  it("ignores fastMode for catalog models without a fastMode option", () => {
    expect(
      compileClaudeModelSelection(selection("claude-sonnet-5-5", [{ id: "fastMode", value: true }]))
        .settings,
    ).not.toHaveProperty("fastMode");
  });

  it("compiles Claude Opus 5.6 and Sonnet 5.6 with medium default effort and model-specific flags", () => {
    expect(compileClaudeModelSelection(selection("opus", []))).toMatchObject({
      apiModelId: "claude-opus-5-6",
      effort: "medium",
      settings: { fastMode: false },
    });
    expect(
      compileClaudeModelSelection(
        selection("claude-opus-5-6", [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
          { id: "fastMode", value: true },
          { id: "thinking", value: false },
        ]),
      ),
    ).toMatchObject({
      apiModelId: "claude-opus-5-6",
      effort: "xhigh",
      settings: { fastMode: true, ultracode: true },
    });
    expect(
      compileClaudeModelSelection(selection("claude-opus-5-6", [{ id: "thinking", value: false }]))
        .settings,
    ).not.toHaveProperty("alwaysThinkingEnabled");

    expect(compileClaudeModelSelection(selection("sonnet", []))).toMatchObject({
      apiModelId: "claude-sonnet-5-6",
      effort: "medium",
      settings: {},
    });
    const sonnetCompiled = compileClaudeModelSelection(
      selection("claude-sonnet-5-6", [
        { id: "effort", value: "ultrathink" },
        { id: "ultracode", value: true },
        { id: "fastMode", value: true },
        { id: "thinking", value: false },
      ]),
    );
    expect(sonnetCompiled).toMatchObject({
      apiModelId: "claude-sonnet-5-6",
      effort: "medium",
      promptEffort: "ultrathink",
      settings: { ultracode: true },
    });
    expect(sonnetCompiled.settings).not.toHaveProperty("fastMode");
    expect(sonnetCompiled.settings).not.toHaveProperty("alwaysThinkingEnabled");
  });

  it.each(["gateway-route", "gateway-route[1m]"])(
    "keeps explicit effort, fastMode, and thinking for %s outside the local catalog",
    (model) => {
      for (const flag of [true, false]) {
        expect(
          compileClaudeModelSelection(
            selection(model, [
              { id: "effort", value: "max" },
              { id: "fastMode", value: flag },
              { id: "thinking", value: flag },
            ]),
          ),
        ).toMatchObject({
          apiModelId: model,
          effort: "max",
          settings: { fastMode: flag, alwaysThinkingEnabled: flag },
        });
      }
      const unconfigured = compileClaudeModelSelection(selection(model, []));
      expect(unconfigured.effort).toBeUndefined();
      expect(unconfigured.settings).toEqual({});
    },
  );
});
