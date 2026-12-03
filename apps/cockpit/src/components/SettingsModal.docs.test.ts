// @effect-diagnostics nodeBuiltinImport:off - reads the user guides the Settings modal must stay aligned with.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { KEYBINDING_REFERENCE_ROWS, NAV_TABS } from "./settings/KeybindingsTab.tsx";

const USER_DOCS = NodePath.resolve(import.meta.dirname, "../../../../docs/user");

// Composer-only keys the guide documents but the global shortcut reference omits.
const GUIDE_ONLY_SHORTCUTS = ["Shift+Enter"];

const section = (file: string, heading: string) => {
  const markdown = NodeFS.readFileSync(NodePath.join(USER_DOCS, file), "utf8");
  const start = markdown.indexOf(`\n${heading}\n`);
  expect(start, `${file} has "${heading}"`).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + heading.length + 2);
  const end = rest.search(/^#{1,2} /m);
  return end === -1 ? rest : rest.slice(0, end);
};

describe("Settings modal docs parity", () => {
  it("lists exactly the Settings tabs, in order", () => {
    const documented = [
      ...section("project-settings.md", "## Cockpit Settings tabs").matchAll(/^- \*\*(.+?)\*\*/gm),
    ].map(([, label]) => label);
    expect(documented).toEqual(NAV_TABS.map((tab) => tab.label));
  });

  it("documents exactly the keybinding reference rows", () => {
    const documented = [
      ...section("keybindings.md", "## Cockpit workspace shortcuts").matchAll(/^\| `([^`]+)`/gm),
    ].map(([, shortcut]) => shortcut);
    expect(documented.toSorted()).toEqual(
      [...KEYBINDING_REFERENCE_ROWS.map((row) => row.shortcut), ...GUIDE_ONLY_SHORTCUTS].toSorted(),
    );
  });
});
