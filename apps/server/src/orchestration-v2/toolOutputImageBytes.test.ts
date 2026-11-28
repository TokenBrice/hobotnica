import { NodeId, ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@hobotnica/contracts";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
  toolOutputImages,
} from "@hobotnica/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { stripUnservedToolOutputImageBytes } from "./toolOutputImageBytes.ts";

const PNG_BYTES = 3_000;
const PNG_BASE64 = Buffer.alloc(PNG_BYTES, 7).toString("base64");
const PADDED_BASE64 = Buffer.alloc(PNG_BYTES + 1, 9).toString("base64");

const now = DateTime.makeUnsafe("2026-10-06T00:00:00.000Z");

const itemBase = {
  id: TurnItemId.make("turn-item:tool"),
  threadId: ThreadId.make("thread:tool"),
  runId: null,
  nodeId: NodeId.make("node:tool"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

function toolItem(output: unknown, toolName = "Read"): OrchestrationV2TurnItem {
  return {
    ...itemBase,
    type: "dynamic_tool",
    toolName,
    input: { file_path: "/tmp/shot.png" },
    output,
  };
}

function outputOf(item: OrchestrationV2TurnItem): unknown {
  return item.type === "dynamic_tool" ? item.output : undefined;
}

describe("stripUnservedToolOutputImageBytes", () => {
  it("replaces the base64 of Claude's structured Read result with its measured size", () => {
    const item = toolItem({
      type: "image",
      file: {
        base64: PNG_BASE64,
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: {
        type: "image/png",
        originalSize: PNG_BYTES,
        dimensions: { originalWidth: 180, originalHeight: 180 },
        sizeBytes: PNG_BYTES,
      },
    });
  });

  it("strips ACP image shapes: Grok's native ImageContent and an MCP result behind an error", () => {
    const item = toolItem({
      rawOutput: { type: "ReadFile", ImageContent: { data: PNG_BASE64, mime_type: "image/png" } },
      failed: {
        error: "partial result",
        result: [{ type: "image", data: PADDED_BASE64, mimeType: "image/png" }],
      },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      rawOutput: {
        type: "ReadFile",
        ImageContent: { mime_type: "image/png", sizeBytes: PNG_BYTES },
      },
      failed: {
        error: "partial result",
        result: [{ type: "image", mimeType: "image/png", sizeBytes: PNG_BYTES + 1 }],
      },
    });
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("strips a Cursor image part that names no mime type", () => {
    const item = toolItem({
      content: [{ text: { text: "captured" } }, { image: { data: PNG_BASE64 } }],
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      content: [{ text: { text: "captured" } }, { image: { sizeBytes: PNG_BYTES } }],
    });
  });

  it("strips inline base64 screenshots even for served tool-output-image shapes", () => {
    const claudeImage = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    };
    const mcpImage = { type: "image", data: PADDED_BASE64, mimeType: "image/jpeg" };
    const item = toolItem(
      { content: [{ type: "text", text: "captured" }, claudeImage, mcpImage] },
      "mcp__t3-code__device_screenshot",
    );

    const stripped = stripUnservedToolOutputImageBytes(item);

    expect(outputOf(stripped)).toEqual({
      content: [
        { type: "text", text: "captured" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", sizeBytes: PNG_BYTES },
        },
        { type: "image", mimeType: "image/jpeg", sizeBytes: PNG_BYTES + 1 },
      ],
    });
    expect(toolOutputImages(outputOf(stripped))).toEqual([
      { mimeType: "image/png" },
      { mimeType: "image/jpeg" },
    ]);
  });

  it("strips inline base64 from every image block in an array regardless of count", () => {
    const images = Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, () => ({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    }));

    const output = outputOf(stripUnservedToolOutputImageBytes(toolItem(images)));

    expect(output).toEqual(
      Array.from({ length: MAX_TOOL_OUTPUT_IMAGES + 2 }, () => ({
        type: "image",
        mimeType: "image/png",
        sizeBytes: PNG_BYTES,
      })),
    );
  });

  it("strips inline base64 even when viewedImagePath or served metadata is present", () => {
    const oversized = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const servable = {
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
      viewedImagePath: "/tmp/served-shot.png",
    };
    const item: OrchestrationV2TurnItem = toolItem({
      viewedImagePath: "/tmp/served-shot.png",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: oversized } },
        servable,
      ],
    });

    const stripped = stripUnservedToolOutputImageBytes(item);
    expect(stripped.type).toBe("dynamic_tool");
    if (stripped.type !== "dynamic_tool") return;

    expect(stripped.output).toEqual({
      viewedImagePath: "/tmp/served-shot.png",
      content: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            sizeBytes: ((MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4) / 4) * 3,
          },
        },
        {
          type: "image",
          mimeType: "image/png",
          viewedImagePath: "/tmp/served-shot.png",
          sizeBytes: PNG_BYTES,
        },
      ],
    });
  });

  it("keeps image fields whose value is not a base64 body", () => {
    const item = toolItem({
      nested: {
        byId: { type: "image", data: "asset-id-42" },
        svg: {
          mimeType: "image/svg+xml",
          data: `<svg xmlns='http://www.w3.org/2000/svg'>${"<circle r='4'/>".repeat(8)}</svg>`,
        },
        remote: { type: "image", source: { type: "url", url: "https://example.test/shot.png" } },
        notImage: { mimeType: "application/pdf", data: PNG_BASE64 },
      },
    });

    expect(stripUnservedToolOutputImageBytes(item)).toBe(item);
  });

  it("strips tiny <64-char base64 images (1px GIF, AA==, image_base64), data:image URLs, and JSON-stringified outputs", () => {
    const ONE_PX_GIF_BASE64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"; // 56 chars, 42 bytes
    const FOUR_KB_BASE64 = Buffer.alloc(4 * 1024, 5).toString("base64");

    const structuredItem = toolItem({
      tinyGif: { type: "image", mimeType: "image/gif", data: ONE_PX_GIF_BASE64 },
      tinyField: { type: "image", mimeType: "image/png", data: "AA==" },
      imageBase64Field: { mimeType: "image/gif", image_base64: ONE_PX_GIF_BASE64 },
      dataUrlInField: { type: "image", data: `data:image/png;base64,${PNG_BASE64}` },
      dataUrlInText: `Captured screenshot: data:image/jpeg;base64,${ONE_PX_GIF_BASE64} done`,
      jsonTextBlock: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              viewedImagePath: "/tmp/nested-shot.png",
              image: { mimeType: "image/png", data: FOUR_KB_BASE64 },
            }),
          },
        ],
      },
    });

    const strippedStructured = outputOf(
      stripUnservedToolOutputImageBytes(structuredItem),
    ) as Record<string, unknown>;
    expect(strippedStructured.tinyGif).toEqual({
      type: "image",
      mimeType: "image/gif",
      sizeBytes: 42,
    });
    expect(strippedStructured.tinyField).toEqual({
      type: "image",
      mimeType: "image/png",
      sizeBytes: 1,
    });
    expect(strippedStructured.imageBase64Field).toEqual({
      mimeType: "image/gif",
      sizeBytes: 42,
    });
    expect(strippedStructured.dataUrlInField).toEqual({
      type: "image",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES,
    });
    expect(strippedStructured.dataUrlInText).toBe(
      "Captured screenshot: [omitted image/jpeg base64 (42 bytes)] done",
    );
    const jsonBlock = strippedStructured.jsonTextBlock as {
      content: ReadonlyArray<{ text: string }>;
    };
    expect(JSON.parse(jsonBlock.content[0]!.text)).toEqual({
      viewedImagePath: "/tmp/nested-shot.png",
      image: { mimeType: "image/png", sizeBytes: 4 * 1024 },
    });

    // Top-level JSON-stringified output containing a 4 KiB base64 image + viewedImagePath
    const topLevelJsonItem = toolItem(
      JSON.stringify({
        type: "image",
        mimeType: "image/png",
        data: FOUR_KB_BASE64,
        viewedImagePath: "/tmp/top-level-shot.png",
      }),
    );
    const strippedTopLevel = outputOf(stripUnservedToolOutputImageBytes(topLevelJsonItem));
    expect(typeof strippedTopLevel).toBe("string");
    expect(JSON.parse(strippedTopLevel as string)).toEqual({
      type: "image",
      mimeType: "image/png",
      viewedImagePath: "/tmp/top-level-shot.png",
      sizeBytes: 4 * 1024,
    });
  });

  // regression: #16652 stop storing tool image bytes no client reads
  it("measures the size instead of trusting one the provider supplied", () => {
    const item = toolItem({
      type: "image",
      file: { base64: PNG_BASE64, type: "image/png", sizeBytes: 0 },
    });

    expect(outputOf(stripUnservedToolOutputImageBytes(item))).toEqual({
      type: "image",
      file: { type: "image/png", sizeBytes: PNG_BYTES },
    });
  });

  it("does not mutate the provider's item and shares untouched siblings", () => {
    const untouched = { type: "text", text: "captured" };
    const output = {
      error: "partial result",
      result: [untouched, { type: "image", data: PNG_BASE64, mimeType: "image/png" }],
    };
    const item = toolItem(output);
    const snapshot = structuredClone(output);

    const stripped = outputOf(stripUnservedToolOutputImageBytes(item)) as typeof output;

    expect(outputOf(item)).toEqual(snapshot);
    expect(stripped.result[0]).toBe(untouched);
  });
});
