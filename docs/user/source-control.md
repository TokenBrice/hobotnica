# Source control (GitHub)

Hobotnica integrates with **GitHub** (`@hobotnica/source-control-github`) to clone repositories, track pull requests on threads, let agents inspect/create/merge PRs and issues, watch CI checks, and auto-settle threads when PRs merge.

## Connect GitHub

Install Git and authenticate on the machine running your Hobotnica server:

1. **GitHub CLI (recommended)**: Install [GitHub CLI](https://cli.github.com/) 2.81.0+ and run `gh auth login` (use `--hostname` for GitHub Enterprise).
2. **Environment variable**: Set `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise) in the server environment (or systemd unit drop-in).
3. **Server settings**: Save a token per host under `sourceControlHosts.github.tokens` in `userdata/settings.json`, for example `{"github.com": "<token>"}`. Open the file from **Settings → General → System**. A saved token takes precedence over every other credential.

Messages may still mention a **Hobotnica for GitHub** app sign-in or a **Source control & issues** settings page. This version has no screen for either, so use one of the methods above.

> Note: Git `push` and `clone` still require Git SSH or HTTPS credentials on the host, separate from GitHub API tokens.

## Add or clone a project

- **Cockpit**: Click **Add project** (or run **Add project** from the Command Palette, `Ctrl+E`) to register an existing local folder or clone a GitHub repository.
- **Outside agents**: Call `hobotnica_project_create` or `hobotnica_project_clone` over [`/mcp`](./outside-agents.md).

## Linked pull requests and PR popover

Hobotnica automatically links open GitHub PRs matching an unsettled thread's branch, and agents can explicitly link or unlink PRs via the `link_pull_request` / `unlink_pull_request` MCP tools.

- **Navigation Rail & Stream Header**: Linked PRs appear as status pills (open/passing, failing checks, merged, or closed). Click the **Pull Request Pill** in the stream header to open the **Pull Request Popover** with PR status, checks, and links.
- **Auto-settle on merge**: Enable **Auto-settle thread on PR merge** in **Settings → General → Projects** (`Ctrl+S`) so completed threads move to **Settled** automatically once their linked PR merges.
- **Older multi-repo projects**: A project that tracked several repositories in an older Hobotnica version still links PRs under each tracked repository.

## Agent PR tools and watching

Agents running inside a thread can read, open, update, comment on, review, and merge GitHub PRs and issues in the repository using your configured GitHub sign-in (refusing merges if the head commit moved since last read, and prompting for approval before running local Git push hooks below Full access—see [Permission modes](./permission-modes.md#git-push-hooks-below-full-access)).

- `pull_request_read` lists additions and deletions per file with `include: ["files"]`. With Full access, large diffs come back as a local `diff.patchFile` path. Storage cleanup removes patches after a day without reuse. Restricted threads receive inline pages. Follow `diff.nextCursor` for more pages in either case.
- For a shortened bot report, pass its `fullTextCursor` as `cursor` on the same PR. Follow `conversation.nextCursor` for the rest.
- If a merge returns `state: null`, GitHub accepted the action. Check the PR before trying again.
- **Watch / babysit a PR**: When an agent calls `watch_pull_request`, the server polls GitHub and wakes the thread on failed checks, passed required checks, new comments or reviews, merge conflicts, or merge/close. Updates steer into an active turn when the provider supports non-interrupting steering, and otherwise queue for the next turn.
- When a watch starts, both `watch_pull_request` and `pull_request_create` with `watch` return `checksState` when available, including for an existing PR. Follow `next` to act on passing or failing checks immediately or wait for pending checks. Checks that already passed will not trigger another wake.
- **No private pull requests**: `pull_request_create` refuses `private: true` before pushing anything, since GitHub has no private pull requests.
- Watched threads stay active and never auto-settle while a watch is active.
- Watching stops automatically on merge/close, manual stop, settle/archive, or repeated read failures. Subagents cannot watch PRs—the parent thread owns watches.

## Troubleshooting

- **Not authenticated**: The message names the credential GitHub refused. Replace a saved token in `userdata/settings.json` (**Settings → General → System**). If it names an app sign-in, run `gh auth login` or save a token instead. For an environment token, check `GH_TOKEN` in your systemd unit and restart the server. For a `gh` login, run `gh auth status` in the same shell environment as the server, then refresh.
- **GitHub verification fails**: Upgrade `gh` to 2.81.0+ or configure a token in `userdata/settings.json`.
- **Push fails**: Check Git SSH/HTTPS credentials separately from GitHub API auth.
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
