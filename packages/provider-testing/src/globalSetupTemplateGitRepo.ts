import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { TestProject } from "vite-plus/test/node";

export const GIT_TEMPLATE_ROOT_ENV = "HOBOTNICA_TEST_GIT_TEMPLATE_ROOT";
export const GIT_TEMPLATE_ROOT_PROVIDE_KEY = "hobotnicaGitTemplateRoot";

declare module "vite-plus/test" {
  export interface ProvidedContext {
    [GIT_TEMPLATE_ROOT_PROVIDE_KEY]: string;
  }
}

/**
 * Owns one per-run temporary directory for cached Git template repositories so Vitest's `forks`
 * worker shutdown (SIGTERM, which skips worker `process.on("exit")` hooks) never leaks templates.
 */
export default function setup(project: TestProject): () => void {
  const existing = process.env[GIT_TEMPLATE_ROOT_ENV];
  if (existing && NodeFS.existsSync(existing)) {
    project.provide(GIT_TEMPLATE_ROOT_PROVIDE_KEY, existing);
    return () => {};
  }
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hobotnica-git-templates-"));
  process.env[GIT_TEMPLATE_ROOT_ENV] = root;
  project.provide(GIT_TEMPLATE_ROOT_PROVIDE_KEY, root);
  return () => {
    if (process.env[GIT_TEMPLATE_ROOT_ENV] === root) {
      delete process.env[GIT_TEMPLATE_ROOT_ENV];
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  };
}
