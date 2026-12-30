import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/require-suppression-reason", {
  filename: "fixture.tsx",
});

// Split so effect-tsgo does not read the fixtures as directives on this file.
const effectDiagnostics = ["@effect", "diagnostics"].join("-");

describe("hobotnica/require-suppression-reason", () => {
  rule.valid(
    "allows a directive with a -- reason",
    `
      // oxlint-disable-next-line no-control-regex -- ANSI sequences start with ESC.
      const ansi = /\\x1b\\[/;
      /* eslint-disable no-console -- this script reports to the terminal */
    `,
  );

  rule.valid(
    "allows a directive explained by the comment above",
    `
      // Positions are stable for a given string.
      // oxlint-disable-next-line react/no-array-index-key
      const items = ["a"].map((item, index) => <li key={index}>{item}</li>);
    `,
  );

  rule.valid(
    "allows stacked directives under one explanation",
    `
      // The fixture is invalid on purpose.
      // @ts-expect-error
      // oxlint-disable-next-line no-unused-vars
      const value: number = "text";
    `,
  );

  rule.valid(
    "allows a TypeScript directive followed by its reason",
    `
      // @ts-expect-error the fixture passes a string on purpose
      const count: number = "text";
    `,
  );

  rule.valid(
    "allows a directive in a JSX comment with a reason",
    `const el = <div>{/* oxlint-disable-next-line react/no-danger -- sanitized above */}</div>;`,
  );

  rule.valid("ignores enable directives", `/* oxlint-enable no-console */`);

  rule.invalid(
    "reports a lint directive without a reason",
    `
      // oxlint-disable-next-line no-control-regex
      const ansi = /\\x1b\\[/;
    `,
    (output) => {
      assert.match(output, /end the directive with `-- reason`/);
    },
  );

  rule.invalid(
    "does not count a shebang line as the reason",
    `#!/usr/bin/env node
// oxlint-disable no-console
console.log("hi");`,
  );

  rule.invalid(
    "reports a file-level directive without a reason",
    `/* oxlint-disable eslint/no-useless-escape */`,
  );

  rule.invalid(
    "reports a TypeScript directive without a reason",
    `
      // @ts-expect-error
      const count: number = "text";
    `,
    (output) => {
      assert.match(output, /write the reason after the directive/);
    },
  );

  rule.invalid(
    "does not count a comment separated by a blank line",
    `
      // Positions are stable for a given string.

      // oxlint-disable-next-line react/no-array-index-key
      const items = ["a"].map((item, index) => <li key={index}>{item}</li>);
    `,
  );

  rule.valid(
    "allows an empty comment line between the reason and the directive",
    `
      // Positions are stable for a given string.
      //
      // oxlint-disable-next-line react/no-array-index-key
      const items = ["a"].map((item, index) => <li key={index}>{item}</li>);
    `,
  );

  rule.invalid(
    "does not count an empty comment above",
    `
      //
      /* */
      // oxlint-disable-next-line react/no-array-index-key
      const items = ["a"].map((item, index) => <li key={index}>{item}</li>);
    `,
  );

  rule.invalid(
    "does not count a trailing comment on the code line above",
    `
      const first = 1; // the first value
      const second = 2; // oxlint-disable-line no-unused-vars
    `,
  );

  rule.valid(
    "allows Effect diagnostics directives with either reason delimiter",
    `
      // ${effectDiagnostics} nodeBuiltinImport:off -- reads the socket file synchronously at startup
      // ${effectDiagnostics}-next-line globalDate:off - the log line records wall-clock time
      const now = new Date();
      /* ${effectDiagnostics} globalTimers:off globalConsole:off -- this script reports to the terminal */
    `,
  );

  rule.valid(
    "allows an Effect diagnostics directive explained by the comment above",
    `
      // The SDK hands us a plain callback outside the Effect runtime.
      // ${effectDiagnostics}-next-line globalTimers:off
      setTimeout(() => {}, 0);
    `,
  );

  rule.invalid(
    "reports a file-level Effect diagnostics directive without a reason",
    `// ${effectDiagnostics} nodeBuiltinImport:off globalJsonInEffect:off
import * as NodeFs from "node:fs";`,
    (output) => {
      assert.match(output, /end the directive with `-- reason` \(or `- reason`\)/);
    },
  );

  rule.invalid(
    "reports an Effect diagnostics directive on a later line of a block comment",
    `
      /*
       * ${effectDiagnostics} globalDate:off -- the log line records wall-clock time
       * ${effectDiagnostics} globalTimers:off
       */
      const now = new Date();
    `,
  );

  rule.valid(
    "allows a block comment directive with a reason or an explanation above it",
    `
      /*
       * ${effectDiagnostics} globalDate:off -- the log line records wall-clock time
       * The SDK hands us a plain callback outside the Effect runtime.
       * ${effectDiagnostics}-next-line globalTimers:off
       */
      setTimeout(() => new Date(), 0);
    `,
  );

  rule.invalid(
    "reports a next-line Effect diagnostics directive without a reason",
    `
      const first = 1;
      // ${effectDiagnostics}-next-line globalDate:off
      const now = new Date();
    `,
  );

  rule.invalid(
    "reports an Effect diagnostics directive whose delimiter has no reason",
    `
      // ${effectDiagnostics}-next-line globalDate:off --
      const now = new Date();
    `,
  );

  rule.invalid(
    "reports an Effect diagnostics directive with a reason glued to the delimiter",
    `
      // ${effectDiagnostics}-next-line globalDate:off --no-space
      const now = new Date();
    `,
  );
  rule.invalid(
    "reports a multi-line JSDoc @ts-expect-error without a reason",
    `
      /**
       * @ts-expect-error
       */
      const count: number = "text";
    `,
    (output) => {
      assert.match(output, /write the reason after the directive/);
    },
  );

  rule.valid(
    "allows a multi-line JSDoc @ts-expect-error with an explanation above or inline",
    `
      /**
       * Invalid type is intentional for the fixture.
       * @ts-expect-error
       */
      const first: number = "text";

      /**
       * @ts-expect-error invalid type is intentional
       */
      const second: number = "text";
    `,
  );
});
