# Dev container

`.devcontainer/` provides a Linux development environment matching CI, with Node 26, `vp`, the GitHub CLI (`gh`), Rust, and GTK/WebKit2GTK/AppIndicator system dependencies installed and workspace dependencies prepared before you attach. Open the repo in VS Code ("Reopen in Container") or create a GitHub Codespace.

## What works

- `vp run dev` (open the printed launch URL through the forwarded cockpit port; in browser Codespaces, pass the forwarded origin via `HOBOTNICA_DEV_ALLOWED_ORIGINS` if rejected).
- Linux CI checks: `vp run check:changed`, focused `vp test run <files>`, `vp lint <files>`, package typechecks, `vp run build`, `vp run smoke:artifact`, and desktop shell checks (`vp run desktop:test`, `vp run desktop:clippy`, `vp run desktop:fmt:check`, `vp run desktop:build`).

## State and caching

`devcontainer.json` sets `HOBOTNICA_HOME=${containerWorkspaceFolder}/.hobotnica`, so direct CLI invocations (`node apps/server/dist/bin.mjs`, `hobotnica serve`, `hobotnica doctor`) write state under `.hobotnica/userdata`. `vp run dev` ignores that variable and keeps development state under `.hobotnica/dev/userdata`; pass `--home-dir` to choose another directory outside `~/.t3`. Named Docker volumes hold the pnpm store and root `node_modules` so container rebuilds stay fast and off slow host bind mounts. The host sees an empty `node_modules`; run tooling inside the container.

## Out of scope

- Linux `systemd --user` services and Hyprland compositor focus dispatch (`packaging/linux/`) require a real host session and are not active inside the container.

## Prebuilds

Codespaces prebuilds bake in `onCreateCommand` and `updateContentCommand` automatically. Note that prebuild snapshots exclude named caching volumes, so a prebuild-first workflow may prefer dropping the volume mounts. Outside Codespaces, push a prebuilt image with:

```bash
devcontainer build --workspace-folder . --push true --image-name <registry>/hobotnica-devcontainer:latest
```
