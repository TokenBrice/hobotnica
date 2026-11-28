// @effect-diagnostics nodeBuiltinImport:off -- Exercises the local clean-break installer script in an isolated temp home.
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh", () => {
  const scriptPath = NodePath.resolve(import.meta.dirname, "install.sh");

  it("never downloads upstream releases or creates ~/.t3 and defaults to ~/.local/share/hobotnica", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hobotnica-install-"));
    try {
      const content = await NodeFSP.readFile(scriptPath, "utf8");
      expect(content).not.toContain("pingdotgg/t3code");
      expect(content).not.toContain("t3.codes");

      const result = NodeChildProcess.spawnSync("sh", [scriptPath], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
        },
        encoding: "utf8",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("remote binary downloads are disabled in Hobotnica");
      expect(result.stderr).toContain(NodePath.join(root, ".local", "share", "hobotnica"));
      await expect(NodeFSP.stat(NodePath.join(root, ".t3"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("explicitly refuses HOBOTNICA_HOME targeting ~/.t3", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hobotnica-install-refuse-"));
    try {
      const result = NodeChildProcess.spawnSync("sh", [scriptPath], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          HOBOTNICA_HOME: NodePath.join(root, ".t3", "userdata"),
        },
        encoding: "utf8",
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("refusing to use stock T3 Code home");
      await expect(NodeFSP.stat(NodePath.join(root, ".t3"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
