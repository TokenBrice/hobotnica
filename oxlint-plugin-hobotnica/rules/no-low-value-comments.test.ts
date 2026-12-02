import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/no-low-value-comments", {
  filename: "src/example.ts",
});

describe("hobotnica/no-low-value-comments", () => {
  rule.valid(
    "allows a comment that says why",
    `
      // The server drops frames over 1 MiB, so split before sending.
      const chunkSize = 1024;
    `,
  );

  rule.valid(
    "allows lint, type-checker and region directives",
    `
      // oxlint-disable-next-line no-console -- the CLI reports to the terminal
      console.log("ready");
      // @ts-expect-error the fixture passes a string on purpose
      const count: number = "text";
      // #region helpers
      // #endregion
    `,
  );

  rule.valid(
    "allows a task marker that links its issue",
    `
      // TODO: drop the fallback once https://github.com/acme/app/issues/12 ships
      const fallback = true;
    `,
  );

  rule.valid(
    "allows regression markers, external refs and refs in code spans",
    `
      // regression: #1234
      const first = 1;
      // Upstream acme/widgets#4521 tracks the parser bug.
      const second = 2;
      // Matches \`#1234\` style references.
      const third = 3;
    `,
  );

  rule.valid(
    "allows a long license header",
    `
      /*!
       * Example library
       * Copyright Example Authors
       * Licensed under MIT
       * See LICENSE for details
       * More notes
       */
      export const version = "1";
    `,
  );

  rule.valid(
    "allows a short comment that adds words the name does not have",
    `
      // Cached across reconnects.
      const userName = "a";
    `,
  );

  rule.invalid(
    "reports a section divider",
    `
      // ----------------------------
      const value = 1;
    `,
    (output) => assert.include(output, "Drop the section divider"),
  );

  rule.invalid(
    "reports a test step label",
    `
      // Arrange
      const value = 1;
    `,
    (output) => assert.include(output, "Drop the test step label"),
  );

  rule.invalid(
    "reports a task marker without a link",
    `
      // TODO clean this up
      const value = 1;
    `,
    (output) => assert.include(output, "Link the issue that tracks this"),
  );

  rule.invalid(
    "reports a bare PR or issue number",
    `
      // Added in #1234 to keep reconnects quiet.
      const quiet = true;
    `,
    (output) => assert.include(output, "Drop the PR or issue number"),
  );

  rule.invalid(
    "reports a JSDoc type in TypeScript",
    `
      /** @param {string} name the display name */
      export const greet = (name: string) => name;
    `,
    (output) => assert.include(output, "Drop the JSDoc type"),
  );

  rule.invalid(
    "reports public boilerplate",
    `
      /** @public Service construction is part of the canonical layer graph. */
      export const layer = 1;
    `,
    (output) => assert.include(output, "Keep `@public` alone"),
  );

  rule.invalid(
    "reports an empty JSDoc tag",
    `
      /**
       * Greets someone by name.
       * @returns
       */
      export const greet = (name: string) => name;
    `,
    (output) => assert.include(output, "Drop the JSDoc tag that has no description"),
  );

  rule.invalid(
    "reports commented-out code",
    `
      // const legacy = loadLegacy();
      const value = 1;
    `,
    (output) => assert.include(output, "Delete commented-out code"),
  );

  rule.invalid(
    "reports a comment that repeats the next name",
    `
      // Get the user name.
      const getUserName = () => "a";
    `,
    (output) => assert.include(output, "it only repeats the name below it"),
  );

  rule.invalid(
    "reports a comment longer than four lines",
    `
      // One.
      // Two.
      // Three.
      // Four.
      // Five.
      const value = 1;
    `,
    (output) => assert.include(output, "Cut this to 4 lines or fewer"),
  );

  createOxlintRuleHarness("hobotnica/no-low-value-comments", { filename: "src/example.js" }).valid(
    "allows a JSDoc type in JavaScript",
    `
      /** @param {string} name the display name */
      export const greet = (name) => name;
    `,
  );
});
