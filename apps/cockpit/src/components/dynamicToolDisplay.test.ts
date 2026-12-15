import type { WireOrchestrationV2DynamicToolTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import { resolveHobotnicaMcpToolLabel } from "@hobotnica/shared/hobotnicaMcpToolPresentation";
import { HISTORICAL_MCP_TOOL_NAMES, KNOWN_HOBOTNICA_TOOLS } from "@hobotnica/shared/mcpIdentity";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { setLanguage } from "../i18n/index.ts";
import timelineSr from "../i18n/sr/timeline.ts";
import { T0 } from "../testUtils/cockpitDataFixtures.ts";
import { resolveDynamicToolDisplayLabel } from "./dynamicToolDisplay.ts";

function makeDynamicToolItem(
  overrides: Partial<WireOrchestrationV2DynamicToolTurnItem> & {
    readonly toolName: string;
  },
): WireOrchestrationV2DynamicToolTurnItem {
  return {
    id: "dyn-1",
    type: "dynamic_tool",
    threadId: "thread-dynamic-display",
    runId: "run-1",
    nodeId: "node-1",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    input: undefined,
    startedAt: T0,
    completedAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

describe("resolveDynamicToolDisplayLabel", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("localizes generated Hobotnica MCP labels in Serbian across statuses while keeping English and raw mode intact", async () => {
    const capabilitiesItem = makeDynamicToolItem({
      toolName: "hobotnica.orchestrator_capabilities",
      title: "hobotnica.orchestrator_capabilities",
      status: "completed",
    });
    const waitedItem = makeDynamicToolItem({
      toolName: "hobotnica-direct.hobotnica_thread_wait",
      title: "hobotnica-direct.hobotnica_thread_wait",
      status: "completed",
    });
    const waitingItem = makeDynamicToolItem({
      toolName: "hobotnica-direct.hobotnica_thread_wait",
      title: "hobotnica-direct.hobotnica_thread_wait",
      status: "running",
      completedAt: null,
    });
    const queueListItem = makeDynamicToolItem({
      toolName: "hobotnica.hobotnica_queue",
      title: "hobotnica.hobotnica_queue",
      status: "completed",
      input: { action: "list" },
    });

    expect(resolveDynamicToolDisplayLabel(capabilitiesItem)).toBe("Checked model capabilities");
    expect(resolveDynamicToolDisplayLabel(waitedItem)).toBe("Waited for thread");
    expect(resolveDynamicToolDisplayLabel(waitingItem)).toBe("Waiting for thread");
    expect(resolveDynamicToolDisplayLabel(queueListItem)).toBe("Listed queued messages");

    await setLanguage("sr-Cyrl");

    expect(resolveDynamicToolDisplayLabel(capabilitiesItem)).toBe("Проверене могућности модела");
    expect(resolveDynamicToolDisplayLabel(waitedItem)).toBe("Сачекана нит");
    expect(resolveDynamicToolDisplayLabel(waitingItem)).toBe("Чекање на нит");
    expect(resolveDynamicToolDisplayLabel(queueListItem)).toBe("Приказане поруке у реду");

    // Raw mode stays verbatim in Serbian.
    expect(resolveDynamicToolDisplayLabel(capabilitiesItem, { showRawToolName: true })).toBe(
      "hobotnica.orchestrator_capabilities",
    );
    expect(resolveDynamicToolDisplayLabel(waitedItem, { showRawToolName: true })).toBe(
      "hobotnica-direct.hobotnica_thread_wait",
    );

    await setLanguage("en");
    expect(resolveDynamicToolDisplayLabel(capabilitiesItem)).toBe("Checked model capabilities");
    expect(resolveDynamicToolDisplayLabel(waitedItem)).toBe("Waited for thread");
  });

  it("translates native tool metadata only, leaving explicit titles, arguments and raw tools intact", async () => {
    await setLanguage("sr-Cyrl");
    const read = makeDynamicToolItem({
      toolName: "Read",
      title: "Read /repo/Read {count}.ts",
      input: { path: "/repo/Read {count}.ts" },
    });
    expect(resolveDynamicToolDisplayLabel(read)).toBe("Прочитана датотека /repo/Read {count}.ts");
    expect(resolveDynamicToolDisplayLabel({ ...read, status: "running" })).toBe(
      "Читање датотеке /repo/Read {count}.ts",
    );
    expect(resolveDynamicToolDisplayLabel(read, { showRawToolName: true })).toBe(read.title);
    expect(resolveDynamicToolDisplayLabel({ ...read, toolName: "custom_probe" })).toBe(read.title);
    expect(
      resolveDynamicToolDisplayLabel({
        ...read,
        title: "Read settings",
        input: { file_path: "/repo/user.ts" },
      }),
    ).toBe("Read settings · /repo/user.ts");
    expect(resolveDynamicToolDisplayLabel({ ...read, title: "Read file", input: {} })).toBe(
      "Прочитана датотека",
    );
    expect(
      resolveDynamicToolDisplayLabel({
        ...read,
        toolName: "Grep",
        title: "Searched x in y in web",
        input: { pattern: "x in y", path: "/repo/web" },
      }),
    ).toBe("Претрага за „x in y“ у web");
    expect(
      resolveDynamicToolDisplayLabel({
        ...read,
        toolName: "js",
        title: "Run JavaScript",
        input: { code: "1+1" },
      }),
    ).toBe("Извршавање JavaScript кода");
    expect(
      resolveDynamicToolDisplayLabel({
        ...read,
        toolName: "js",
        title: "Run JavaScript",
        input: { title: "Run JavaScript" },
      }),
    ).toBe("Run JavaScript");
  });

  it("preserves explicit provider titles, non-MCP tool names, paths, and roles verbatim even when colliding with translated strings", async () => {
    await setLanguage("sr-Cyrl");

    const explicitCollidingGenerated = makeDynamicToolItem({
      toolName: "custom_probe",
      title: "Checked model capabilities",
      status: "completed",
    });
    const explicitCollidingStatus = makeDynamicToolItem({
      toolName: "custom_status_tool",
      title: "completed",
      input: { path: "/repo/failed/running.ts" },
      status: "completed",
    });
    const nonMcpCollidingToolName = makeDynamicToolItem({
      toolName: "Completed",
      title: null,
      status: "completed",
    });
    const unknownPrefixedColliding = makeDynamicToolItem({
      toolName: "@hobotnica/completed",
      title: null,
      status: "completed",
    });
    const mcpWithCollidingPath = makeDynamicToolItem({
      toolName: "hobotnica_thread_read",
      title: "hobotnica_thread_read",
      input: { path: "/repo/completed" },
      status: "completed",
    });
    const mcpWithCollidingRole = makeDynamicToolItem({
      toolName: "delegate_task",
      title: "delegate_task",
      input: { role: "running" },
      status: "completed",
    });
    const emptyFallback = makeDynamicToolItem({
      toolName: "",
      title: null,
      status: "completed",
    });

    expect(resolveDynamicToolDisplayLabel(explicitCollidingGenerated)).toBe(
      "Checked model capabilities",
    );
    expect(resolveDynamicToolDisplayLabel(explicitCollidingStatus, { projectRoot: "/repo" })).toBe(
      "completed · failed/running.ts",
    );
    expect(resolveDynamicToolDisplayLabel(nonMcpCollidingToolName)).toBe("Completed");
    expect(resolveDynamicToolDisplayLabel(unknownPrefixedColliding)).toBe("Completed");
    expect(resolveDynamicToolDisplayLabel(mcpWithCollidingPath, { projectRoot: "/repo" })).toBe(
      "Прочитана нит · completed",
    );
    expect(resolveDynamicToolDisplayLabel(mcpWithCollidingRole, { includeInputDetail: true })).toBe(
      "Делегиран подређени задатак · running",
    );
    expect(resolveDynamicToolDisplayLabel(emptyFallback)).toBe("Алат");
    expect(resolveDynamicToolDisplayLabel(emptyFallback, { showRawToolName: true })).toBe("Tool");
  });

  it("translates every known and historical Hobotnica MCP tool label across all status tenses in Serbian", async () => {
    await setLanguage("sr-Cyrl");
    const allTools = new Set([...KNOWN_HOBOTNICA_TOOLS, ...HISTORICAL_MCP_TOOL_NAMES]);
    const statuses: ReadonlyArray<WireOrchestrationV2DynamicToolTurnItem["status"]> = [
      "failed",
      "running",
      "completed",
    ];
    const missing: string[] = [];

    for (const toolName of allTools) {
      for (const status of statuses) {
        const english = resolveHobotnicaMcpToolLabel(toolName, undefined, status);
        if (english === null) continue;
        if (!Object.hasOwn(timelineSr, english)) {
          missing.push(`${toolName} (${status}): ${english}`);
          continue;
        }
        const localized = resolveDynamicToolDisplayLabel(
          makeDynamicToolItem({ toolName, title: toolName, status }),
        );
        if (localized === english) {
          missing.push(`${toolName} (${status}) stayed English: ${english}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });
});
