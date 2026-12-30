import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@hobotnica/contracts";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
} from "@hobotnica/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  HEAD_TRUNCATION_MARKER,
  STORAGE_CAP_COMMAND_INPUT_BYTES,
  STORAGE_CAP_COMMAND_OUTPUT_BYTES,
  STORAGE_CAP_DYNAMIC_TOOL_INPUT_BYTES,
  STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
  STORAGE_CAP_SUBAGENT_PROGRESS_BYTES,
  STORAGE_CAP_SUBAGENT_PROMPT_BYTES,
  STORAGE_CAP_SUBAGENT_RESULT_BYTES,
  TAIL_TRUNCATION_MARKER,
  capDynamicToolOutput,
  capSubagentForStorage,
  capTurnItemForStorage,
  normalizeTurnItemJson,
  toJsonValue,
  truncateUtf8Head,
  truncateUtf8Tail,
  utf8ByteLength,
} from "./storageCaps.ts";
import { subagentFixture } from "./testkit/OrchestrationBuilders.ts";

const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
const threadId = ThreadId.make("thread:caps");
const driver = ProviderDriverKind.make("claudeAgent");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const itemBase = {
  id: TurnItemId.make("turn-item:caps"),
  threadId,
  runId: null,
  nodeId: NodeId.make("node:caps"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "Caps test",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("UTF-8 truncation helpers", () => {
  it("never splits multi-byte characters or surrogate pairs on head or tail cuts", () => {
    const emoji = "🚀"; // 4 UTF-8 bytes, 2 UTF-16 code units
    const cjk = "漢"; // 3 UTF-8 bytes, 1 UTF-16 code unit
    const mixed = `${emoji}${cjk}a`.repeat(500);

    for (const budget of [60, 61, 62, 63, 64, 65, 66, 67, 128, 129, 130, 131]) {
      const head = truncateUtf8Head(mixed, budget);
      expect(utf8ByteLength(head)).toBeLessThanOrEqual(budget);
      expect(hasLoneSurrogate(head)).toBe(false);
      expect(head.includes("\uFFFD")).toBe(false);
      expect(head.endsWith(HEAD_TRUNCATION_MARKER)).toBe(true);
      expect(truncateUtf8Head(head, budget)).toBe(head);

      const tail = truncateUtf8Tail(mixed, budget);
      expect(utf8ByteLength(tail)).toBeLessThanOrEqual(budget);
      expect(hasLoneSurrogate(tail)).toBe(false);
      expect(tail.includes("\uFFFD")).toBe(false);
      expect(tail.startsWith(TAIL_TRUNCATION_MARKER)).toBe(true);
      expect(truncateUtf8Tail(tail, budget)).toBe(tail);
    }
  });

  it("returns original string reference when already within budget", () => {
    const short = "🚀 hello 漢字";
    expect(truncateUtf8Head(short, 64)).toBe(short);
    expect(truncateUtf8Tail(short, 64)).toBe(short);
  });
});

describe("capTurnItemForStorage", () => {
  it("caps command_execution input (16 KiB head) and output (64 KiB tail-preserving)", () => {
    const input = `HEAD_MARKER ${"a".repeat(32 * 1024)} TAIL_INPUT`;
    const output = `OLD_LOG_START\n${"🚀line\n".repeat(40_000)}FINAL_EXIT_ERROR: exit code 1\n`;
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input,
      output,
    };

    const capped = capTurnItemForStorage(item);
    expect(capped.type).toBe("command_execution");
    if (capped.type !== "command_execution") return;

    expect(utf8ByteLength(capped.input)).toBeLessThanOrEqual(STORAGE_CAP_COMMAND_INPUT_BYTES);
    expect(capped.input.startsWith("HEAD_MARKER ")).toBe(true);
    expect(capped.input.endsWith(HEAD_TRUNCATION_MARKER)).toBe(true);
    expect(capped.input.includes("TAIL_INPUT")).toBe(false);

    expect(capped.output).toBeDefined();
    expect(utf8ByteLength(capped.output!)).toBeLessThanOrEqual(STORAGE_CAP_COMMAND_OUTPUT_BYTES);
    expect(capped.output!.startsWith(TAIL_TRUNCATION_MARKER)).toBe(true);
    expect(capped.output!.endsWith("FINAL_EXIT_ERROR: exit code 1\n")).toBe(true);
    expect(capped.output!.includes("OLD_LOG_START")).toBe(false);
    expect(hasLoneSurrogate(capped.output!)).toBe(false);

    // Idempotent on second call.
    expect(capTurnItemForStorage(capped)).toBe(capped);
  });

  it("preserves htmlRender, viewedImagePath, and sentMessage when capping dynamic_tool output", () => {
    const htmlRender = {
      attachmentId: "att:html-1",
      title: "Metrics Dashboard",
      height: 480,
      heights: [
        [360, 620],
        [728, 480],
      ] as const,
    };
    const sentMessage = "Here is the complete rendered report for the user.";
    const viewedImagePath = "/tmp/screenshots/dashboard.png";

    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "html_render",
      viewedImagePath,
      input: {
        html: `<div>${"x".repeat(80 * 1024)}</div>`,
        title: "Metrics Dashboard",
      },
      output: {
        htmlRender,
        viewedImagePath,
        sentMessage,
        debugTrace: "🔥".repeat(40_000),
        extraDump: "z".repeat(120 * 1024),
      },
    };

    const capped = capTurnItemForStorage(item);
    expect(capped.type).toBe("dynamic_tool");
    if (capped.type !== "dynamic_tool") return;

    expect(utf8ByteLength(JSON.stringify(capped.input))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_INPUT_BYTES,
    );
    expect(utf8ByteLength(JSON.stringify(capped.output))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    expect(capped.viewedImagePath).toBe(viewedImagePath);

    const output = capped.output as Record<string, unknown>;
    expect(output.htmlRender).toEqual(htmlRender);
    expect(output.viewedImagePath).toBe(viewedImagePath);
    expect(output.sentMessage).toBe(sentMessage);
    expect(typeof output.debugTrace).toBe("string");
    expect(hasLoneSurrogate(output.debugTrace as string)).toBe(false);

    // Shared readers still extract htmlRender cleanly.
    expect(htmlRenderFromToolItem(capped)).toEqual(htmlRender);

    // Also verify sentMessageFromToolItem when toolName is send_to_user.
    const sendToUserItem: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "send_to_user",
      input: { message: sentMessage },
      output: {
        sentMessage,
        rawResponse: "q".repeat(100 * 1024),
      },
    };
    const cappedSend = capTurnItemForStorage(sendToUserItem);
    expect(cappedSend.type).toBe("dynamic_tool");
    if (cappedSend.type !== "dynamic_tool") return;
    expect(utf8ByteLength(JSON.stringify(cappedSend.output))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    expect(sentMessageFromToolItem(cappedSend)).toBe(sentMessage);
  });

  it("keeps a wave launch identifiable after compacting a settled tool result", () => {
    const data = {
      members: Array.from({ length: 100 }, (_, i) => ({
        taskId: `task-${i}`,
        label: "x".repeat(200),
      })),
      waveId: "wave-7",
    };
    const stored = capDynamicToolOutput(
      { content: [{ type: "text", text: JSON.stringify(data) }] },
      8192,
    );
    expect(utf8ByteLength(JSON.stringify(stored))).toBeLessThanOrEqual(8192);
    expect(compactDynamicToolOutput(stored)).toEqual({ waveId: "wave-7" });
  });

  it("preserves nested htmlRender inside structuredContent and JSON-stringified content blocks", () => {
    const htmlRender = {
      attachmentId: "att:nested-html",
      title: "Nested Render",
      height: 320,
    };
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "html_render",
      input: { ok: true },
      output: {
        structuredContent: {
          htmlRender,
          bigLog: "L".repeat(120 * 1024),
        },
        content: [
          {
            type: "text",
            text: JSON.stringify({
              viewedImagePath: "/tmp/nested.png",
              stdout: "S".repeat(120 * 1024),
            }),
          },
        ],
      },
    };

    const capped = capTurnItemForStorage(item);
    expect(capped.type).toBe("dynamic_tool");
    if (capped.type !== "dynamic_tool") return;
    expect(utf8ByteLength(JSON.stringify(capped.output))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    const out = capped.output as {
      structuredContent: { htmlRender: unknown };
      content: Array<{ text: string }>;
    };
    expect(out.structuredContent.htmlRender).toEqual(htmlRender);
    expect(JSON.parse(out.content[0]!.text).viewedImagePath).toBe("/tmp/nested.png");
  });

  it("bounds oversized 100 KB sentMessage values inside dynamic_tool output to stay <= 64 KiB", () => {
    const htmlRender = {
      attachmentId: "att:bounded-sent",
      title: "Bounded Card",
      height: 360,
    };
    const viewedImagePath = "/tmp/bounded.png";
    const hugeSentString = `PREFIX_KEEP ${"M🚀".repeat(25_000)}`; // >125 KB UTF-8

    const stringItem: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "send_to_user",
      viewedImagePath,
      input: { message: "sent" },
      output: {
        htmlRender,
        viewedImagePath,
        sentMessage: hugeSentString,
        extraDump: "E".repeat(80 * 1024),
      },
    };
    const cappedString = capTurnItemForStorage(stringItem);
    expect(cappedString.type).toBe("dynamic_tool");
    if (cappedString.type !== "dynamic_tool") return;
    expect(utf8ByteLength(JSON.stringify(cappedString.output))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    const strOut = cappedString.output as Record<string, unknown>;
    expect(strOut.htmlRender).toEqual(htmlRender);
    expect(strOut.viewedImagePath).toBe(viewedImagePath);
    expect(typeof strOut.sentMessage).toBe("string");
    expect((strOut.sentMessage as string).startsWith("PREFIX_KEEP ")).toBe(true);
    expect((strOut.sentMessage as string).endsWith(HEAD_TRUNCATION_MARKER)).toBe(true);
    expect(hasLoneSurrogate(strOut.sentMessage as string)).toBe(false);

    // Structured object sentMessage preserves metadata while bounding its huge body
    const objectItem: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "send_to_user",
      input: { message: "sent" },
      output: {
        htmlRender,
        sentMessage: {
          messageId: "msg-meta-1",
          role: "assistant",
          text: `OBJ_HEAD ${"X".repeat(120 * 1024)}`,
        },
      },
    };
    const cappedObject = capTurnItemForStorage(objectItem);
    expect(cappedObject.type).toBe("dynamic_tool");
    if (cappedObject.type !== "dynamic_tool") return;
    expect(utf8ByteLength(JSON.stringify(cappedObject.output))).toBeLessThanOrEqual(
      STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    const objOut = cappedObject.output as {
      htmlRender: unknown;
      sentMessage: { messageId: string; role: string; text: string };
    };
    expect(objOut.htmlRender).toEqual(htmlRender);
    expect(objOut.sentMessage.messageId).toBe("msg-meta-1");
    expect(objOut.sentMessage.role).toBe("assistant");
    expect(objOut.sentMessage.text.startsWith("OBJ_HEAD ")).toBe(true);
  });

  it("caps subagent turn items (prompt 32 KiB, progress 8 KiB, result 64 KiB)", () => {
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "subagent",
      subagentId: NodeId.make("subagent:1"),
      origin: "app_owned",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("thread:child-1"),
      prompt: "P🚀".repeat(20_000),
      progress: "S漢".repeat(6_000),
      result: "R🚀".repeat(40_000),
    };

    const capped = capTurnItemForStorage(item);
    expect(capped.type).toBe("subagent");
    if (capped.type !== "subagent") return;

    expect(utf8ByteLength(capped.prompt)).toBeLessThanOrEqual(STORAGE_CAP_SUBAGENT_PROMPT_BYTES);
    expect(utf8ByteLength(capped.progress!)).toBeLessThanOrEqual(
      STORAGE_CAP_SUBAGENT_PROGRESS_BYTES,
    );
    expect(utf8ByteLength(capped.result!)).toBeLessThanOrEqual(STORAGE_CAP_SUBAGENT_RESULT_BYTES);
    expect(hasLoneSurrogate(capped.prompt)).toBe(false);
    expect(hasLoneSurrogate(capped.progress!)).toBe(false);
    expect(hasLoneSurrogate(capped.result!)).toBe(false);
  });

  it("leaves assistant_message and already-within-budget items referentially unchanged", () => {
    const assistant: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "assistant_message",
      messageId: "msg:1" as never,
      text: "A".repeat(200 * 1024),
      streaming: false,
    };
    expect(capTurnItemForStorage(assistant)).toBe(assistant);

    const smallCmd: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "command_execution",
      input: "ls -la",
      output: "README.md\n",
    };
    expect(capTurnItemForStorage(smallCmd)).toBe(smallCmd);
  });
});

const jsonBytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));

describe("capDynamicToolOutput hard limit", () => {
  const wideKeys = (count: number, value: (index: number) => unknown, keyLength = 0) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `${index}`.padEnd(keyLength, "k"),
        value(index),
      ]),
    );
  const outputs: ReadonlyArray<readonly [string, unknown]> = [
    ["40 long keys holding preserved entries", wideKeys(40, () => ({ waveId: "w" }), 2_000)],
    ["2,200 nested wave IDs", wideKeys(2_200, (index) => ({ waveId: `wave:${index}`.repeat(8) }))],
    ...[250, 2_500, 22_000].map(
      (count) =>
        [
          `${count} protected array items`,
          Array.from({ length: count }, (_, index) => ({
            taskId: `task:${index}`,
            pad: "x".repeat(300),
          })),
        ] as const,
    ),
    ["20,000 preserved objects", wideKeys(20_000, (index) => ({ threadId: `thread:${index}` }))],
    ["a string of control characters", "\u0001".repeat(60_000)],
    [
      "quotes nested in a serialized string",
      { text: JSON.stringify({ html: '"'.repeat(60_000) }) },
    ],
    [
      "deep nesting",
      Array.from({ length: 60 }).reduce<unknown>(
        (inner) => ({ waveId: "w", inner, pad: "x".repeat(4_000) }),
        "end",
      ),
    ],
  ];

  it.each(outputs)("keeps %s within its bytes and stays put when capped again", (_name, output) => {
    for (const limit of [1_024, STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES]) {
      const capped = capDynamicToolOutput(output, limit);
      expect(jsonBytes(capped)).toBeLessThanOrEqual(limit);
      expect(jsonBytes(capDynamicToolOutput(capped, limit))).toBe(jsonBytes(capped));
    }
  });

  it("keeps a rendered page's reference ahead of thousands of other preserved entries", () => {
    const output = {
      ...wideKeys(5_000, (index) => ({ taskId: `task:${index}`, pad: "x".repeat(40) })),
      page: { htmlRender: { id: "render:kept" } },
    };
    const capped = capDynamicToolOutput(output, STORAGE_CAP_DYNAMIC_TOOL_OUTPUT_BYTES);
    expect(capped).toMatchObject({ page: { htmlRender: { id: "render:kept" } } });
  });
});

describe("normalizeTurnItemJson", () => {
  it("gives tool values the form a JSON round trip leaves", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const [value, expected] of [
      [
        { a: undefined, n: Infinity, k: 1 },
        { n: null, k: 1 },
      ],
      [
        [undefined, Number.NaN],
        [null, null],
      ],
      [now, "2026-11-27T00:00:00.000Z"],
      [undefined, undefined],
      [10n, "Unserializable tool value"],
      [cyclic, "Unserializable tool value"],
    ] as const)
      expect(toJsonValue(value)).toEqual(expected);
  });

  it("returns an item whose values are already JSON unchanged, and drops an empty output", () => {
    const item: OrchestrationV2TurnItem = {
      ...itemBase,
      type: "dynamic_tool",
      toolName: "Tool",
      input: { nested: [1, "two", null, { three: true }] },
      output: { ok: true },
    };
    expect(normalizeTurnItemJson(item)).toBe(item);
    const normalized = normalizeTurnItemJson({ ...item, input: undefined, output: () => 1 });
    expect(normalized).toMatchObject({ input: null });
    expect("output" in normalized).toBe(false);
  });
});

describe("capSubagentForStorage", () => {
  it("caps OrchestrationV2Subagent prompt (32 KiB), progress (8 KiB), and result (64 KiB)", () => {
    const subagent: OrchestrationV2Subagent = subagentFixture({
      id: NodeId.make("subagent:record"),
      threadId,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned",
      createdBy: "agent",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("thread:child"),
      prompt: "Prompt ".repeat(10_000),
      progress: "Progress ".repeat(4_000),
      title: "Worker",
      status: "completed",
      result: "Result ".repeat(20_000),
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });

    const capped = capSubagentForStorage(subagent);
    expect(utf8ByteLength(capped.prompt)).toBeLessThanOrEqual(STORAGE_CAP_SUBAGENT_PROMPT_BYTES);
    expect(utf8ByteLength(capped.progress!)).toBeLessThanOrEqual(
      STORAGE_CAP_SUBAGENT_PROGRESS_BYTES,
    );
    expect(utf8ByteLength(capped.result!)).toBeLessThanOrEqual(STORAGE_CAP_SUBAGENT_RESULT_BYTES);
    expect(capped.title).toBe("Worker");
    expect(capSubagentForStorage(capped)).toBe(capped);

    const small: OrchestrationV2Subagent = {
      ...subagent,
      prompt: "small",
      progress: "ok",
      result: null,
    };
    expect(capSubagentForStorage(small)).toBe(small);
  });
});
