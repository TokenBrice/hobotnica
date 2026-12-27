import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { extractJsonObject, fromLenientJson } from "./schemaJson.ts";

const decodeLenientJson = Schema.decodeUnknownSync(fromLenientJson(Schema.Unknown));

describe("schemaJson helpers", () => {
  it("extracts a balanced JSON object from surrounding text", () => {
    expect(
      extractJsonObject(`Sure, here is the JSON:
\`\`\`json
{
  "subject": "Update README",
  "body": ""
}
\`\`\`
Done.`),
    ).toBe(`{
  "subject": "Update README",
  "body": ""
}`);
  });

  it("ignores braces inside strings while finding the object boundary", () => {
    expect(
      extractJsonObject('prefix {"message":"literal } brace","nested":{"ok":true}} suffix'),
    ).toBe('{"message":"literal } brace","nested":{"ok":true}}');
  });

  it.each(["\n", "\r\n", "\r"])(
    "decodes comments and trailing commas with %j line endings",
    (eol) => {
      expect(
        decodeLenientJson(
          `{
        // Comments are valid in settings files.
        "enabled": /* See "https://example.com/config" // still in the block */ true,
        "values": [1, 2,],
      }`.replaceAll("\n", eol),
        ),
      ).toEqual({
        enabled: true,
        values: [1, 2],
      });
    },
  );

  it("preserves comment markers and commas before brackets inside string values", () => {
    expect(decodeLenientJson('"1/* https://example.com */2"')).toBe("1/* https://example.com */2");
    expect(decodeLenientJson('{"note":"a,]"}')).toEqual({ note: "a,]" });
    expect(decodeLenientJson('{"list":["x,}"]}')).toEqual({ list: ["x,}"] });
    expect(decodeLenientJson('{"values":[1, 2,],}')).toEqual({ values: [1, 2] });
  });

  it("keeps properties after CR-terminated comments in mixed line endings", () => {
    expect(decodeLenientJson('{\n"enabled":true,// comment\r"values":[1,2],\n}')).toEqual({
      enabled: true,
      values: [1, 2],
    });
  });
});

describe("JSON replies after prose", () => {
  it.each([
    "For {subject}:",
    'Use the "{" placeholder.',
    'The 5" screen:',
    "Options are {} or {  }.",
    '{"invalid":}',
  ])("skips %s", (prefix) => {
    const reply = JSON.stringify({
      title: 'A "quoted" } brace and a backslash \\',
      nested: { value: "{}" },
    });
    expect(extractJsonObject(prefix + reply + " done")).toBe(reply);
  });

  it("prefers an empty object to invalid prose and preserves malformed input for diagnostics", () => {
    expect(extractJsonObject("Here {default} then { } or {}")).toBe("{ }");
    expect(extractJsonObject("loaded nvm {default}\n{oops} {")).toBe("{default}");
    expect(extractJsonObject("before {truncated")).toBe("{truncated");
    expect(extractJsonObject("  no JSON  ")).toBe("no JSON");
  });

  it("skips long runs of stray braces and bounds rescans of unclosed JSON", () => {
    const reply = '{"title":"Test"}';
    expect(extractJsonObject("{".repeat(50_000) + reply)).toBe(reply);
    const malformed = '{"key":'.repeat(10_000);
    expect(extractJsonObject(malformed)).toBe(malformed);
  });
});
