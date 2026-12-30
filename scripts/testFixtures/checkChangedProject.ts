// @effect-diagnostics nodeBuiltinImport:off - Writes a disposable on-disk project for subprocess tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const repoRoot = NodePath.join(import.meta.dirname, "..", "..");

export const EXAMPLE_SOURCE = "packages/example/space & (draft) %PATH% ! 研究.ts";

// A project the copied check-changed.ts treats as its repository. Its steps run a
// stub Vite+ that records each call in $RECORDS, exits 23 for $FAIL_STEP, applies
// $MUTATE, and for $HANG_STEP hangs with a descendant, writing both PIDs to $HANG_PIDS.
export function writeCheckChangedProject(root: string) {
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  const copy = (file: string) => NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8");
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    copy("scripts/check-changed.ts").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const file of [
    "scripts/check-changed-command.ts",
    "scripts/lib/check-changed-plan.ts",
    "scripts/lib/cockpitAllowedShared.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, copy(file));
  }
  write(".gitignore", "node_modules/\nrecords/\ncargo-records/\nstub-bin/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write(EXAMPLE_SOURCE, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (args[0] === 'test' && args[1] === 'list') {
      if (args.at(-2) !== '--json') throw new Error('Missing final --json output path');
      const entries = args.slice(3, -2).flatMap(dir =>
        fs.readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter(entry => entry.isFile() && /\\.test\\.[cm]?[jt]sx?$/.test(entry.name))
          .map(entry => ({ file: path.join(entry.parentPath, entry.name) }))
      );
      fs.writeFileSync(args.at(-1), JSON.stringify(entries));
    }
    const mutate = process.env.MUTATE ? JSON.parse(process.env.MUTATE) : undefined;
    if (mutate && args[0] === mutate.step) {
      if (mutate.action === 'create') fs.writeFileSync(mutate.path, 'created\\n');
      if (mutate.action === 'delete') fs.rmSync(mutate.path);
      if (mutate.action === 'rename') fs.renameSync(mutate.path, mutate.to);
      if (mutate.action === 'edit') fs.appendFileSync(mutate.path, '// edited\\n');
      if (mutate.action === 'chmod') fs.chmodSync(mutate.path, 0o755);
    }
    if (args[0] === process.env.HANG_STEP) {
      const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(process.env.HANG_PIDS, JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
      const failTest = args[0] === 'test' && args[1] === 'run' &&
        args.some(arg => arg.replaceAll('\\\\', '/').endsWith('/' + process.env.FAIL_TEST));
      process.exit(args[0] === process.env.FAIL_STEP || failTest ? 23 : 0);
    }
  `,
  );
  for (const name of ["effect", "@effect/platform-node", "@hobotnica/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(repoRoot, "scripts", "node_modules", name)),
      dest,
      "junction",
    );
  }
  return write;
}
