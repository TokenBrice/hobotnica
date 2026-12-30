import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { BUILTIN_SLASH_COMMANDS } from "../state/providerOptions.ts";
import { KEYBINDING_REFERENCE_ROWS } from "./settings/KeybindingsTab.tsx";
import { GENERAL_SECTIONS, NAV_TABS, PROVIDER_SECTIONS } from "./settings/settingsNav.tsx";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const USER_DOCS = NodePath.join(REPO_ROOT, "docs/user");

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

const TAB_LABELS = new Set(NAV_TABS.map((tab) => tab.label));
// Tabs whose sections are not exported (Voice) have only their tab name checked.
const SECTION_LABELS = new Map(
  (
    [
      ["general", GENERAL_SECTIONS],
      ["providers", PROVIDER_SECTIONS],
    ] as const
  ).map(([id, sections]) => [
    NAV_TABS.find((tab) => tab.id === id)!.label,
    new Set(sections.map((entry) => entry.label)),
  ]),
);

// A bold breadcrumb may wrap across lines; an unmarked one ends at line end or sentence punctuation.
const staleBreadcrumbs = (markdown: string) =>
  [
    ...markdown.matchAll(
      /\*\*Settings\s*(?:→|->)\s*([^*]+)\*\*|(?<!\*\*)\bSettings\s*(?:→|->)\s*([^*\n`().,;:\]?!]+)/g,
    ),
  ]
    .map(([, bold, plain]) =>
      (bold ?? plain)!.split(/→|->/).map((s) => s.replace(/\s+/g, " ").trim()),
    )
    .filter(([tab, section]) => {
      if (!TAB_LABELS.has(tab!)) return true;
      return section !== undefined && SECTION_LABELS.get(tab!)?.has(section) === false;
    })
    .map((path) => ["Settings", ...path].join(" -> "));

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

  it("points every Settings breadcrumb in the docs at a real tab and section", () => {
    const files = [
      "packaging/linux/README.md",
      ...NodeFS.readdirSync(NodePath.join(REPO_ROOT, "docs"), {
        encoding: "utf8",
        recursive: true,
      })
        .filter((name) => name.endsWith(".md"))
        .map((name) => `docs/${name}`),
    ].sort();
    const stale = files.flatMap((file) =>
      staleBreadcrumbs(NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8")).map(
        (path) => `${file}: ${path}`,
      ),
    );
    expect(stale).toEqual([]);
  });

  it("rejects breadcrumbs to unknown tabs and sections", () => {
    expect(
      staleBreadcrumbs(
        [
          "**Settings → Source control & issues**",
          "**Settings -> General -> Issue\ntrackers**",
          "Settings → Providers & Auth → System",
          "Open Settings → Providers & Auth → System.",
          "**Settings → General →\nSystem**, **Settings → Providers & Auth → Connections → Codex**",
          "**Settings -> Voice -> Dictionary**",
          "Open Settings → General. Then inspect Settings → General → System.",
          "Check Settings → General, Settings → Voice; Settings → Keybindings: [Settings → General] (Settings → General) Settings → General? Settings → General!",
        ].join("\n\n"),
      ),
    ).toEqual([
      "Settings -> Source control & issues",
      "Settings -> General -> Issue trackers",
      "Settings -> Providers & Auth -> System",
      "Settings -> Providers & Auth -> System",
    ]);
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
