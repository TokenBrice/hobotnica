import { unsetInheritedGitRepositoryEnv } from "../gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line hobotnica/no-global-process-runtime -- Setup file for every package, the zero-Effect cockpit included, so it cannot import HostProcess.
for (const name of Object.keys(unsetInheritedGitRepositoryEnv(process.env, process.platform))) {
  delete process.env[name];
}
