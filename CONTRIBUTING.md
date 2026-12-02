# Contributing to Hobotnica

Thank you for your interest in contributing to Hobotnica. Bug fixes, performance improvements, Linux/Wayland integration fixes, and well-scoped enhancements are all welcome.

For larger changes or architectural proposals, open an issue first to align on design and scope before writing code.

## Development setup

1. Ensure you have **Node.js `26.13.1`** (see `engines.node` in [`package.json`](./package.json)) and **[Vite+ (`vp`)](https://viteplus.dev/guide/)** installed.
2. Install dependencies and start the development servers:

```bash
vp i
vp run dev
```

`vp run dev` runs the server on `13873` and the cockpit dev server on `5833` in single-origin proxy mode, storing dev state in `.hobotnica/dev` inside the repository. See [`docs/operations/00_development.md`](./docs/operations/00_development.md) for full setup details.

3. **Optional (`apps/desktop`):** If you are changing the Linux/Wayland Tauri v2 desktop shell, also install Rust with `rustup` (it picks up the toolchain pinned in [`rust-toolchain.toml`](./rust-toolchain.toml)) and the Linux GTK/WebKit2GTK development packages (`pkg-config`, `libdbus-1-dev`, `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`).

## Pull request guidelines

- **One problem per PR.** Keep each pull request focused on a single bug fix or feature, including any required updates across `packages/contracts`, `apps/server`, `apps/cockpit`, tests, and docs. Keep unrelated refactors in separate PRs.
- **Describe and prove the change.** Explain what changed, why, and how you verified it. Include before/after screenshots for UI changes (upload them to the PR description rather than committing them to the repository).
- **Conventional commit titles.** Use plain, descriptive titles such as `fix(cockpit): preserve draft text when switching threads` or `feat(server): add Hyprland Lua focus dispatch`.

## Verification

Before opening or updating a PR, run the branch checks:

```bash
vp run check:changed
```

When touching server bundling, cockpit UI, styles, or auth routes, also build and run the staged artifact smoke gate:

```bash
vp run build
TMPDIR=/tmp vp run smoke:artifact
```

When touching `apps/desktop`, also verify the Rust shell with `vp run desktop:test`, `vp run desktop:clippy`, and `vp run desktop:fmt:check` (run automatically by `vp run check:changed` for desktop edits, or run `vp run desktop:build` to build the release binary).

Focused tests can be run directly with `vp test run <files>` (use `--maxWorkers=4` for larger suites) and typechecking with `vp run typecheck`.

## Coding conventions

Read [`AGENTS.md`](./AGENTS.md) for full engineering conventions. Key invariants enforced by CI and tests:

- **`apps/server`**: Effect services using `Effect.fn("Service.operation")` with thin transport handlers, strict loopback-by-default networking, zero phone-home, and strict isolation from `~/.t3`.
- **`apps/cockpit`**: Zero Effect runtime imports (type-only `@hobotnica/*` imports, plus the pure `@hobotnica/shared/*` subpaths allowlisted in [`cockpitAllowedShared.ts`](./scripts/lib/cockpitAllowedShared.ts)), strict gzip budgets (`entryJsGz <= 175 KB`, `entryCssGz <= 15 KB`, lazy `@pierre/words <= 95 KB`), no `backdrop-filter`, no looping CSS animations, and no baked `VITE_HTTP_URL`/`VITE_WS_URL`.
- **Tests**: Prove bug fixes with a test at the lowest layer that reproduces the issue; use `TestClock` and deterministic async draining rather than sleeps or polling loops (see [`docs/internals/15_testing.md`](./docs/internals/15_testing.md)).

## Code of conduct

This project follows the [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md). Please review it before participating.

## License

Hobotnica is licensed under the [MIT License](./LICENSE). By contributing, you agree that your contributions will be licensed under the same MIT License.
