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
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapterV2` adapters are only for non-ACP protocols.
- **Package boundaries.** Reusable provider packages live in `packages/provider-*` (such as
  `packages/provider-acp` and `packages/provider-acp-registry`). Server code imports only
  `@hobotnica/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation, are welcome.

A misleading permission guarantee in Hobotnica is a Hobotnica bug. Correct the shared behavior so
the capability and permission claims match what the protocol can enforce.

### Owned registry flavors

GLM (`glm-acp-agent`, matched by registry agent ID or executable name) is the sole maintainer-owned
flavor of `packages/provider-acp-registry`. All flavor logic stays behind
[`glmFlavor.ts`](../../packages/provider-acp-registry/src/server/glmFlavor.ts); outside that package,
only [`settingsSecrets.ts`](../../apps/server/src/settingsSecrets.ts) (API key secret) and
[`GlmAcpDiscovery.ts`](../../apps/server/src/provider/GlmAcpDiscovery.ts) (one-time seeding/repair)
know about GLM. Other registry and local agents remain strictly spec-only.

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
- **One-time seeding and safe repair.** `GlmAcpDiscovery.ts` seeds `glm-acp` at most once per state
  dir via `O_CREAT | O_EXCL` (`glm-acp-seeded.json`), preserving deletions, foreign IDs, registry
  rows, and `enabled: false`. Repair checks `commandPath`/`agentId` before row ID and re-reads
  before writing; every local ACP spawn rechecks resolved executables against `~/.t3`.
- **Discovery owns option defaults.** Per-model defaults (such as `thought_level`) come only from
  discovery, never a live session's active choice; the versioned probe-snapshot cache applies
  learned options before live updates.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, context
  handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in Hobotnica. Unoffered stored modes fall back to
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
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.

## Local quota display

The server projects a bounded, owner-checked subset of the local dashboard cache onto matching default instances in the config stream. The dashboard field is display-only. Keep it separate from provider usage limits in the registry, routing, quota enforcement and automatic recovery. The cockpit expires cached windows even while disconnected. See [local dashboard readings](../user/usage.md#local-dashboard-readings) for the supported allowances.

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

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) provides
model metadata and CLI compatibility policy. The manifest is validated and loaded locally, and its
metadata changes with Hobotnica releases. Explicit model refreshes still probe provider drivers.
Declare broken-version minimums in the manifest policy. Test catalog and adapter semantics with
synthetic model names.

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
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as `/tmp` symlinks); providers that compare
  canonical paths break if cwd handling disagrees.

## Deferred MCP discovery over ACP

The adapter selects MCP transport after ACP initialize. It prefers native ACP, then HTTP
when the flavor opts in and the agent advertises HTTP, then stdio. Deferral additionally
requires a certification entry for the resolved executable and the selected transport.

| ACP flavor or binary  | Native ACP | HTTP  | Stdio |
| --------------------- | ---------- | ----- | ----- |
| Antigravity           | false      | false | false |
| OpenCode              | false      | false | false |
| Gemini CLI            | false      | false | false |
| Grok Build            | false      | false | false |
| DeepSeek              | false      | false | false |
| GLM (`glm-acp-agent`) | false      | false | false |
| Generic ACP           | false      | false | false |

All rows are pending live certification (mock coverage pins wire behavior). A live smoke requires
an isolated checkout, provider home, and Hobotnica state: record executable, version, and transport,
and verify initial listing omits a deferred tool, `tool_search` triggers
`notifications/tools/list_changed` before the search result, the client relists its `inputSchema`,
and calls it in the same session. Recertify after provider upgrades; for DeepSeek, verify activation
stays isolated per session on a shared pooled process.
