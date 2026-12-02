# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

The registered drivers are `BUILT_IN_DRIVERS` in
[`builtInDrivers.ts`](../../apps/server/src/provider/builtInDrivers.ts): first-party Codex, Claude
Code, Antigravity, Grok, and DeepSeek drivers, plus the generic ACP registry and local command
driver (`packages/provider-acp`, `packages/provider-acp-registry`). Grok and DeepSeek use dedicated
ACP flavors. To add or rename a driver, follow the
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
  read-only access natively for research and review seats.
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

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

## Codex provider worker pilot

With `HOBOTNICA_PROVIDER_WORKER_PILOT=codex` on Linux, the Codex adapter, its app-server stdio,
and the managed token broker run in a worker inside a systemd user scope that outlives the server
([`provider/worker/`](../../apps/server/src/provider/worker/)).

- **Adopt or fence, never guess.** On startup [`Registry.ts`](../../apps/server/src/provider/worker/Registry.ts)
  adopts a leftover worker only when its record matches the current wire `protocolVersion` (3, in
  [`Identity.ts`](../../apps/server/src/provider/worker/Identity.ts)), its unit is live, its process
  start time matches, and the launch secret authenticates. Anything else is fenced. Bump
  `protocolVersion` for any incompatible change to the worker wire or journal.
- **Replay commits with projections.** [`Adoption.ts`](../../apps/server/src/provider/worker/Adoption.ts)
  rebuilds consumers before replay, and each journal cursor commits in the same SQLite transaction as
  its projection writes. A journal overflow fences the scope and interrupts the run.
- **Lost writes stay lost.** The worker's MCP proxy retries only idempotent reads and local
  idempotent tools; write claims are recorded before execution so a replay across restarts is
  denied. Trust rules: [Codex provider worker pilot safeguards](../../SECURITY.md#codex-provider-worker-pilot-safeguards).

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) provides
offline model metadata (Hobotnica enforces zero phone-home to remote manifest hosts). Declare
broken-version minimums in the manifest policy rather than as driver constants. Test catalog and
adapter semantics with synthetic model names so adding a model never requires duplicating config in
tests.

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

| ACP flavor or binary | Native ACP | HTTP  | Stdio |
| -------------------- | ---------- | ----- | ----- |
| Antigravity          | false      | false | false |
| OpenCode             | false      | false | false |
| Gemini CLI           | false      | false | false |
| Grok Build           | false      | false | false |
| DeepSeek             | false      | false | false |
| Generic ACP          | false      | false | false |

All rows are pending live certification. Mock-agent coverage establishes the wire behavior.
A live smoke needs an isolated working directory, provider home and Hobotnica state, plus
explicit authorization for any credentials and model usage. Record the executable, version,
and selected transport. Verify that the model's initial list omits a deferred read-only
tool, a search result identifies it, the wire sends `notifications/tools/list_changed`
before the search result, the client relists and receives its `inputSchema`, and the model
calls it in the same session. Certify only that executable and transport. Repeat after a
provider upgrade that changes the discovery path. For DeepSeek, test two independently authorized
sessions on one pooled process and confirm discovery activation stays within the requesting session.
