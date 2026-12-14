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

The maintainers own GLM (`glm-acp-agent`, by registry agent id or local executable name) as a
first-party flavor of `packages/provider-acp-registry`, so existing `glm-acp` instances, threads,
and native sessions keep working. Inside that package its flavor code stays behind the one GLM
check (`glmFlavor.ts`); outside it, only the server's API key secret rule (`settingsSecrets.ts`)
and default instance discovery (`GlmAcpDiscovery.ts`) know about GLM. Every other registry or
local agent gets the spec-only behavior above. glm-acp-agent's own `accept_edits` and
`bypass_permissions` modes skip its workspace check or its permission requests, so the flavor owns
the `mode` option, keeps the agent in `default` for every runtime mode (also after a session load,
and again before a prompt when the agent switched modes itself), and makes Hobotnica's ACP client
policy the one enforcement point. A mode update the agent sends while that reset is in flight
outranks the reset's reply; the flavor resets once more, then refuses to prompt. It also refuses
when the agent reports a broader mode after plan entry or the other mode writes. GLM offers three runtime modes (`approval-required`,
`auto-accept-edits`, `full-access`): it has no reviewer for `auto`, so an `auto` thread runs as
Supervised and an inherited `auto` delegate steps down to `auto-accept-edits`.

GLM failures reuse the existing `OrchestrationV2ProviderFailureClass` literals: a new literal would
break `hobotnica update rollback` to a release that cannot decode it. Hobotnica never resends a
failed GLM prompt, because glm-acp-agent keeps the user message after an error and already retries
its HTTP calls; a transient 429 instead pauses the instance's next prompts through an in-memory
cooldown from `provider-core`'s `rateLimitCooldown`, never persisted state. A prompt the cooldown still
holds counts as never sent: a Stop, session close, or agent exit ends its turn without a
`session/prompt` or `session/cancel` frame. Only an ACP runtime that names its literal secrets
(`sensitiveValues`) writes agent stderr lines to the native log, each redacted before it is cut.

GLM connects to Hobotnica's MCP tools over HTTP (`mcpOverHttp`). When any session setup (new, load,
resume, or fork) fails with an MCP connection error, that session retries it on stdio and stays on
stdio for every later setup, including after a runtime restart. A replacement native session
(a forced new thread) tries HTTP again and keeps the old choice if it never commits. The runtime records the transport
only once a setup succeeds, so a failed fork or load never changes the active session's shell
fallback hint. An endpoint that hangs instead of refusing hits Hobotnica's 90-second session setup
timeout before glm-acp-agent's own 120-second MCP initialize timeout, so it fails rather than
falling back. glm-acp-agent drops an HTTP MCP response whose body stays idle for 30 seconds after
its headers, which is safe because `McpHttpServer` answers a single tool call as one buffered JSON
body with no early headers; its 120-second overall timeout is the same on stdio. GLM runs at most three delegated sessions at once
unless `maxConcurrentDelegatedSessions` says otherwise. Probes and text generation pass a scoped
temporary `ACP_GLM_SESSION_DIR` so they never write into the user's session store.

Default discovery seeds `glm-acp` at most once per state directory (`glm-acp-seeded.json` in
`stateDir`, written once a GLM instance exists or is seeded, never on a fresh install without the
executable), so a deleted instance is never recreated and
an id another provider owns is never taken. An existing GLM instance's `commandPath` is rewritten
only when it is empty, the bare name `glm-acp-agent`, or a path that is missing, not executable,
or inside stock `~/.t3` by its own or its real path. A `source: "registry"` instance is never
rewritten, and every user choice such as `enabled: false` is kept. A configured `commandPath` or
`agentId` decides whether an instance is GLM before its id or name, so a `glm-acp` row that runs
another agent is never repaired. The marker is created exclusively (`O_CREAT | O_EXCL`), so a
symlink at its path counts as present and is never written through. Seeding uses a `create`
mutation and a repair re-reads the row first, so neither overwrites a concurrent edit. Every local ACP spawn repeats that `~/.t3`
check on the resolved executable and its real path, because a launcher can link into `~/.t3`
after discovery.

Per-model option defaults (such as `thought_level`) come from discovery, never from a live session:
a session's active value updates a model's choices but keeps the stored `currentValue` while the
agent still offers it, including a report that arrives before the agent's version is known, and
discovery replaces a value only a live session reported, so such a model stays scheduled for
discovery. The probe-snapshot cache applies learned options before a live update, so a secondary
model's live level never becomes its cached default. The learned
options cache binding carries a format version, so a cache written before this rule is ignored.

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
