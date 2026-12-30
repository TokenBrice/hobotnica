import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-dom-test-environment");

const pragmaTag = ["@vitest", "environment"].join("-");

describe("hobotnica/no-dom-test-environment", () => {
  rule.valid("allows browser tests", 'import { page } from "vite-plus/test/browser";');
  rule.valid("allows similarly named packages", 'import "jsdom-helper";');
  rule.valid(
    "ignores vitest environment pragmas inside string literals",
    `const pragma = "// ${pragmaTag} jsdom";`,
  );
  rule.invalid("rejects line pragmas", "// @vitest-environment jsdom\nexport {};", (output) => {
    assert.include(output, "apps/cockpit/vite.config.ts");
    assert.notInclude(output, "*.browser.test");
  });
  rule.invalid("rejects block pragmas for any environment", "/** @vitest-environment node */");
  rule.invalid("rejects jsdom imports", 'import { JSDOM } from "jsdom";');
  rule.invalid("rejects happy-dom imports", 'import "happy-dom";');
  rule.invalid("rejects emulator subpaths", 'import "jsdom/lib/api.js";');
  rule.invalid("rejects dynamic imports", 'const dom = import("happy-dom");');
  rule.invalid("rejects template imports", "const dom = import(`jsdom`);");
  rule.invalid("rejects CommonJS imports", 'const dom = require("jsdom");');
  rule.invalid("rejects TypeScript require imports", 'import dom = require("happy-dom");');
  rule.invalid("rejects re-exports", 'export { JSDOM } from "jsdom";');
});
