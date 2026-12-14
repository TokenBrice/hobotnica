import { parsePatch } from "diff";
import { ProviderInstanceId } from "@hobotnica/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nativeSubagentModelSelection } from "./acpAdapterHelpers.ts";
import { acpToolCallDiffPatch } from "./acpToolProjection.ts";

describe("acpToolCallDiffPatch", () => {
  it("round-trips Unicode filenames in generated create and edit patches", () => {
    const cyrillic = "src/модуль/привет.ts";
    const cjk = "src/日本語/テスト.ts";
    const patch = acpToolCallDiffPatch([
      { type: "diff", path: cyrillic, newText: "created\n" },
      { type: "diff", path: cjk, oldText: "before\n", newText: "after\n" },
    ]);

    expect(patch).toBe(
      `--- /dev/null\n+++ ${cyrillic}\n@@ -0,0 +1,1 @@\n+created\n\n--- ${cjk}\n+++ ${cjk}\n@@ -1,1 +1,1 @@\n-before\n+after\n`,
    );
    if (patch === undefined) throw new Error("Expected a two-file patch");
    expect(parsePatch(patch)).toMatchObject([
      { oldFileName: "/dev/null", newFileName: cyrillic },
      { oldFileName: cjk, newFileName: cjk },
    ]);
  });

  it("keeps control characters out of generated file headers", () => {
    const path = "src/one\r\n+++ two\t.ts";
    const patch = acpToolCallDiffPatch([{ type: "diff", path, newText: "created\n" }]);
    expect(patch).toBe(
      '--- /dev/null\n+++ "src/one\\r\\n+++ two\\t.ts"\n@@ -0,0 +1,1 @@\n+created\n',
    );
    if (patch === undefined) throw new Error("Expected a create patch");
    expect(parsePatch(patch)).toMatchObject([{ oldFileName: "/dev/null", newFileName: path }]);
  });

  it("round-trips special filenames in a mixed Git and generated patch", () => {
    const oldPath = 'src/"notes".ts';
    const path = "src/日本語/a\\\\b\t\u0085\u2028\u2029.ts";
    const text = "@@ -1 +1 @@\n-before\n+after\n";
    const patch = acpToolCallDiffPatch([
      {
        type: "diff",
        changes: [{ operation: "modify", oldPath, path }],
        patch: { format: "git_patch", text },
      },
      { type: "diff", path: oldPath, oldText: "before\n", newText: "after\n" },
    ]);
    if (patch === undefined) throw new Error("Expected a mixed patch");
    expect(patch.split("\n").filter((line) => line.startsWith("diff --git "))).toHaveLength(2);
    expect(patch).not.toMatch(/[\u0085\u2028\u2029]/u);
    expect(parsePatch(patch)).toMatchObject([
      { oldFileName: "a/" + oldPath, newFileName: "b/" + path },
      { oldFileName: oldPath, newFileName: oldPath },
    ]);
  });
});

describe("nativeSubagentModelSelection", () => {
  const parent = {
    instanceId: ProviderInstanceId.make("agent"),
    model: "parent-model",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "mode", value: "plan" },
    ],
  };

  it("keeps the parent's options for agents that never report what a child ran on", () => {
    expect(
      nativeSubagentModelSelection({ parent, requestedModel: null, reportsExecutedModel: false }),
    ).toEqual(parent);
    expect(
      nativeSubagentModelSelection({
        parent,
        requestedModel: "child-model",
        reportsExecutedModel: false,
      }),
    ).toEqual({ ...parent, model: "child-model" });
  });

  it("claims no parent effort for agents that report it later", () => {
    expect(
      nativeSubagentModelSelection({ parent, requestedModel: null, reportsExecutedModel: true }),
    ).toEqual({ instanceId: parent.instanceId, model: "parent-model" });
    expect(
      nativeSubagentModelSelection({
        parent,
        requestedModel: "flash",
        reportsExecutedModel: true,
      }),
    ).toEqual({ instanceId: parent.instanceId, model: "flash" });
  });
});
