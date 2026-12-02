import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("hobotnica/require-centered-scroll-gutter", {
  filename: "apps/cockpit/src/components/Example.tsx",
});

describe("hobotnica/require-centered-scroll-gutter", () => {
  rule.valid(
    "allows a scroller that reserves its gutter",
    `const a = <div className="flex flex-col items-center overflow-y-auto scrollbar-gutter-both" />;
const b = <div className="flex justify-center overflow-auto [scrollbar-gutter:stable_both-edges]" />;`,
  );

  rule.valid(
    "allows a scroller that hides its scrollbar",
    `const a = <div className="flex flex-col items-center overflow-y-auto [scrollbar-width:none]" />;`,
  );

  rule.valid(
    "allows a scroller that does not center its content",
    `const a = <div className="flex flex-col overflow-y-auto" />;
const b = <div className="overflow-y-auto"><p className="text-sm">Body</p></div>;`,
  );

  rule.valid(
    "allows a column that centers only along the main axis",
    `const a = <div className="flex flex-col justify-center overflow-y-auto" />;`,
  );

  rule.valid(
    "allows a margin-centered child outside any scroller",
    `const a = <section><div className="mx-auto max-w-prose" /></section>;`,
  );

  rule.valid(
    "allows a margin-centered element passed as a prop",
    `const a = <div className="overflow-y-auto"><Slot render={<div className="mx-auto" />} /></div>;`,
  );

  rule.invalid(
    "reports a column scroller that centers its items",
    `const a = <div className="flex flex-col items-center overflow-y-auto" />;`,
  );

  rule.invalid(
    "reports a row scroller that justifies to the center",
    `const a = <div className="flex justify-center overflow-auto" />;`,
  );

  rule.invalid(
    "reports a conditional centering class",
    `const a = <div className={open ? "flex flex-col items-center overflow-y-auto" : "hidden"} />;`,
  );

  rule.invalid(
    "reports a scroller whose descendant is centered by margin",
    `const a = <div className="overflow-y-auto"><div><div className="mx-auto max-w-prose" /></div></div>;`,
  );

  rule.invalid(
    "reports a gutter reserved only at a breakpoint",
    `const a = <div className="flex flex-col items-center overflow-y-auto lg:scrollbar-gutter-both" />;`,
  );

  rule.invalid(
    "reports classes joined through a helper call and template literal",
    'const a = <div className={cn(`flex flex-col ${extra} items-center`, "overflow-y-auto")} />;',
  );
});
