# Hobotnica docs

## Using Hobotnica

Start with the **[User Guide & Index](./user/README.md)**. It explains how Hobotnica works, lists the supported providers, and indexes every feature guide, from [installing](./user/install.md) to the [CLI reference](./user/cli.md).

---

## Working on Hobotnica

Start with the [development runbook](./operations/00_development.md), the [contribution guide](../CONTRIBUTING.md), and the agent instructions in [AGENTS.md](../AGENTS.md). Repo-local agent skills live in [`.agents/skills`](../.agents/skills/).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting traps that the source alone does not explain. Each invariant has one owner doc; others link to it. Most code changes do not need an internal documentation update. Follow the [documentation rules](../AGENTS.md#documentation-hygiene) before adding anything.

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [02 · Effect services](./internals/02_effect-services.md)
- [03 · Providers](./internals/03_providers.md)
- [04 · Environment auth and isolation](./internals/04_environment-auth.md)
- [05 · Cockpit](./internals/05_cockpit.md)
- [06 · Orchestration mechanics](./internals/06_orchestration.md)
- [07 · Restarts and crash recovery](./internals/07_server-updates.md)
- [08 · Authoring MCP tools](./internals/08_mcp-tools.md)
- [09 · Persistence and migrations](./internals/09_persistence-migrations.md)
- [10 · Workspaces and verification](./internals/10_workspaces-verification.md)
- [15 · Testing](./internals/15_testing.md)
- [16 · Performance regression checks](./internals/16_performance-regressions.md)
- [17 · Scripts](./internals/17_scripts.md)
- [Security model and threat boundaries](../SECURITY.md)

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [01 · Dev container](./operations/01_devcontainer.md)
- [04 · Observability](./operations/04_observability.md)
- [05 · Releasing Hobotnica](./operations/05_release.md)
- [Linux user service & Hyprland packaging](../packaging/linux/README.md)
