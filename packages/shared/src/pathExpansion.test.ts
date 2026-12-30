import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { expandHomePath, expandHomeVariable } from "./pathExpansion.ts";

describe("pathExpansion", () => {
  it("expands ~ and ~/ prefixes while leaving other paths untouched", () => {
    expect(expandHomePath("", "/home/alice")).toBe("");
    expect(expandHomePath("~", "/home/alice")).toBe("/home/alice");
    expect(expandHomePath("~/work/repo", "/home/alice")).toBe(
      NodePath.join("/home/alice", "work/repo"),
    );
    expect(expandHomePath("~\\work\\repo", "/home/alice")).toBe(
      NodePath.join("/home/alice", "work\\repo"),
    );
    expect(expandHomePath("~bob/work", "/home/alice")).toBe("~bob/work");
    expect(expandHomePath("/etc/hosts", "/home/alice")).toBe("/etc/hosts");
  });

  it("expands only known home-path environment variables", () => {
    expect(expandHomeVariable("CODEX_HOME", "~/.codex", "/home/alice")).toBe(
      NodePath.join("/home/alice", ".codex"),
    );
    expect(expandHomeVariable("CLAUDE_CONFIG_DIR", "~/.claude", "/home/alice")).toBe(
      NodePath.join("/home/alice", ".claude"),
    );
    expect(expandHomeVariable("GROK_HOME", "~/.grok", "/home/alice")).toBe(
      NodePath.join("/home/alice", ".grok"),
    );
    expect(expandHomeVariable("OTHER_VAR", "~/keep", "/home/alice")).toBe("~/keep");
  });
});
