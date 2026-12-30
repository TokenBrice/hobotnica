import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

import { sharedTestDefaults } from "./vitestDefaults.ts";

// Every worker of every project, the zero-Effect cockpit included, pays for what these files import.
it("loads the global setup files without importing any package", () => {
  const script = `
    import { registerHooks } from "node:module";
    const loaded = [];
    registerHooks({
      load(url, context, nextLoad) {
        if (!url.startsWith("node:")) loaded.push(url);
        return nextLoad(url, context);
      },
    });
    for (const url of ${JSON.stringify(sharedTestDefaults.setupFiles.map((file) => NodeURL.pathToFileURL(file).href))}) {
      await import(url);
    }
    process.stdout.write(JSON.stringify(loaded));
  `;
  const stdout = NodeChildProcess.execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { encoding: "utf8" },
  );

  const testingDir = new URL(".", import.meta.url).href;
  const srcDir = new URL("..", import.meta.url).href;
  const loaded = (JSON.parse(stdout) as ReadonlyArray<string>).map((url) =>
    url.replace(testingDir, "./").replace(srcDir, "../"),
  );
  expect(loaded).toEqual([
    "./longTempDir.ts",
    "./providerEnv.ts",
    "./gitEnv.ts",
    "../gitRepositoryEnv.ts",
  ]);
});
