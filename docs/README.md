# Hobotnica docs

## Using Hobotnica

Start with the **[User Guide & Index](./user/README.md)**. It explains how Hobotnica works, lists the supported providers, and indexes every feature guide, from [installing](./user/install.md) to the [CLI reference](./user/cli.md).

---

## Working on Hobotnica

Start with the [development runbook](./operations/00_development.md), the [contribution guide](../CONTRIBUTING.md), and the agent instructions in [AGENTS.md](../AGENTS.md). Repo-local agent skills live in [`.agents/skills`](../.agents/skills/).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting traps that the source alone does not explain. Each invariant has one owner doc; others link to it. Most code changes do not need an internal documentation update. Follow the [documentation rules](../AGENTS.md#documentation-hygiene) before adding anything.

### Editing path → Owner doc(s) & skill

Use the most specific row that matches. Links into `SECURITY.md` name the one section you need.

<!-- prettier-ignore -->
| Editing path | Owner doc(s) | Skill |
| --- | --- | --- |
| `packages/contracts/**` | [05 · Cockpit](./internals/05_cockpit.md), [16 · Perf budgets](./internals/16_performance-regressions.md) | [wire-contract-change](../.agents/skills/wire-contract-change/SKILL.md) |
| `apps/server/src/provider/**`, `packages/provider-*/**` | [03 · Providers](./internals/03_providers.md), [Security · Provider processes](../SECURITY.md#provider-processes) | [add-provider](../.agents/skills/add-provider/SKILL.md) |
| `packages/effect-acp/**`, `packages/effect-codex-app-server/**` | [03 · Providers](./internals/03_providers.md) | — |
| `apps/server/src/security/**` | [Security · Auth and loopback](../SECURITY.md#auth-and-loopback), [04 · Environment auth](./internals/04_environment-auth.md) | — |
| `apps/desktop/**` | [Security · Principals](../SECURITY.md#principals), [04 · Environment auth](./internals/04_environment-auth.md) | — |
| `apps/server/src/bridge/**` | [Security · Linux integrations](../SECURITY.md#personal-linux-workstation-integrations), [01 · Architecture](./internals/01_architecture.md) | — |
| `apps/cockpit/src/components/synaptic/**`, `apps/cockpit/src/state/**` | [11 · Cockpit views](./internals/11_cockpit-views.md), [05 · Cockpit](./internals/05_cockpit.md) | [cockpit-ui-change](../.agents/skills/cockpit-ui-change/SKILL.md) |
| `apps/cockpit/**` | [05 · Cockpit](./internals/05_cockpit.md), [16 · Perf budgets](./internals/16_performance-regressions.md) | [cockpit-ui-change](../.agents/skills/cockpit-ui-change/SKILL.md) |
| `apps/server/src/orchestration-v2/**` | [06 · Orchestration](./internals/06_orchestration.md), [01 · Architecture](./internals/01_architecture.md) | — |
| `apps/server/src/mcp/**` | [08 · MCP tools](./internals/08_mcp-tools.md), [Security · MCP boundaries](../SECURITY.md#mcp-boundaries) | [mcp-tool-change](../.agents/skills/mcp-tool-change/SKILL.md) |
| `apps/server/src/preview/**`, `apps/server/src/mcp/PreviewAutomationBroker.ts` | [12 · Preview automation](./internals/12_preview-automation.md), [Security · MCP file inputs](../SECURITY.md#local-mcp-file-inputs) | — |
| `apps/server/src/assets/**` | [Security · Signed assets](../SECURITY.md#signed-assets), [04 · Environment auth](./internals/04_environment-auth.md) | — |
| `apps/server/src/htmlRender/**`, `apps/server/src/secrets/**`, `apps/server/src/voice/**` | [Security · HTML capture](../SECURITY.md#headless-html-capture), [Security · Secret requests](../SECURITY.md#secret-requests), [Voice](./user/voice.md) | — |
| `apps/server/src/persistence/**` | [09 · Persistence](./internals/09_persistence-migrations.md) | — |
| `apps/server/src/workspace/**`, `apps/server/src/project/**` | [10 · Workspaces](./internals/10_workspaces-verification.md), [Security · Worktree mutations](../SECURITY.md#managed-worktree-mutations) | — |
| `apps/server/src/vcs/**`, `apps/server/src/git/**`, `apps/server/src/pullRequest/**`, `apps/server/src/issue/**`, `apps/server/src/sourceControl/**`, `packages/source-control-*/**` | [02 · Effect services](./internals/02_effect-services.md), [Security · MCP boundaries](../SECURITY.md#mcp-boundaries), [Source control](./user/source-control.md) | — |
| `apps/server/src/cli/**` | [07 · Restarts](./internals/07_server-updates.md), [CLI reference](./user/cli.md) | — |
| `apps/server/**` (everything else) | [02 · Effect services](./internals/02_effect-services.md), [01 · Architecture](./internals/01_architecture.md) | — |
| `packages/shared/**` | [02 · Effect services](./internals/02_effect-services.md), [05 · Cockpit](./internals/05_cockpit.md) | — |
| `oxlint-plugin-hobotnica/**` | [15 · Testing](./internals/15_testing.md) | — |
| `packaging/linux/**` | [Linux packaging](../packaging/linux/README.md), [07 · Restarts](./internals/07_server-updates.md) | — |
| `scripts/**`, `.github/**` | [17 · Scripts](./internals/17_scripts.md), [15 · Testing](./internals/15_testing.md), [Releasing](./operations/05_release.md) | [release](../.agents/skills/release/SKILL.md) |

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
- [11 · Cockpit views and spatial lenses](./internals/11_cockpit-views.md)
- [12 · Preview browser automation](./internals/12_preview-automation.md)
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
