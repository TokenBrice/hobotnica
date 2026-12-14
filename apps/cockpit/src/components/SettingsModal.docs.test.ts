import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { BUILTIN_SLASH_COMMANDS } from "../state/providerOptions.ts";
import { KEYBINDING_REFERENCE_ROWS, NAV_TABS } from "./settings/KeybindingsTab.tsx";
import { GENERAL_SECTIONS, PROVIDER_SECTIONS } from "./settings/settingsNav.tsx";

const USER_DOCS = NodePath.resolve(import.meta.dirname, "../../../../docs/user");

const section = (file: string, heading: string) => {
  const markdown = NodeFS.readFileSync(NodePath.join(USER_DOCS, file), "utf8");
  const start = markdown.indexOf(`\n${heading}\n`);
  expect(start, `${file} has "${heading}"`).toBeGreaterThanOrEqual(0);
  const rest = markdown.slice(start + heading.length + 2);
  const end = rest.search(/^#{1,2} /m);
  return end === -1 ? rest : rest.slice(0, end);
};

const subBulletsUnder = (block: string, parentLabel: string) => {
  const lines = block.split("\n");
  const parentIndex = lines.findIndex((line) => line.startsWith(`- **${parentLabel}**`));
  expect(parentIndex, `parent bullet "${parentLabel}"`).toBeGreaterThanOrEqual(0);
  const labels: Array<string> = [];
  for (let i = parentIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("- ")) break;
    const match = /^ {2}- \*\*(.+?)\*\*/.exec(line);
    if (match) labels.push(match[1]!);
  }
  return labels;
};

describe("Settings modal docs parity", () => {
  it("lists exactly the Settings tabs, in order", () => {
    const documented = [
      ...section("project-settings.md", "## Cockpit Settings tabs").matchAll(/^- \*\*(.+?)\*\*/gm),
    ].map(([, label]) => label);
    expect(documented).toEqual(NAV_TABS.map((tab) => tab.label));
  });

  it("lists exactly the General and Providers sub-sections, in order", () => {
    const tabsSection = section("project-settings.md", "## Cockpit Settings tabs");
    expect(subBulletsUnder(tabsSection, "Providers & Auth")).toEqual(
      PROVIDER_SECTIONS.map((entry) => entry.label),
    );
    expect(subBulletsUnder(tabsSection, "General")).toEqual(
      GENERAL_SECTIONS.map((entry) => entry.label),
    );
  });

  it("rejects stale Settings -> General -> <non-section> paths across docs/user/*.md", () => {
    const validGeneral = new Set(GENERAL_SECTIONS.map((entry) => entry.label));
    const userFiles = NodeFS.readdirSync(USER_DOCS)
      .filter((name) => name.endsWith(".md"))
      .sort();
    const stale: Array<string> = [];
    for (const file of userFiles) {
      const markdown = NodeFS.readFileSync(NodePath.join(USER_DOCS, file), "utf8");
      for (const [, target] of markdown.matchAll(
        /Settings\s*(?:→|->)\s*General\s*(?:→|->)\s*([^*\n`()]+)/g,
      )) {
        const label = target!.trim();
        if (!validGeneral.has(label)) {
          stale.push(`${file}: Settings -> General -> ${label}`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  it("documents exactly the built-in composer slash commands", () => {
    const documented = [
      ...section("composer.md", "## Built-in and provider slash commands").matchAll(
        /^\| `\/([^`]+)`/gm,
      ),
    ].map(([, name]) => name);
    expect(documented).toEqual(BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name));
  });

  it("documents exactly the keybinding reference rows", () => {
    const documented = [
      ...section("keybindings.md", "## Cockpit workspace shortcuts").matchAll(/^\| `([^`]+)`/gm),
    ].map(([, shortcut]) => shortcut);
    expect(documented.toSorted()).toEqual(
      KEYBINDING_REFERENCE_ROWS.map((row) => row.shortcut).toSorted(),
    );
  });
});
