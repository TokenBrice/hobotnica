# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

The registered drivers are `BUILT_IN_DRIVERS` in
[`builtInDrivers.ts`](../../apps/server/src/provider/builtInDrivers.ts): first-party Codex, Claude
Code, Antigravity, Grok, and DeepSeek drivers, plus the generic ACP registry and local command
driver (`packages/provider-acp`, `packages/provider-acp-registry`). Grok and DeepSeek use dedicated
ACP flavors. GLM (`glm-acp-agent`) is a maintainer-owned ACP flavor inside the ACP registry driver
(see [Owned registry flavors](#owned-registry-flavors)). To add or rename a driver, follow the
[add-provider skill](../../.agents/skills/add-provider/SKILL.md);
[`builtInDrivers.docs.test.ts`](../../apps/server/src/provider/builtInDrivers.docs.test.ts) fails
until its user guide, secret fields, icon, and theme color exist.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly: no agent-id checks, vendor extensions, or driver-specific workarounds in the shared ACP
  adapter. If an agent deviates from or lacks part of the spec, let orchestration degrade through
  capabilities rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapterV2` adapters are only for non-ACP protocols.
- **Package boundaries.** Reusable provider packages live in `packages/provider-*` (such as
  `packages/provider-acp` and `packages/provider-acp-registry`). Server code imports only
  `@hobotnica/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions set no precedent.

Decline workarounds for agents that violate the ACP spec; ask the author to file an issue with the
agent's maintainer, with a minimal protocol transcript and the spec section. Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation, are welcome.

A misleading permission guarantee in Hobotnica is a Hobotnica bug: fix the shared behavior so its
claims match what the protocol can enforce.

### Owned registry flavors

GLM (`glm-acp-agent`, matched by registry agent ID or executable name) is the sole maintainer-owned
flavor of `packages/provider-acp-registry`. All flavor logic stays behind
[`glmFlavor.ts`](../../packages/provider-acp-registry/src/server/glmFlavor.ts). Outside that package,
[`GlmAcpDiscovery.ts`](../../apps/server/src/provider/GlmAcpDiscovery.ts) identifies the instance,
[`ProviderInstanceRegistryHydration.ts`](../../apps/server/src/provider/ProviderInstanceRegistryHydration.ts)
seeds and repairs it, [`settingsSecrets.ts`](../../apps/server/src/settingsSecrets.ts) names its key,
and [`DashboardUsageCache.ts`](../../apps/server/src/provider/DashboardUsageCache.ts) matches its
quota. Cockpit knows it only for identity and its settings card (`providerOptions.ts`,
`ProvidersTab.tsx`). Other registry and local agents remain strictly spec-only.

- **Single permission boundary.** `glmFlavor.ts` owns `mode` and keeps `glm-acp-agent` in `default`
  across start, load, and pre-prompt checks, refusing to prompt on a broader mode
  ([SECURITY.md](../../SECURITY.md#glm-acp-permissions)). No `auto`: an `auto` thread runs
  Supervised; an inherited `auto` delegate steps down to `auto-accept-edits`.
- **Rollback-safe failures and cooldowns.** Failures reuse existing
  `OrchestrationV2ProviderFailureClass` literals for `hobotnica update rollback`. Failed prompts are
  never resent; 429s trigger an in-memory `rateLimitCooldown` (Stop/close/exit during cooldown ends
  the turn unsent). Only runtimes declaring `sensitiveValues` write redacted stderr to native logs.
- **HTTP-first MCP with sticky stdio fallback.** Sessions try `mcpOverHttp` and fall back to stdio
  for that native session only on an MCP connection error (recorded on success; replacement sessions
  retry HTTP). Setup hangs hit Hobotnica's 90s timeout before the agent's 120s MCP init timeout.
  Delegated concurrency defaults to 3; probes/text-gen use a scoped `ACP_GLM_SESSION_DIR`.
- **One-time seeding and safe repair.** Hydration seeds `glm-acp` at most once per state
  dir via `O_CREAT | O_EXCL` (`glm-acp-seeded.json`), preserving deletions, foreign IDs, registry
  rows, and `enabled: false`. Repair checks `commandPath`/`agentId` before row ID and re-reads
  before writing; every local ACP spawn rechecks resolved executables against `~/.t3`.
- **Discovery owns option defaults.** Discovery replaces the per-model defaults (such as
  `thought_level`) in
  [`learnedModelOptions.ts`](../../packages/provider-acp-registry/src/server/learnedModelOptions.ts).
  A live session seeds a model discovery has not reported yet, then updates only its choices, never
  its recorded defaults. The store is trusted only for the agent version it was read from.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, context
  handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in Hobotnica. The one exception is Codex Full access,
  whose granular policy still asks before commands Codex deems dangerous: the adapter accepts those,
  except managed-network requests. Unoffered stored modes fall back to
  Supervised. Pass native approval and question option IDs through unchanged, and ensure every
  request can be declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Delegated capacity and read-only delegates are declarations.** An adapter sets
  `maxConcurrentDelegatedSessions` when it can run more (or fewer) delegated turns at once than
  one process per session allows, and `defaultReadOnlyForResearchDelegates` only when it enforces
  read-only access natively for research and review seats. A wave's shared-checkout warnings exempt only seats
  whose effective access (`resolvedWorkspaceAccess`) is read-only; a `research` or `review` role on
  a driver that cannot enforce it, such as GLM, still counts as a seat that can write.
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.

## Local quota display

The server projects a bounded, owner-checked subset of the local dashboard cache onto matching default instances in the config stream. The field is display-only: keep it out of the registry, routing, quota enforcement and automatic recovery. The cockpit expires cached windows even while disconnected. See [local dashboard readings](../user/usage.md#local-dashboard-readings) for the supported allowances.

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **Hobotnica MCP tools.** Inject the thread's authenticated MCP server so agents can reach
  Hobotnica tools, and keep turns working if that server is unreachable.

## Shared ACP processes

[`AcpSharedProcessPool.ts`](../../packages/provider-acp/src/server/AcpSharedProcessPool.ts) lets
several logical ACP sessions share one agent process. DeepSeek is its only user today.

- **The pool key is the trust boundary.** Command, arguments, neutral spawn directory, state home,
  instance-only environment, credentials generation, permission policy, and overlay hash all form
  the key, so sessions with different credentials or policies never share a process. Bump the
  sideband `compatibilityKey` whenever the FD 3 protocol or admission rules change.
- **Processes start outside any workspace.** A slot spawns in an owner-only neutral directory and
  each session supplies its own workspace and MCP bearer; thread credentials never enter the pooled
  environment. Trust rules: [DeepSeek ACP pools](../../SECURITY.md#deepseek-acp-pools).
- Proven by [`AcpSharedProcessPool.test.ts`](../../packages/provider-acp/src/server/AcpSharedProcessPool.test.ts)
  and [`AcpSharedProcessPool.integration.test.ts`](../../apps/server/src/provider/AcpSharedProcessPool.integration.test.ts).

## Generated protocol schemas

`packages/effect-acp` and `packages/effect-codex-app-server` keep generated schemas under
`src/_generated/`. Change the pinned upstream release in the package's `scripts/generate.ts`, then run
`vp run --filter <package> generate`; never edit the output. `effect-acp` emits both ACP v2 and v1
(`schema-v1.gen.ts`), because agents still negotiate v1. Only definitions Hobotnica references are
emitted, so add a name to that script before using a new one. `rg` skips these files (`.ignore`).

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) provides
model metadata and CLI compatibility policy, including broken-version minimums, and changes only with
Hobotnica releases. Explicit model refreshes still probe provider drivers. Test catalog and adapter
semantics with synthetic model names.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after Hobotnica's turn settles. Route subagent updates by subagent (not active run),
  request continuations when needed, and report pending background work so idle cleanup does not
  kill the session.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, pending requests, and background work lost with the process.
- **Provider retries.** `PROVIDER_RETRY_BUDGET_MS` bounds each stall. Codex counts it from the first
  retry notice of a streak, so repeated notices cannot extend it. Claude restarts it on every retry
  notice, and separately limits how long a request may go unanswered.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as `/tmp` symlinks); providers that compare
  canonical paths break if cwd handling disagrees.

## MCP discovery over ACP

The adapter selects MCP transport after ACP initialize. It prefers native ACP, then HTTP
when the flavor opts in and the agent advertises HTTP, then stdio. No ACP
agent is known to relist and call a tool that `tool_search` loads mid-session, so none uses the
relisting mode. Flavors list every tool unless they set `mcpToolExposure: "deferred-proxy"`, as
Grok, DeepSeek and GLM do: their list stays fixed and `tool_call` runs the rest
([Deferred listing](./08_mcp-tools.md#deferred-listing)). Leave it unset for an agent that defers or
trims tools itself, as Antigravity does. Turn items, result recovery and approval cards show the
tool that `tool_call` runs, not the proxy.
