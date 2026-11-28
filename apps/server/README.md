# Hobotnica Server (`hobotnica`)

Event-sourced Node.js HTTP/WebSocket server, provider orchestration engine, MCP server, and `hobotnica` CLI.

The production build (`vp run --filter hobotnica build`) bundles the CLI entrypoint at `apps/server/dist/bin.mjs` alongside the static Cockpit UI at `apps/server/dist/client/`.

## Documentation

- [Project overview & Quickstart](../../README.md)
- [CLI reference (`hobotnica`)](../../docs/user/cli.md)
- [Linux user service, desktop shell & Hyprland packaging](../../packaging/linux/README.md)
- [Server Effect services & architecture](../../docs/internals/02_effect-services.md)
