# Hobotnica docs

## Using Hobotnica

New to Hobotnica? Start with the **[User Guide & Index](./user/README.md)** for how Hobotnica works, prerequisites, expectations, and the complete directory of feature guides.

### Essentials

- [Install Hobotnica](./user/install.md) · [FAQ](./user/faq.md)
- [Working with threads](./user/thread-sidebar.md) · [Messages and context](./user/composer.md) · [Permission modes](./user/permission-modes.md)
- [Source control (GitHub)](./user/source-control.md) · [Subagents and Fleet Rail](./user/subagents.md)
- [Settings and project overrides](./user/project-settings.md) · [Project config (`hobotnica.json`)](./user/hobotnica-json.md) · [Multi-repo projects](./user/multi-repo-projects.md)

### Cockpit & automation

- [Visual replies (HTML renders)](./user/html-renders.md) · [Text generation models](./user/text-generation.md)
- [Keybindings](./user/keybindings.md) · [Usage and quotas](./user/usage.md)

### Operations & integrations

- [Outside agents (MCP & `hobotnica thread`)](./user/outside-agents.md) · [Secrets](./user/secrets.md)
- [Linux background service, desktop shell & Hyprland](./user/background-service.md) · [CLI reference (`hobotnica`)](./user/cli.md)

### Providers

[Codex](./user/providers-codex.md) · [Claude](./user/providers-claude.md) · [Antigravity](./user/providers-antigravity.md) · [Grok Build](./user/providers-grok.md) · [ACP providers](./user/providers-acp.md)

---

## Working on Hobotnica

Start with the [development runbook](./operations/00_development.md) and [contribution guide](../CONTRIBUTING.md).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting traps that the source alone does not explain. Most code changes do not need an internal documentation update. Follow the [documentation rules](../AGENTS.md#documentation-hygiene) before adding anything.

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [02 · Effect services](./internals/02_effect-services.md)
- [03 · Providers](./internals/03_providers.md)
- [04 · Environment auth and isolation](./internals/04_environment-auth.md)
- [07 · Restarts and crash recovery](./internals/07_server-updates.md)
- [15 · Testing](./internals/15_testing.md)
- [16 · Performance regression checks](./internals/16_performance-regressions.md)
- [17 · Scripts](./internals/17_scripts.md)

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [01 · Dev container](./operations/01_devcontainer.md)
- [04 · Observability](./operations/04_observability.md)
- [Linux user service & Hyprland packaging](../packaging/linux/README.md)
