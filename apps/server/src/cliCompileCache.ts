// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assertNotStockT3HomeSync } from "@hobotnica/shared/devHome";

export function enableCliCompileCache(): void {
  try {
    const xdgCacheHome = process.env.XDG_CACHE_HOME;
    const cacheRoot =
      xdgCacheHome && NodePath.isAbsolute(xdgCacheHome)
        ? xdgCacheHome
        : // oxlint-disable-next-line hobotnica/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
          process.platform === "linux"
          ? NodePath.join(NodeOS.homedir(), ".cache")
          : NodeOS.tmpdir();
    if (!NodePath.isAbsolute(cacheRoot)) return;
    const directory = assertNotStockT3HomeSync(
      NodePath.join(cacheRoot, "hobotnica", "compile-cache"),
    );
    if (process.env.APPIMAGE) {
      // AppImage paths change each launch. Older shims cached anyway, filling Node's engine folders.
      for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && /^v\d/.test(entry.name)) {
          const entryPath = assertNotStockT3HomeSync(NodePath.join(directory, entry.name));
          NodeFS.rmSync(entryPath, { recursive: true, force: true });
        }
      }
      return;
    }
    NodeModule.enableCompileCache(directory);
  } catch {}
}
