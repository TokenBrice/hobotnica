import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const reports = (output: string) =>
  output.match(/hobotnica\(no-unreasoned-state-sync\)/g)?.length ?? 0;
const lint = (filename: string) =>
  createOxlintRuleHarness("hobotnica/no-unreasoned-state-sync", { filename });

const component = lint("apps/cockpit/src/Panel.tsx");

describe("hobotnica/no-unreasoned-state-sync", () => {
  component.invalid(
    "reports every effect hook, including member calls",
    `import React, { useEffect } from "react";
export function Panel() {
  useEffect(() => {}, []);
  React.useLayoutEffect(() => {});
  React.useInsertionEffect(() => {});
  return null;
}
`,
    (output) => {
      assert.strictEqual(reports(output), 3);
      assert.include(output, "Zustand");
      assert.notInclude(output, "the compiler memoizes");
      assert.notInclude(output, "from an atom");
    },
    3,
  );

  component.valid(
    "ignores comments, strings and lookalike names",
    `// useEffect(() => {}) in a comment
/* React.useLayoutEffect(() => {}) */
const label = "useEffect(() => {})";
const pipeline = Effect.matchCauseEffect(effect, {});
const alias = useEffect;
`,
  );

  component.valid(
    "accepts an effect whose suppression states its reason",
    `export function Panel() {
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- subscribes to the window's resize events
  React.useEffect(() => {});
  return null;
}
`,
  );

  const exempt: ReadonlyArray<readonly [string, string]> = [
    [
      "a matched window listener with a guard and a local handler",
      `if (!open) return;
    const handleResize = () => setWidth(globalThis.window.innerWidth);
    globalThis.window?.addEventListener("resize", handleResize);
    return () => {
      globalThis.window?.removeEventListener("resize", handleResize);
    };`,
    ],
    [
      "a capture listener removed with the same capture flag",
      `const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey, { capture: true, passive: true });
    return () => window.removeEventListener("keydown", onKey, true);`,
    ],
    [
      "several listeners on a DOM ref read into a local",
      `const el = scrollerRef.current;
    if (el === null) return;
    function onWheel() { setFollowing(false); }
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchmove", onWheel);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchmove", onWheel);
    };`,
    ],
    [
      "an observer that observes and disconnects",
      `const el = sectionRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();`,
    ],
    [
      "an interval cleared on cleanup",
      `const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);`,
    ],
    [
      "a timeout and an animation frame cancelled on cleanup",
      `const timeout = window.setTimeout(tick, 100);
    const frame = requestAnimationFrame(tick);
    return () => {
      window.clearTimeout(timeout);
      cancelAnimationFrame(frame);
    };`,
    ],
    [
      "a listener whose options use a literal computed key",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey, { ["capture"]: true });
    return () => window.removeEventListener("keydown", onKey, true);`,
    ],
    [
      "a listener using different quotes for the same event name",
      `const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener('resize', onResize);`,
    ],
    ["a focus call on a DOM ref", `inputRef.current?.focus({ preventScroll: true });`],
    [
      "a scrollIntoView call on a local read from a ref",
      `const row = rowRef.current;
    if (!row) return;
    row.scrollIntoView({ block: "nearest" });`,
    ],
  ];

  for (const [name, body] of exempt) {
    component.valid(
      `exempts ${name}`,
      `export function Panel() {
  useEffect(() => {
    ${body}
  }, []);
  return null;
}
`,
    );
  }

  component.valid(
    "exempts a concise focus effect",
    `export function Panel() {
  useLayoutEffect(() => inputRef.current?.focus(), []);
  return null;
}
`,
  );

  const reported: ReadonlyArray<readonly [string, string]> = [
    [
      "a subscription that also sets state synchronously",
      `const sync = () => setWidth(window.innerWidth);
    setWidth(window.innerWidth);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);`,
    ],
    [
      "a subscription that calls its handler eagerly",
      `const sync = () => setWidth(window.innerWidth);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);`,
    ],
    [
      "a listener that is never removed",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);`,
    ],
    [
      "a listener removed from another receiver",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);`,
    ],
    [
      "a listener removed with another handler",
      `const onKey = () => onClose();
    const other = () => onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", other);`,
    ],
    [
      "a listener whose event name differs only by whitespace",
      `const onCustom = () => onClose();
    window.addEventListener("my event", onCustom);
    return () => window.removeEventListener("myevent", onCustom);`,
    ],
    [
      "a listener removed for another event",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keyup", onKey);`,
    ],
    [
      "a capture listener removed without capture",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey);`,
    ],
    [
      "a listener whose handler is created by an eager call",
      `window.addEventListener("keydown", makeHandler());
    return () => window.removeEventListener("keydown", makeHandler());`,
    ],
    [
      "an inline handler that cannot be removed",
      `window.addEventListener("keydown", () => onClose());
    return () => window.removeEventListener("keydown", () => onClose());`,
    ],
    [
      "an observer that is never disconnected",
      `const observer = new ResizeObserver(() => setWidth(1));
    observer.observe(el);`,
    ],
    [
      "an observer that never observes",
      `const observer = new MutationObserver(() => setWidth(1));
    return () => observer.disconnect();`,
    ],
    ["a timer that is never cleared", `const timer = setTimeout(() => setOpen(false), 1000);`],
    [
      "a timer cleared with the wrong canceller",
      `const timer = setTimeout(() => setOpen(false), 1000);
    return () => clearInterval(timer);`,
    ],
    ["an unbound timer", `setTimeout(() => setOpen(false), 1000);`],
    [
      "a ref write",
      `mountedRef.current = true;
    return () => { mountedRef.current = false; };`,
    ],
    ["a store write", `useStore.getState().setWidth(width);`],
    ["a parent notification", `onChange(value);`],
    ["an unknown call", `void loadStreamColumn();`],
    ["an IIFE", `(() => { setReady(true); })();`],
    ["a synchronous setState", `setValue(derive(props));`],
    ["a focus call on a non-ref receiver", `store.focus();`],
    ["a DOM attribute write", `document.documentElement.dataset.width = width;`],
    [
      "a guard that runs code",
      `if (check()) return;
    inputRef.current?.focus();`,
    ],
    [
      "a cleanup that notifies a parent",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      onDetach();
    };`,
    ],
    [
      "a listener option getter that runs code",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey, { get capture() { setOpen(true); return true; } });
    return () => window.removeEventListener("keydown", onKey, true);`,
    ],
    [
      "a listener option with a computed key",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey, { [key]: true });
    return () => window.removeEventListener("keydown", onKey);`,
    ],
    [
      "a cleanup that can return before removing its listener",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      if (closed) return;
      window.removeEventListener("keydown", onKey);
    };`,
    ],
    [
      "a guard that returns after a listener is added",
      `const onKey = () => onClose();
    window.addEventListener("keydown", onKey);
    if (closed) return;
    return () => window.removeEventListener("keydown", onKey);`,
    ],
    [
      "a window timer cleared with the global canceller",
      `const timer = window.setTimeout(() => setOpen(false), 1000);
    return () => clearTimeout(timer);`,
    ],
    [
      "a global timer cleared with the window canceller",
      `const timer = setTimeout(() => setOpen(false), 1000);
    return () => window.clearTimeout(timer);`,
    ],
    ["a returned unsubscribe", `return useStore.subscribe(onChange);`],
    ["an empty effect", ``],
  ];

  for (const [name, body] of reported) {
    component.invalid(
      `reports ${name}`,
      `export function Panel() {
  useEffect(() => {
    ${body}
  }, []);
  return null;
}
`,
      (output) => assert.strictEqual(reports(output), 1),
    );
  }

  component.invalid(
    "reports an effect whose callback is not inline or is async",
    `export function Panel() {
  useEffect(subscribe, []);
  useEffect(async () => { inputRef.current?.focus(); }, []);
  return null;
}
`,
    (output) => assert.strictEqual(reports(output), 2),
    2,
  );

  for (const filename of [
    "apps/cockpit/src/Panel.test.tsx",
    "apps/cockpit/src/Panel.spec.tsx",
    "apps/cockpit/tests/Panel.tsx",
  ]) {
    lint(filename).valid(
      `skips ${filename}`,
      `export function Panel() { useEffect(() => {}); return null; }`,
    );
  }
});
