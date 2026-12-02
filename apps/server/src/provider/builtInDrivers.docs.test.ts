// @effect-diagnostics nodeBuiltinImport:off -- Reads the user guides and cockpit sources the drivers must stay aligned with.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { KNOWN_PROVIDER_DRIVER_KINDS } from "../settingsSecrets.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const read = (file: string) => NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8");

// The cockpit icon and theme token are keyed by canonical provider, not by driver kind.
const DRIVER_SURFACES: Record<string, { readonly guide: string; readonly icon: string }> = {
  codex: { guide: "providers-codex.md", icon: "codex" },
  claudeAgent: { guide: "providers-claude.md", icon: "claude" },
  antigravity: { guide: "providers-antigravity.md", icon: "gemini" },
  grok: { guide: "providers-grok.md", icon: "grok" },
  deepseek: { guide: "providers-deepseek.md", icon: "deepseek" },
  acpRegistry: { guide: "providers-acp.md", icon: "glm" },
};

const driverKinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind as string).sort();
const surfaces = Object.entries(DRIVER_SURFACES);

describe("built-in driver docs parity", () => {
  it("maps every built-in driver, and only those, to a user guide", () => {
    expect(Object.keys(DRIVER_SURFACES).sort()).toEqual(driverKinds);
    const guides = NodeFS.readdirSync(NodePath.join(REPO_ROOT, "docs/user"))
      .filter((name) => /^providers-.*\.md$/.test(name))
      .sort();
    expect(guides).toEqual(surfaces.map(([, { guide }]) => guide).sort());
  });

  it("registers secret fields for exactly the built-in drivers", () => {
    expect([...KNOWN_PROVIDER_DRIVER_KINDS].sort()).toEqual(driverKinds);
  });

  it.each(surfaces)("indexes, draws and themes the %s driver", (_kind, { guide, icon }) => {
    const expected = [
      ["docs/user/README.md", `(./${guide})`],
      ["apps/cockpit/src/components/ProviderIcons.tsx", `data-provider-icon="${icon}"`],
      ["apps/cockpit/src/styles/tokens.css", `--provider-${icon}:`],
      ["apps/server/src/bridge/ThemeSyncService.ts", `"--provider-${icon}"`],
    ];
    expect(expected.filter(([file, text]) => !read(file!).includes(text!))).toEqual([]);
  });
});
