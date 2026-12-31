# Changelog

All notable changes to Hobotnica are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.8] - 2026-12-31

Hobotnica 0.6.8 hardens the **Hobotnica <-> ClaudeVille portrait and telemetry bridge** for idle, restarted, and repo-specific **Chief of Staff (CoS)** threads, populates authoritative workspace `cwd` for non-worktree threads and native subagents, and renders crisp pixel-art ClaudeVille portraits inside **Tier 1 (Global CoS)** and **Tier 2 (Project CoS)** star cores in **Constellation (`Ctrl+1`)**.

> Upgrading from `v0.6.7` requires no SQLite schema migrations, wire-contract changes, or settings changes.

### Added

- **Constellation (`Ctrl+1`) Tier 1 & Tier 2 Chief of Staff star-core portraits (Canvas + SVG parity):** when ClaudeVille portraits are enabled and at least one CoS star is on screen, circularly clips pixel-crisp ClaudeVille agent busts (`ctx.imageSmoothingEnabled = false` on Canvas and `image-rendering: pixelated` with `<clipPath>` and `<image onError>` fallback on SVG) inside the Global CoS and Project CoS corona rings while keeping Tier 3+ regular Orchestrators on their repo favicons and falling back seamlessly to the 4-point compass star / repo favicons whenever ClaudeVille is disabled, loading, or errored.

### Fixed

- **Authoritative ClaudeVille portrait resolution & cache-key isolation (`?chiefOfStaffScope=` + `?project=`):** stops forwarding Hobotnica's internal `thread.activeProviderThreadId` (`provider-thread:...`) as `nativeSessionId` across all root-thread `AgentPortrait` callers (`ThreadCardParts`, `NavRail` collapsed spine and settled rows); introduces sanitized single-segment `project` slugs (`sanitizeProjectSlug` / `deriveProjectSlug`) and allowlists `chiefOfStaffScope` (`"project" | "global"`) + `project` across Cockpit `identityKey` (with opaque hashed `identityRevision` for provider-thread reattachment), `http.ts`, and `claudeVilleProtocol.ts` server `portraitCache` keys; resolves authoritative `chiefOfStaffScope`, `project` slug, and `nativeThreadRef.nativeId` server-side from `ProjectionStoreV2` / `ProjectStoreV2` by `threadId` (failing closed on store errors and isolating direct and nested provider-native subagents); and routes `/api/portrait*` GETs through Linux peer-UID-verified loopback requests (`SECURITY.md` updated).
- **Authoritative workspace `cwd` telemetry for non-worktree threads & native subagents:** caches `ProjectStore` `{ title, workspaceRoot, fetchedAtMs }` in `SubagentActivityHub` so non-worktree threads push `thread.worktreePath ?? project.workspaceRoot` instead of `cwd: null`, refreshes on project `adopt-folder` / rename / TTL expiry, propagates updated `cwd` and `projectName` to owned provider-native subagents as urgent bridge pushes, and wires `provider-session.{attached,updated}` into `ingestDomainEvent` as a provisional fallback.

## [0.6.7] - 2026-12-31

Hobotnica 0.6.7 introduces **Tri-Hue Executive Split** styling for incoming **Chief of Staff (CoS)** and inter-thread messages in the Cockpit Timeline and `QueueTray`, making Human, Global CoS, Project CoS, and generic agent messages immediately distinguishable while scrolling without adding any wire changes or entry CSS overhead.

> Upgrading from `v0.6.6` requires no SQLite schema migrations or settings changes.

### Added

- **Tri-Hue Executive Split for Timeline & `QueueTray` messages (EN + SR):** distinguishes incoming thread messages purely client-side via `threadsById` (with `archivedThreadsById` title fallback and self-continuation guards) across four clear visual tiers — **Human** (unchanged `2px` `--syn-cyan` left rail and `›` caret, pinned to cyan even in split pane 2), **Global Chief of Staff** (`3px` brushed champagne-gold `--cos-global` left rail `#e6c269` in Nightrunner / `#d8c78e` in Obsidian, cleanly distinct from `--status-needs-you` approval amber, warm obsidian surface tint, inline clickable `◆ GLOBAL · <title>` top pill, and `»` dispatch glyph), **Project Chief of Staff** (`2px` orchid-violet `--accent-brand` left rail, plum-slate tint, inline clickable `◈ CoS · <title>` top pill, and `▸` glyph), and **generic non-CoS agent / remote `linkedSender`** (muted steel-slate rail, `↳ FROM <title>` pill or non-clickable muted tag, and `▹` glyph).
- **Alpha-masked collapse fades, Shift+click jump pills & full mode parity:** folds `Copy` and downward-tooltipped timestamps cleanly into the CoS/agent top header row (eliminating the redundant bottom `[ FROM ... ]` footer), supports click to jump and `Shift+click` to open beside on sender pills and `QueueTray` tags, replaces surface-specific collapse overlays with `mask-image` alpha fades that match every tinted card seamlessly, preserves Focus, Split-pane (`<580px`), Overdrive, Obsidian, and `forced-colors` contrast parity, and adds full English + Serbian Cyrillic (`sr-Cyrl`) localization and WCAG 2.5.3 Label-in-Name accessible labels.

## [0.6.6] - 2026-12-31

Hobotnica 0.6.6 lets Chiefs of Staff cleanly retire merged Orchestrator worktrees whose only remaining references are finished shared-isolation subagent descendants, hardens worktree cleanup fencing and Git mutation gates, and eliminates a parallel-load race in `ThreadStop` tests.

> Upgrading from `v0.6.5` requires no SQLite schema migrations or settings changes.

### Fixed

- **CoS `hobotnica_worktree_cleanup` with finished shared-isolation subagent descendants:** allows active Chiefs of Staff to clean up idle, merged top-level Orchestrator worktrees when the only other threads referencing the checkout or branch are finished, non-busy shared-isolation subagent descendants (direct or nested via `relationshipToParent === "subagent"` hops), atomically locking caller, target, sharers, and intermediate lineage ancestors, verifying affirmative settled/idle parent task rows and lexical path overlap bounds, fencing target (`pending`) and sharers (`completed`) so retired sharers cannot be resumed, messaged, forked, or restored while remaining deletable, serializing settle-script starts (`withTurnStartReservation`), blocking `thread.metadata.update` from rebinding onto an overlapping pending cleanup checkout, rechecking processes, bindings, branch users, and caller authority immediately before final Git mutations, reclaiming deleted pending targets with fenced sharers in storage cleanup, and aligning `SECURITY.md`, `docs/internals/10_workspaces-verification.md`, and `docs/user/orchestration-playbook.md`.
- **Deterministic `ThreadStop` settlement test:** updates `apps/server/src/orchestration-v2/ThreadStop.test.ts` to await the parent task's persisted terminal `subagent.updated` event via `streamStoredEventsFrom` instead of racing the background `delegatedRecovery` subscriber after `worker.drain()`.

## [0.6.5] - 2026-12-31

Hobotnica 0.6.5 refines the expanded Cockpit sidebar for **Chief of Staff (CoS)** workspaces by segregating pinned CoS threads into a dedicated **`CHIEF OF STAFF`** section above **`SESSIONS`** and reclaiming full row width so repository names stay readable without truncation.

> Upgrading from `v0.6.4` requires no SQLite schema migrations or settings changes.

### Changed

- **Segregated `CHIEF OF STAFF` & `SESSIONS` sidebar sections (EN + SR):** renders a Nightrunner **`CHIEF OF STAFF`** (`ШЕФ КАБИНЕТА`) section header with a dual-hue cyan-to-violet left tick and count above pinned Chief of Staff threads, separated by an etched divider from **`SESSIONS`** (`СЕСИЈЕ`) below whenever CoS threads are visible; hides both section headers and the divider cleanly when no CoS threads exist (zero extra chrome for non-CoS users) and avoids empty orphaned `SESSIONS` headers when only CoS threads are shown.
- **Reclaimed repo-name horizontal space & Global CoS `◆ GLOBAL` micro-eyebrow:** removes redundant inline `[CoS]` and `[GLOBAL CoS]` pills from row 1 of cards inside the expanded `CHIEF OF STAFF` section (`+37 px` on Project CoS rows and `+82 px` on Global CoS rows so repository names such as `pharos-watch`, `claude-ville`, `hobotnica`, and long Global CoS project names stay untruncated alongside live status badges), while distinguishing Global CoS via a crisp cyan `◆ GLOBAL` (`◆ ГЛОБАЛНИ`) micro-eyebrow, dual-hue border, `--chief-lead` split-pane rail bar, and `.sr-only` accessible role labels.
- **Preserved grouped, collapsed, search & header clarity:** lifts Global CoS into the top `CHIEF OF STAFF` tier above project sectors in **Group by project** mode while retaining compact `[CoS]` markers on Project CoS rows pinned inside project sectors, routes remote active CoS search matches into the `CHIEF OF STAFF` tier above `SESSIONS`, preserves collapsed `44px` spine reticles, `SettledThreadRow`, `StreamHeader`, `Constellation`, and `CommandPalette` CoS badges intact, and updates `docs/user/thread-sidebar.md`.

## [0.6.4] - 2026-12-31

Hobotnica 0.6.4 hardens multi-tier **Chief of Staff (CoS)** orchestration based on live-session audits, fixing premature watch settlement across mid-mission addenda, nested watches, and awaited PR-watch monitors, enabling CoS-scoped worktree cleanup for launched Orchestrators, improving MCP ergonomics and post-compaction wake recovery without raising agent context budgets, and shortening Linux Antigravity runtime temp paths to prevent `AF_UNIX` socket-length failures.

> Upgrading from `v0.6.3` requires no SQLite schema migrations or settings changes.

### Added

- **CoS-scoped Orchestrator worktree cleanup (`hobotnica_worktree_cleanup`):** allows active Project and Global Chiefs of Staff (at Full access or Default with worktree capability) to clean up idle, non-deleted top-level Orchestrator worktrees they launched (`launchedByThreadId === callerId`, with no active or queued runs, live subagents, pending requests, outgoing `activeThreadWatches`, or `chiefOfStaffScope`), preserving all dirty/unmerged/branch-deletion and containment checks, with ordered lock acquisition (`withOrderedLocks`) preventing ABBA deadlocks against `thread.chief-of-staff.set`, demoted-launcher pending-fence recovery, post-persist branch-delete authority rechecks, and updated `SECURITY.md` boundaries.
- **Single-call CoS discovery & eager `hobotnica_thread_launch`:** adds optional top-level `globalChiefOfStaffThreadId` to `hobotnica_project_list`, batched omit-when-zero `activeWatchCount` and `activeLaunchedCount` fields to `hobotnica_thread_list`, makes `baseRef` optional on MCP `hobotnica_thread_launch` `{ type: "worktree" }` (falling back to the project's default worktree base ref), and loads `hobotnica_thread_launch` eagerly exclusively for Chief of Staff callers (refreshing `deferred-proxy` sessions on role promotion/demotion and stripping `alwaysLoad` for outside clients, adding `0 B` to ordinary thread context budgets).

### Fixed

- **Thread watch settlement across mid-mission addenda, nested watches & awaited PR monitors:** keeps outer watches open when a mid-mission addendum or unwatched watcher follow-up joins an in-flight conversation (`freshContext`-bounded) without falling back to earlier runs' replies on silent or failed turns; inherits active pre-existing outgoing watches on targets created or messaged within the same mission and open watch lifetime across 3-tier chains (`Global CoS -> Project CoS -> Orchestrator`); credits both grouped and ungrouped joint settlement wakes; and evaluates mission-scoped `pullRequestWatchTasks(target.pullRequests)` in `ThreadWatchReactor` (re-evaluating on `thread.pull-request-synced`, `thread.pull-request-link-updated`, and `thread.settled`) so `awaited: true` PR-watch monitors hold outer watches open while passive watches remain non-blocking.
- **Wake formatting, `hobotnica_thread_read` defaults & post-compaction notification body recovery:** defaults `hobotnica_thread_read` `maxCharsPerItem` to `20,000` when `itemId` is specified, omits `runLedger` and `waveRunLedgers` on `textOffset > 0` continuations, preserves multi-line Markdown on single-target watch wakes while reserving `threadId` + `itemId` (or `hobotnica_thread_wait` + `runId` for structured output) strictly within the `4,096`-byte UTF-8 wake cap, recovers post-compaction `notification` wake bodies directly in MCP `hobotnica_thread_read` via persisted `OrchestrationV2ConversationMessage` joins (with sibling wave-seat isolation and zero Cockpit wire/budget impact), aligns `mode: "queue"` next-guidance for Chiefs of Staff, and adds lean-context delegation guidance for persistent Project CoS threads.
- **Shortened Linux Antigravity runtime `TMPDIR`:** moves Linux Antigravity per-run temp directories to `/tmp/hbt-agy-<uid>-<10-hex>/t/r-XXXXXX` (~39 chars vs. ~85 chars) so Chromium and `effect-tsgo` UNIX domain sockets stay well below Linux's 108-byte `AF_UNIX` `SUN_LEN` limit, hashing resolved `stateDir` and case-sensitive `instanceId` and validating sticky parent, `0700` owner-only permissions, non-symlink, `~/.t3` exclusion, `noexec`, and `>= 2 GiB` free space via `statfs` before each launch (falling back safely to `stateRuntimeTemp` and sweeping legacy temp directories on startup).

## [0.6.3] - 2026-12-31

Hobotnica 0.6.3 introduces first-class **Chief of Staff (CoS)** threads (Global and per-project), durable asynchronous thread watches with `wakeGroup` batching, a full multi-tier command hierarchy across the Cockpit sidebar, collapsed spine, Constellation (`Ctrl+1`), Missions Strip, Timeline, and Command Palette (`Ctrl+K`), live watch wire projection, and live `chiefOfStaffScope` telemetry in the ClaudeVille bridge.

> Upgrading from `v0.6.2` automatically applies SQLite migration `020_ChiefOfStaffAndThreadWatches` on first start to add the durable `orchestration_v2_thread_watches` table and partial indexes for Chief of Staff scopes and `launchedByThreadId` provenance. Existing threads and settings require no manual changes.

### Added

- **Chief of Staff roles, provenance & scoped launches:** adds `chiefOfStaffScope` (`"project" | "global"`) and `launchedByThreadId` across contracts, SQLite projections, and `thread.chief-of-staff.set` with atomic single-holder uniqueness per project/global scope, automatic exemption from auto-settlement and older-settled shell trimming, CoS-scoped `hobotnica_thread_launch` and `hobotnica_thread_list` (`launchedByThreadId`, `chiefOfStaffOnly`) discovery, and role-framed Global and Project Chief of Staff instructions injected across every built-in provider driver.
- **Durable asynchronous thread watches & `ThreadWatchReactor`:** persists `watch: true` and `wakeGroup` watches on `hobotnica_thread_launch` and `hobotnica_thread_send` in `ThreadWatchStore`, evaluates new watches immediately, delivers mission-scoped settlement wakes (individual or batched per `wakeGroup`), forwards live question and human-approval/sign-in blocker wakes while cancelling stale queued blocker wakes once resolved, and streams live `activeThreadWatches` summaries on `OrchestrationV2ThreadShell` plus structured `wakeGroup` metadata on `thread_watch` notification sources without advancing replay cursors.
- **Elevated Sidebar, Collapsed Spine & Command Palette (`Ctrl+K`) CoS UX:** pins Chief of Staff threads into a distinct Nightrunner command tier with an etched divider, lifts `Global CoS` above project sectors in **Group by project** and retains it across project filters, differentiates Global (`GLOBAL CoS` / `G` dual cyan-violet) vs. Project (`CoS` violet) cards and `44px` collapsed spine reticles, adds interactive live-mission count pills (`LIVE` / `WATCHING` / `BLOCKED` / `FAILED`), provenance cues, bidirectional hover/focus lineage highlighting, one-click mission-lineage rail filtering, `Jump to Global/Project Chief of Staff` (`Shift+Enter` open beside), `This Thread` CoS role commands with two-step armed replacement confirmation, and `"cos"` / `"chief of staff"` / `"global"` palette search indexing.
- **Multi-tier Constellation (`Ctrl+1`) command graph:** stratifies Constellation into `Global CoS` -> `Project CoS` -> `Launched / Watched Orchestrators` -> orbiting `Subagents / Waves` with distinct Global and Project CoS star crowns, solid directed launch vectors, subtle dashed `Global CoS -> Project CoS` tier links that upgrade when actively watched, standalone cross-thread watch edges, bounded obstacle-aware routing with 100% Canvas and SVG parity across Stealth/Tactical/Overdrive/`forced-colors`, updated Cards view and legend, and Inspector `Launched by` / `Watched by` / active mission rosters.
- **CoS Missions Strip, `StreamHeader` pill & distinct `thread_watch` wakes:** adds a persistent `StreamHeader` CoS identity badge and live mission-count pill toggling a lazy collapsible `ChiefOfStaffMissionsStrip` above the Timeline (merging `launchedByThreadId` and `activeThreadWatches`, grouped by `wakeGroup` with nested-watch-aware settlement progress, click to open / `Shift+click` open beside), distinguishes Question (`--status-input`), Human Approval / Sign-in (`--status-needs-you` with exact `requestId`-matched **Review** targeting), and outcome-colored Settled `thread_watch` rows in Timeline and `QueueTray`, and renders individual titled jump chips for every thread in a multi-thread `wakeGroup`.
- **ClaudeVille live `chiefOfStaffScope` telemetry bridge:** carries optional `chiefOfStaffScope` on `SubagentTelemetryEntry`, wires `ProjectionStore` hydration into `SubagentActivityHub` for pre-restart threads, emits `chiefOfStaffScope: "project" | "global" | null` on `hobotnica-telemetry.v1` snapshot `agents[]` and delta `upserts[]` payloads, and triggers immediate `urgentBridge` pushes on `thread.chief-of-staff-updated` for both promoted and demoted holders.

### Fixed

- **Role confirmation, live stream & watch edge cases:** aligned inline CoS replacement Confirm/Cancel button heights, auto-cleared stale confirmations across filter/search/view transitions, surfaced explicit errors if a context-menu holder check races, prevented `LiveStreamBudget` and `cockpitStore` `pageChanges` from dropping or mis-ordering `sequence: 0` watch refreshes queued behind higher-sequence shells, excluded archived peers from Constellation watch edges, and updated `docs/user/thread-sidebar.md`, `docs/user/orchestration-playbook.md`, and `docs/internals/08_mcp-tools.md` with full English and Serbian (`sr-Cyrl`) localization parity.

## [0.6.2] - 2026-12-30

Hobotnica 0.6.2 is a comprehensive Voice-to-Text release delivering real-time streaming dictation directly inside the Cockpit composer, opt-in dual-pass offline finalization with a local WhisperLiveKit GPU wrapper, non-blocking raw-then-swap transcript cleanup, a path-safe compiled dictionary with automatic provider/model/roster recognition hints, and end-to-end audio capture, protocol, and UX hardening verified across five adversarial review rounds.

> Upgrading from `v0.6.1` requires no SQLite schema migrations. The default local speech-to-text model for new installations changes to `large-v3-turbo`, while existing sparse `settings.json` files with Voice Mode configured automatically retain their previous Voxtral default. Persisted voice settings containing retired or invalid values fall back per-field instead of resetting the settings file.

### Added

- **Live streaming dictation in Composer (in-app and CLI):** streams live speech-to-text partials directly at the caret/selection inside the composer with subtle tentative-text styling (`.hud-composer-tok-voice-partial`), span-tracked `[liveStart, liveEnd]` boundaries that preserve surrounding user edits, and full support for both in-app recording and `hobotnica voice` CLI sessions (`start`, `stop`, `toggle`, `cancel`, plus `--language`/`-l` and `--device-id`).
- **Binary `/v1/listen` WhisperLiveKit streaming & opt-in dual-pass finalization:** auto-detects WhisperLiveKit endpoints to stream 16 kHz PCM over Deepgram-compatible `/v1/listen` while retaining hardened OpenAI `/v1/realtime` (with 16→24 kHz upsampling) and vLLM realtime support; adds **Settings -> Voice -> Offline final pass** (`voice.local.finalPass`) to run a full-recording high-accuracy pass immediately on stop while keeping live streaming responsive; and adds `packaging/linux/hobotnica-wlk-server.py`, a local WhisperLiveKit wrapper with true offline `faster-whisper` (`beam_size=5`) finalization, silence tuning (`--min-silence-ms`), sensitive log scrubbing, and upload/admission caps.
- **Non-blocking raw-then-swap transcript cleanup:** inserts the raw dictionary-corrected transcript immediately so users can edit or send right away while optional cleanup runs in the background, swapping automatically when untouched, offering a non-destructive **Use cleaned transcript** action that preserves surrounding edits, supporting reversible **Use raw transcript** / **Use cleaned transcript** switching and **Skip cleanup**, and speeding up cleanup via dedicated low-temperature HTTP drivers and low-effort, no-thinking Claude CLI defaults guarded against dropped flags, paths, or negations.
- **Path-safe compiled dictionary & dynamic provider/model/roster hints:** compiles personal and `hobotnica.json` `voiceDictionary` rules once per recording into a linear-time, idempotent trie that protects flags, file paths, URLs, dotted identifiers, and kebab-case compounds; adds `promptOnly` entries, inline editing, and collision warnings in **Settings -> Voice -> Dictionary**; and automatically feeds enabled provider names, visible non-legacy model spoken names, and team roster keywords into both Whisper recognition prompts and cleanup `<context_hints>` as low-priority prompt-only hints without auto-rewriting ordinary prose.
- **Voice diagnostics, microphone testing, recording cues & observability:** adds capability-gated **Test microphone** (`mode: "test_mic"`, live 24-bar level meter, works with Voice Mode off), `/v1/models` matching and audio-free `/v1/realtime` readiness checks in **Test connection**, 10 Hz live CLI level meters, silence/clipping/15-second countdown/limit-reached cues, a quick `Auto`/`EN`/`FR` language toggle chip next to the composer mic button, dynamic Voice shortcut status in **Settings -> Keybindings**, Serbian localization parity, voice settlement Effect metrics/telemetry, and a local WER/punctuation/latency/VRAM benchmark harness (`apps/server/scripts/voice-bench.ts`).

### Security

- **Hardened loopback voice transport & recipient-bound cleanup consent:** routes voice HTTP and WebSocket traffic through a direct loopback `undici` dispatcher that bypasses environment proxies (`HTTP_PROXY`/`NODE_USE_ENV_PROXY`), rejects port `:0`, extends `noPhoneHome.test.ts` to scan `ws://`/`wss://` URLs and `.py` files, strips sensitive WebSocket `context` queries and decoder context from `hobotnica-wlk-server.py` logs, keeps draft context out of speech-to-text prompts, and binds transcript-cleanup consent strictly to the selected provider instance, model, and backing endpoint.

### Fixed

- **PipeWire capture, microphone discovery & overlapping CLI sessions:** disables `pw-record` stdout buffering (`stdbuf -o0`), uses high-quality resampling (`--quality 10`), computes 50 ms full-window RMS/peak levels with a 3-second startup watchdog and sanitized stderr capture on failure, keeps physical PipeWire microphones reporting `monitor_source: ""` in `pactl -f json`, pins CLI captures to their initiating Cockpit window across workspace switches and reconnects (holding up to 8 undelivered finals for 5 minutes), preserves insertion order across overlapping captures (up to 2 finalizing at once), caches Composer layout measurements, guards IME composition and queued sends against active-run changes (`queuedRunId`), handles French elision and apostrophe/hyphen splits cleanly, and closes cancellation, undo, probe-socket, and `test_mic` teardown races.

## [0.6.1] - 2026-12-30

Hobotnica 0.6.1 is a comprehensive security, reliability, correctness, simplification, and performance release produced from a full 20-scope, multi-model cross-audit across the server, orchestration engine, provider drivers, GitHub source control, MCP surface, Cockpit UI, desktop shell, and CI/release pipeline. It resolves over 175 verified defects, eliminates all static runtime import cycles, decomposes 40 large production monoliths behind clean seams, retires ~11,000 net lines of dormant plumbing, and cuts MCP `tools/list` wire payloads by 76%.

> Upgrading from `v0.6.0` requires no SQLite schema migrations. Saved ACP Registry provider rows carrying a local `commandPath` are automatically migrated to `source: "local"` on startup, existing `settings.json` and `sessions.json` files containing retired keys continue decoding cleanly, and deleting a parent thread now cascades stop requests to active local app-owned delegated children (while keeping child threads readable). Re-run the Linux user-service installer if you use `systemd --user` or `hobotnica-desktop` so the `0.6.1` desktop binary and hardened launcher scripts match.

### Security

- **Hardened MCP, Plan-mode & provider permission boundaries:** `McpToolAccess.writesWithCapability` now refuses all nine external forge/issue mutation tools (`pull_request_{create,update,respond,review,merge}`, `ci_rerun`, `create_issue`, `comment_on_issue`, `set_issue_state`) in `plan` mode during both discovery and invocation (keeping reads and `link_*`/`unlink_*` available); `html_render` now uses `reportsAsCaller` for read-only parity; Codex and ACP MCP elicitations no longer auto-accept third-party servers in `auto-accept-edits` or fill unseen JSON Schema defaults; Claude `launchArgs` permission flags are clamped against runtime ceilings; and `CodexTextGeneration` fails closed after one retry when `codex mcp list` fails.
- **Hardened loopback, auth, browser & zero-phone-home gates:** closed `/mcp` and `/ws` loopback bypasses, added HTML CSP `form-action` hardening, simplified the redundant 18-scope local auth model to authenticated local owner vs. unauthenticated (preserving `sessions.json` quarantine and tolerant decoding of legacy scope fields), upgraded `noPhoneHome.test.ts` from a denylist to an explicit 32-host allowlist, and added both a 2 GiB global confirmed-removal LRU download quota and link-local cloud metadata IP blocking (`169.254.0.0/16`, `fe80::/10`, `::ffff:169.254.*`, including redirects/routes) in `ServerBrowser`.
- **Release & CI supply-chain safety:** removed `push: tags` from `.github/workflows/release.yml` so publishing runs solely via `workflow_dispatch` with Desktop CI history verification (`decideDesktop`), enforced `queue: max` concurrency and `set -euo pipefail` in release workflows, and checked out trusted verifier scripts from `main`.

### Changed

- **Cleaner orchestration, deletion, retention & degraded-mode semantics:** deleting a parent thread cascades `delegated-tasks.stop` to running local app-owned children; `ProjectionMaintenance` purges receipts of purged deleted threads and batch-prunes receipts older than 7 days (`deletedReceiptCount`); `hobotnica update` retains the last 3 migration/diagnostic backups (identified by an updater marker) and prunes unreferenced unstamped baselines strictly after release readiness; `UsageLimitRecoveryWorker` gives up visibly after 5 failed attempts; queued runs targeting a removed custom provider instance fail visibly with reselection guidance (while disabled instances stay held); `ClaudeVilleBridge` logs unsafe token permissions and disables only the optional bridge instead of crashing server boot; and `GitHubPullRequestProvider` implements `forgetChangeRequestReads` inside `makeChecksRevalidator` so turn-end refreshes preserve conditional HTTP validators without flipping check verdicts.
- **Cockpit UX & operator safety:** stopping an active app-owned child with an unknown `activeRunId` refreshes the child shell once and requires explicit confirmation (dismissible with `Escape`) before sending thread-wide `forceStopThread` without mutating the parent first; unmodified `Tab` in Composer completes slash-command text without executing; Command Palette `GATE` counts only live operator-targeted actions; Voice transcript-cleanup consent disables text-click toggling; `SecretRequestCard` shows the destination hostname and full URL title on **Open setup**; Cockpit respects `defaultThreadEnvMode` from `hobotnica.json`; and `AppStatusBanner`, `HtmlRenderFrame`, `TeamsSettingsTab`, and `AddProjectModal` surface explicit retry, navigation, conflict, and close-error recovery controls.
- **Architecture & monolith decomposition:** eliminated the last static runtime import cycle (`EventStore <-> OrchestrationEventStore`, plus `cockpitStore <-> voiceBridge` and six type-only cycles) with a permanent `scripts/no-runtime-cycles.test.ts` CI gate, unified 28 competing authority families, resolved 10 structural layer violations, burned `hobotnica/no-broad-shell-selector` production exclusions down from 14 to 0, and decomposed 40 large production monoliths (`orchestrationV2.ts`, `markdownText.ts`, `ws.ts`, `Orchestrator.ts`, `projection/*`, `McpHttpServer.ts`, `ServerBrowser*`, `App.tsx`, `Timeline.tsx`, `MarkdownContent.tsx`, `NeedsYouTray.tsx`, `Composer.tsx`, `CouncilCompare.tsx`, `ConstellationField.tsx`, `AttentionTriageView.tsx`, `AddProjectModal.tsx`, and provider runtimes) behind narrow facades.

### Performance

- **Leaner MCP & client wire payloads:** stripped unbudgeted `outputSchema` from MCP `tools/list` (−76% / −172 KB full list, −52 KB deferred first list) with new `toolListWireBytes` ceilings in `agentContextBudget.json`, and stripped unread server-only collections (`nodes`, `checkpointScopes`, `contextHandoffs`, `contextTransfers`) from Cockpit client wire snapshots and streams while keeping internal server projections intact.
- **Faster lint, tests & code search:** added root `.ignore` (−6 MiB / −127k lines of generated and fixture search noise), doubled `oxlint-plugin-hobotnica` speed with `denyWarnings: true`, flipped server Vitest to default-`parallel` via `isolatedServerTests.json` (retiring the empty `serial` project), deduplicated `transferBudgetV2`, quieted replay harness default logs, coalesced 3 large Codex replay transcripts (−480 KB), and added observation-only `@pierre/highlights` reporting to `check:cockpit-budgets`.

### Fixed

- **Shared, provider & adapter reliability:** eliminated `markdownText.ts` ReDoS/stack-overflow vectors and module-global `definitions` state; hardened `shell`, `mcpApp`, `terminalOutput`, `hostClassification`, and `privateFile`; fixed Codex sparse/all-null quota frame overwrites and late prior-turn completion keying; fixed Grok/GLM/ACP/Antigravity/Claude session, cancellation, and steering edge cases; preserved `SubagentActivityHub` inferred wave burst boundaries across uncached project lookups; restored `VcsStatusBroadcaster` turn-end branch-guard checks; and fixed 18 stale Settings breadcrumbs in server/provider error messages.
- **Orchestration, Cockpit & packaging reliability:** scoped wave stops and `task_cancel` ownership checks under parent-before-child locks; excluded worktree-fenced threads from automatic usage-limit recovery; kept `DrainService`, `EventSink`, `serverSettings`, and `storageCleanup` atomic across restarts and concurrent edits; fixed Cockpit Escape arbitration, store leak-guard exemptions, `CouncilCompare`, `ConstellationField`, `AttentionTriageView`, and Latin Extended-A (`ČčĆćĐđŠšŽž`) glyphs in `inter-var-latin.woff2`; hardened Linux launcher, worktree setup, and devcontainer scripts; and wired the orphaned Claude prior-turn fork replay transcript into `ThreadFork.integration.test.ts`.

### Removed

- **Dormant pipelines & T3-era shims:** retired the offline provider update/maintenance pipeline (`maintenanceResolver`, `ProviderLatestVersions`, `ClaudeMaintenance`, and `versionAdvisory`/`updateState`/`enableProviderUpdateChecks` wire fields, retaining legacy `CodexInstallation`/`AntigravityInstallation` managed-dir removers one more release), the dormant `VcsStatusBroadcaster` status-streaming surface and HEAD watcher, the multi-environment hub in `lib/usageLimits.ts`, unused multi-forge hooks (`servesHost`, `repositoryNameFromRemoteUrl`, `overviewThreads`), dead `markdownText.ts` / `searchThread` render options, unused linked-client MCP caller fields (preserving thread-side `linkOrigin` fencing), dormant T3-era wire/settings/bridge/`v1.boardNotes`/`dev-runner` shims, empty `scripts/knip-production-baseline.json` ratchet machinery, `bench_*.ndjson` transcripts, and duplicate `assets/brand/hobotnica-logo.svg`.

## [0.6.0] - 2026-12-27

Hobotnica 0.6.0 is a major five-wave reliability, agent-effectiveness, performance, and platform release integrating selected upstream improvements across the orchestration engine, SQLite storage, every built-in provider, GitHub pull requests, browser/HTML previews, Cockpit UI, and the Effect `4.2.2` runtime—alongside role-based GPT-6.3 Astra context windows.

> Upgrading from `v0.5.5` automatically applies SQLite migrations `018_EventAndSessionIndexes` and `019_LiveWindowIndexes` on first start. Idle kept worktrees now automatically prune unused `node_modules` by default, ACP providers enable the `tool_search`/`tool_call` proxy by default, and legacy RTF/ODF/EPUB/notebook document extractors have been removed. Re-run the Linux user-service installer if you use `systemd --user` or `hobotnica-desktop` so the `0.6.0` desktop binary matches.

### Added

- **GPT-6.3 Astra role-based context windows:** orchestrators receive 750,000 usable tokens and Hobotnica delegates receive 500,000 usable tokens (accounting for Codex's 5% reserve, preserving explicit `delegatedContextWindow` overrides, and reloading threads when switching into or out of Astra 6.3).
- **Codex `0.180.0` effort-on-load & opt-in background compaction:** reasoning effort is applied explicitly across start, resume, and fork; **Settings → Providers & Auth → Connections → Codex** adds an opt-in **Background compaction** toggle (off by default, targeting 85% of the context window on Codex `0.163.0+` when no custom `model_auto_compact_token_limit` is configured).
- **ACP `tool_search` + `tool_call` proxy on by default & streaming command output:** Grok, DeepSeek, and GLM / ACP Registry providers now load deferred Hobotnica tools on demand instead of injecting full schemas on every turn, and ACP command executions stream live output deltas incrementally.
- **Large GitHub PR diff ergonomics:** oversized PR diffs now present both a compact `+/-` numstat summary and expiring temporary patch files on disk (with inline fallback), plus cross-worktree PR creation and automatic worktree handoff resume (`resumeRunId`).
- **Cockpit instant thread switching & navigation conveniences:** warm-cache LRU restoration (`warmRootCache`) reopens recently visited roots immediately while locking stale approval, question, secret, queue, triage, palette, and paused-task actions until live sync completes; added clickable source-thread links on messages, launches, and notices, upward-scroll earlier-history prefetch, and double-click inline-code selection.
- **New lint & verification guards:** added `hobotnica/no-broad-shell-selector` plus four reliability/hygiene lint rules (`no-unbounded-retry`, `require-error-cause`, `prefer-redacted-config`, `no-mock-soup-in-tests`), compact `check:changed` diagnostics, format-on-request, and deleted-source test selection.

### Performance

- **SQLite throughput, indexing & paced maintenance:** batched WAL checkpoints (4,000 frames or 30 seconds), added 16 MiB reader caches and cancelled-read skipping, paced incremental vacuum in adaptive 4–64-page batches that release the writer lock between passes and pause under WAL pressure, added Migrations 018 and 019 with targeted `INDEXED BY` query-plan guards, switched event IDs to time-ordered UUIDv7, capped concurrent agent history reads with a 2-permit semaphore, and filtered six background reactors to only their relevant events.
- **Faster startup, handoffs & GitHub refreshes:** deferred shared Linux systemd scope setup behind the synchronous leftover-agent barrier, enabled ACP CLI module compile caching, bounded provider-switch/fork/retry history reads with paginated queries, shared a 1-second MCP discovery deadline, separated GitHub REST and GraphQL rate-limit reserves with non-blocking invalidation, split lean PR check refreshes from detail reads, and reused verified commit SHAs across permission checks.
- **Leaner Cockpit rendering & search:** narrowed `NavRail`, `StreamHeader`, `ChatPane`, `NeedsYouTray`, `Composer`, `Timeline`, and `DelegationWaveCard` selectors (`navSelectors`, `useFleetChildShells`), skipped Markdown parsing on plain-text/CRLF Find-in-Thread queries, scoped Find highlight styles to the active match, and kept all Cockpit gzip budgets well under ceiling (`141.8 KB` entry JS, `11.9 KB` entry CSS) with a pure-ASCII server bundle.

### Changed

- **Effect `4.1.5 → 4.2.2` runtime upgrade:** upgraded `effect`, `@effect/platform-node*`, `@effect/vitest`, and generator packages, retiring `patches/effect@4.1.5.patch` and trimming `@effect/platform-node-shared` to `layerWithSpawn` plus unref'd-child pipe release.
- **Conversation-first handoffs & leaner MCP responses:** provider handoffs prioritize user instructions and conversation over verbose tool output (tail-capping command output to 2,000 characters), agent MCP thread/project reads return compact payloads (preserving full fields for outside clients), and strict schema validation rejects unknown `target` keys and malformed inputs cleanly.
- **Idle worktree disk hygiene & Codex account monitoring:** kept idle worktrees automatically prune unused `node_modules` directories safely while checking for live processes; isolated Codex quota refreshes from full probes and replaced periodic healthy-account polling with `fs.watch` login monitoring.
- **Composer & diff UX hardening:** blocked key-repeat sends and rapid double-taps, surfaced visible "Needs your input" markers on background tasks, upgraded `UnifiedDiffView` for multi-file and new/deleted Codex diffs, and strengthened secret redaction in quoted excerpts.

### Fixed

- **Process, Linux & SQLite reliability:** eliminated child-process unread-pipe FD leaks (including unref'd children on both `exit` and `lost`), restored Playwright Chromium disable-features flags, reliably stopped launched agent scopes at Linux shutdown, held keep-awake for awaited background tasks and native subagents, replaced dead SQLite writers with replayed PRAGMAs, poisoned transactions on `SQLITE_FULL` auto-rollback, preserved rollback errors, and rejected relative `XDG_CACHE_HOME`/`XDG_RUNTIME_DIR` paths.
- **Orchestration & delegation resilience:** retried transient Stop ownership reads, kept process-bound silent work past the 4-hour idle cap, isolated undecodable thread rows during startup recovery, reopened unread delegated steers across live completion and restarts without stranding siblings, ignored rolled-back `/clear` boundaries in both context selection and delegated timelines, let Stop overtake held steers, freed title-worker slots for turn starts, fixed `committedProviderThread` identity across handoff delivery, and populated schema-defaulted provider-thread/session fields consistently.
- **Claude, Codex & ACP/Antigravity adapters:** preserved queued steers (and attachments) across Claude resume cursors, tracked late steers and commands moved to background in any frame order, classified backgrounded MCP calls as background tasks, scoped the 10-minute retry silence watchdog to root frames only, and kept background agents reporting after API errors; hardened Codex app-server frame parsing, non-blocking resume gates, deferred background-compaction reloads while background work is live, guarded full vs. limits-only probe account-revision races, and invalidated retired accounts when a watched Codex home disappears; settled pending `effect-acp` extension requests on scope close, serialized ACP cancel with prompts, kept interrupted tool IDs filtered across turns, merged `deliveredInstructions` compaction clears inside `EventSink` transactions, sniffed image MIME types by bytes with a 30 MiB Antigravity media cap, and guarded Antigravity workspace resumes and tool-only stalls.
- **MCP, PR cache & browser/HTML previews:** scoped `task_cancel` queued-followup sweeps by explicit `delegatedTaskId` under the child lock, refused worktree handoffs without a calling run before checkout, bound attachment `clientRequestId` retries to content, prevented checks-first PR cache races from displacing newer detail reads, formatted `html_preview` console messages and thrown values, detected signed/slash-separated viewport heights in HTML renders, preserved short preview download extensions, and aborted `preview_act` typing with partial `"Sent n of m"` progress on focus loss or mid-typing dialogs.

### Removed

- **Legacy document extractors:** removed unused RTF, ODF, EPUB, and Jupyter notebook attachment extractors.
- **Retired patch:** deleted `patches/effect@4.1.5.patch` (superseded by Effect `4.2.2`).

## [0.5.5] - 2026-12-26

Hobotnica 0.5.5 prevents long-running tools and streaming commands from falsely reading as flatlined across Fleet, Wave, and Triage views, and surfaces per-provider delegated concurrency limits in MCP orchestration so agents do not unnecessarily self-throttle waves.

> Upgrading from `v0.5.4` requires no SQLite schema migrations or configuration changes.

### Added

- **Per-provider delegated concurrency in `orchestrator_capabilities`:** each eligible provider entry now reports its effective delegated concurrency limit as `maxConcurrent` (omitted for disabled or adapter-less instances), giving orchestrators direct visibility into provider capacity (for example 32 for Codex, Claude, Antigravity, and Grok; 128 for DeepSeek; 3 for GLM).

### Changed

- **Clearer `delegate_wave.maxParallel` guidance:** documented `maxParallel` in the advertised `delegate_wave` schema so agents omit it by default to run all seats (or the roster default) and let per-provider admission limits queue excess, while tightening neighboring `delegate_wave` field descriptions to stay within all tool-list context budgets.

### Fixed

- **No premature flatlines during long tool runs:** `sessionEventPump` now taps throttled `command_output.delta` updates into `SubagentActivityHub`, which tracks concurrent active tools per seat and preserves `tool_running` state while tools remain active. Cockpit consolidates seat wait classification in `seatWaitState.ts` across Fleet Rail, Wave Cards, Live Child Inspector, Attention Triage, Command Palette, and Synaptic views—explaining silence from background tasks, thread waits, and active subagents, granting active foreground tools a 15-minute quiet budget (vs. 5 minutes for unexplained silence), and never flatlining admission-queued or non-running seats.

## [0.5.4] - 2026-12-22

Hobotnica 0.5.4 is a comprehensive reliability, security, performance, usability, and simplification release produced from a full 15-scope, 5-model cross-audit of the codebase. It closes high-impact orchestration, provider, browser, and MCP isolation defects, overhauls Council report parsing and Cockpit bundle/render performance, sharpens agent tool discovery and cross-provider parity, and removes over 4,600 net production lines of dead and duplicated code while driving the production Knip baseline to zero.

> Upgrading from `v0.5.3` requires no SQLite schema migrations or configuration changes. Re-run the Linux user-service installer if you use `systemd --user` or `hobotnica-desktop` so `OOMPolicy=continue` and the rebuilt desktop binary take effect. Legacy pre-`v0.2.9` verify-gate cleanup has been retired; if your home still contains old `verify-tmp/` or `verify-runs/` folders, you may remove them manually.

### Security

- **Complete sibling-wave isolation:** hoisted sibling-seat exclusion into shared `threadAccess.readThread` and `McpToolAccess.writesThreads` (before mode checks so higher-mode siblings return `thread_not_found`), filtered sibling seats and sibling forks out of `hobotnica_thread_search` and dispatcher timeline `subagent` / wave-notice reads, and enforced the same boundary in PR and issue tools.
- **Hardened local boundaries and secrets:** required live write access for `preview_snapshot({ save: true })`, added a 16 MiB body cap on `/mcp`, blocked `stateDir/providers` credentials (such as `acp_token.json`) in `serverInternalPaths` while keeping Antigravity `brain/` media servable, added a strictly read-only `O_NOFOLLOW` owner-token reader with `~/.t3` symlink checks for `hobotnica open` and `focus`, fixed `LoopbackGuard` so explicit `HOBOTNICA_ALLOW_NON_LOOPBACK=1` opt-in accepts only bound/local interface IP literals on `Host` and `Origin` (keeping `/mcp` and `/api/cockpit/focus` loopback-only), and ensured Antigravity, Grok, and ACP Registry redact configured secrets of any length from crash stderr and prompt/auth errors.
- **Exact worktree cleanup proofs:** `hobotnica_worktree_cleanup` (`TaskFolders.cleanupMerged`) now verifies non-ancestor squash/cherry-pick/parent-branch landings with an exact `git merge-tree --write-tree` no-op check (`.gitattributes` neutralized) so whitespace deltas and reverted landings are kept, refuses nested `.git` clones/worktrees and unknown ignored files (such as `.env`), and clears only known generated setup/dependency artifacts.
- **Safe Triage batching and approval hygiene:** restricted cross-root `IDENTICAL` Triage batches to provider-verified complete commands with execution context (preventing summarized/truncated prompts from batching together), enforced `isSafeInlineApproval` on Triage keyboard shortcuts, and stabilized `NeedsYouTray` button slots, secret drafts, and full-command expansion.

### Changed

- **Council Matrix & Observatory overhaul:** replaced split parsing with a unified cached parser (`councilReport.ts`) that preserves structured `[P0–P3]` findings with metadata bullets as single topics instead of splitting them into `"Location"`/`"Evidence"` rows, distinguishes preview-only (`resultPreview`) and >256 KiB truncated reports (`resultTruncated`) from complete reports with a hydration retry button, fixes Observatory's low-signal collapse toggle and narrow header layout, and deduplicates shared Council views (`CouncilEvidence.tsx`).
- **Agent MCP usability & provider parity:** upgraded `tool_search` with synonyms, stemming, stopword filtering, prototype-safe lookups, and multi-tool exact-name priority; hid 9 thread-only Forge PR/CI tools from outside clients; added `textOffset` to `hobotnica_queue`, 32 KiB page bounds to PR comment reads, and fast failure on self-`hobotnica_thread_wait`; surfaced dedicated `launchFailureReason` values on unlaunched wave seats; added DeepSeek `promptFailure` / `usage_limit` classification and 15-minute silence watchdogs across DeepSeek, Grok, and ACP Registry; routed background Claude subagent permission/elicitation requests to their launching settled turn; and made the Claude managed-MCP passive probe fail closed.
- **Cockpit daily-flow and menu ergonomics:** expanded completed file-edit rows now lazily fetch diffs via `orchestration.getTurnItem` (`UnifiedDiffView`), `parseMarkdownLinkTarget` resolves canonical `hobotnica-thread://v1|v2/...` and hosted links, `escapeLayers.ts` unifies Escape/IME arbitration so Escape disarms `>stop wave` before closing Command Palette, Composer loads project slash commands via `refreshProviders({ cwd })`, `TimelineFindBar` searches reasoning and tool outputs, and shared `OverflowMenuButton` menus stay live-synced, unmount-safe, keyboard-toggleable, and immune to background streaming auto-scroll.
- **Tooling & DevEx:** `scripts/setup-worktree.ts` falls back to checkout-local `vp` and symlinks `.env.local`; `scripts/check-changed.ts` runs CLI/driver/link docs parity on server-only edits; read-only CLI commands (`open`, `focus`, `voice`, `doctor`) no longer create directories, chmod `stateDir`, or probe TCP ports; `globalSetupAcpAgents.ts` caches compiled ACP test bundles (250 ms → 7 ms); `05_release.md` recovery preserves the Desktop CI gate; and `oxlint-plugin-hobotnica` tightens shebang and per-test `TestClock` checks.

### Performance

- **Cockpit bundle budgets & rendering:** split the signed-in workspace chunk (`App`) out of the entry bundle with explicit `workspaceJsGz` (35 KB) and `workspaceCssGz` (3 KB) budgets (bringing Entry JS from **169.2 KB → 138.7 KB** and Entry CSS from **13.8 KB → 11.8 KB** gzip, zero warnings), added incremental streaming Markdown block splitting (`markdownBlocks.ts`), indexed Council `TopicAligner` (100-seat build **130 ms → ~10 ms warm**) and debounced raw-column scroll writes, stopped active thread upserts from cloning `archivedThreadsById` and text deltas from invalidating fleet/topbar selectors, lazy-mounted off-screen `HtmlRenderFrame` iframes, and fixed `draftsSlice` scroll LRU ordering.
- **Wire, SQLite, server, bridge & desktop hot paths:** added structural `workspaceSnapshots` delta diffing, seeded `RunLedger` snapshots to eliminate immediate post-snapshot resends, aligned SQLite partial indexes in `EffectOutbox`/`recoveryReads` (cutting 40k-run in-flight count from **2.93 ms → 0.012 ms**), batched `DatabaseStorage.reclaim` to 256 pages/tx, narrowed turn-start projection reads and released `withWorkspaceLease` during shared-worktree provider startup, eliminated idle 500 ms/1 s trace spans and dropped-span `v8.getHeapStatistics()` calls, reused a pooled `undici.Client` in `ClaudeVilleBridge` without abort-listener leaks, stopped `hobotnica-desktop` from polling `local-control.sock` every 2 s while preserving pending deep links across recovery, switched Claude transcript resume checks to bounded tail reads, and eliminated 16 MiB/process unconsumed `rawNotifications` buffers in `effect-acp`.

### Fixed

- **Orchestration & storage resilience:** `SubagentActivityHub` now resubscribes and reconciles state instead of dying silently on `EventSink` buffer overflow; transient queued-run start errors retry with backoff instead of permanently failing runs or aborting `delegatedRecovery`; zero-event stops and thread deletes commit cancellation receipts atomically; planned restarts preserve crash-chain caps; `OrchestrationEventStore` scopes `promptSequence` anchors by `stream_id`; and historical failed outbox rows no longer permanently pin deleted-thread worktrees.
- **Provider & runtime reliability:** eliminated Codex's 1,000-yield `awaitRegisteredTurn` spin inside `turnTerminalizationPermit`, closed the Claude `steerTurn` vs `finalizeActiveTurn` race, made `ProviderInstanceRegistry.rebuild` uninterruptible, fixed ACP `steerWithPrompt` hangs and `waiting` carryover subagents, serialized atomic Antigravity `settings.json` writes, preserved last-good settings on malformed `settings.json` reloads, detached verified non-service servers in `hobotnica update activate`/`rollback`, exited cleanly on post-activation startup failures, isolated HTML-render Chrome under `AgentScope` + `OOMPolicy=continue`, added idle profile retirement (preserving session cookies) and deadline propagation to preview tabs, fixed `AcpMcpStdioBridge` 300 s undici timeout and interrupted `DELETE` cleanup, fixed `CockpitRpcClient` socket replacement & reconnect backoff, fixed `AddProjectModal` clone-stream leaks, and fixed GitHub PR watch review-thread fingerprints, App-to-personal REST fallback, partial review-thread reads, rate-limit backoff scoping, and `VcsStatusBroadcaster` poller cleanup.

### Removed

- **Dead code & single-driver simplification (−4,617 net production LOC, Knip baseline 8 → 0):** removed unused `third-party-licenses` generator and SPDX templates, ACP `clientTerminals`, preview human-control / `PreviewAgentActivity` scaffolding, `legacyVerificationRefs` / verify-gate cleanup, `checkoutPullRequest` and `publishRepository`, `providerInstallation` and offline-stubbed `AntigravityInstallation` download paths, dead Electron `bootstrap`/`launcherWatch` (`--bootstrap-fd`) and `socketFrameParts`, `ProviderAdapterDriver`, deferred-MCP certification stubs, 6 unused Claude SDK control methods, unreachable `NavRail` non-compact header, and `knip-schemas.ts`; collapsed `GitWorkflowService`/`VcsDriverRegistry`/`VcsDriver` onto `GitVcsDriver` (retaining full `refuseOtherVcs` guards); unified `runTransition.ts`, `gitHubFailures.ts`, `highlightedCode.ts`, and 146 repeated Serbian i18n keys.

## [0.5.3] - 2026-12-22

Hobotnica 0.5.3 delivers pull request watch updates mid-turn instead of queuing them behind long active runs whenever the provider supports non-interrupting steering, coalesces and prunes queued PR wakes, and tightens Cockpit queue and cancelled-notice presentation.

> Upgrading from `v0.5.2` requires no SQLite schema migrations or configuration changes.

### Changed

- **Mid-turn and deferred pull request watch steering:** `thread.pull-request-watch.sync` now steers all PR watch updates into an active turn when the live provider session supports non-interrupting steering (`supportsActiveSteering && activeSteeringInterruptsTools !== true`, such as Antigravity, Claude, Codex, and Grok), while keeping non-steering and interrupting-steering providers (such as DeepSeek and generic ACP/GLM) safely queued without restarting turns. Updates arriving while a run is `preparing` or `starting` park (`steerWhenReadyRunId`) and promote once the turn is `running`, respecting `/compact`, Stop, drain holds, and per-PR ordering.
- **Queued PR wake coalescing and eager pruning:** consecutive queued PR watch updates coalesce into a single bounded turn (preserving per-section staleness stamps and singular/ended closings), and watch/unlink/link/head-SHA updates eagerly cancel or trim obsolete queued wakes (including pre-delivery revalidation right before `steerTurn`).
- **Cockpit queue tray and cancelled notification presentation:** `QueueTray` displays concise PR notice summaries (`displayWorkNotice`) with full prompt text on hover and hides server-rejected reorder, edit, steer, and idle Start buttons on automatic notice rows; `CommandRow` labels cancelled notifications with a muted `cancelled` tag.

### Fixed

- **Steered notification fallback and recovery:** extended `ProviderEventIngestor` (`steer.updated`), `ProviderRuntimeRecoveryService` (unclaimed outbox steers and Claude unread pending steers across restarts), `recoveryReads` (`unread-steers`), `requeueUnreadSteers`, `failQueuedRunStart`, and command projections (`core.ts` / `canonicalRecords.ts`) so steered `"notification"` turn items recover cleanly across declines, turn completions, Stops, and restarts while staying aligned across timeline, bounded-window, and shell counts.

## [0.5.2] - 2026-12-21

Hobotnica 0.5.2 adopts Claude Opus 5.6 and Claude Sonnet 5.6 as the default/current Claude lineup and extends configurable delegated concurrency (`maxConcurrentDelegatedSessions`) to Claude, Antigravity, and Grok.

> Upgrading from `v0.5.1` requires no SQLite schema migrations or configuration changes.

### Added

- **Claude Opus 5.6 & Sonnet 5.6 support:** added `claude-opus-5-6` and `claude-sonnet-5-6` (`releasedAt` `2026-12-21`, requiring Claude Code `>=2.1.354`) with `medium` default effort, `ultracode` / `ultrathink`, 1M context window, and `fastMode` on Opus 5.6; promoted `claude-opus-5-6` as the default Claude chat model and moved bare `opus`/`sonnet` aliases to 5.6 while moving `claude-opus-5-5` and `claude-sonnet-5-5` to legacy.
- **Configurable Claude, Antigravity, and Grok delegated concurrency:** added `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) to Claude, Antigravity, and Grok provider settings and adapters, documented in `docs/user/providers-claude.md`, `docs/user/providers-antigravity.md`, and `docs/user/providers-grok.md`. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.

### Changed

- **Version-safe Claude default fallback & cross-provider delegation default:** `resolveClaudeModelsForVersion` falls back `isDefault` to the newest supported Opus predecessor (such as `claude-opus-5-5`) when the installed Claude Code CLI is older than `2.1.354`, and cross-provider delegation without an explicit model now prefers the target provider's `isDefault` model over its first listed entry.

## [0.5.1] - 2026-12-19

Hobotnica 0.5.1 surfaces admission-waiting delegated seats as `QUEUED`, adds configurable Codex delegated concurrency, adopts Gemini Helium for Antigravity, and fixes unprobed Antigravity model options and effort selectors.

> Upgrading from `v0.5.0` requires no SQLite schema migrations or configuration changes.

### Added

- **Queued admission-waiting seats:** added optional `awaitingAdmission` to `SubagentTelemetryEntry` and `OrchestrationV2SubagentSummary`, surfacing admission-waiting delegated seats as **QUEUED** (`У_РЕДУ` in `sr-Cyrl`) across `AgentRow`, `Composer`, `DelegationWaveCard`, `FleetRail`, `StreamHeader`, `paletteModes`, `SynapseExecutionStage`, `SynapticWaveGraph`, and `triageBlastRadius`.
- **Configurable Codex delegated concurrency:** added `maxConcurrentDelegatedSessions` (`1`–`64`, default `32`) to `CodexSettings` and `CodexAdapterV2`, documented in `docs/user/providers-codex.md`. Excess seats wait durably in the outbox and show as **QUEUED** until a slot opens.
- **Gemini Helium & updated Antigravity lineup:** added `gemini-helium` (`releasedAt` `2026-12-18`) to the bundled Antigravity manifest, marked `gemini-4-hydrogen`, `gemini-4-argon`, and `gemini-3.8-flash*` legacy, removed the stale `gemini-3.8-flash-high` chat default, propagated/cleared catalog new badges in `classifyCatalogModels`, and added `Helium` to `SERBIAN_MODEL_WORDS`.

### Fixed

- **Unprobed Antigravity model options:** cleared the stale `reasoningEffort` fallback in `DEFAULT_DESCRIPTORS_BY_PROVIDER.gemini` so unprobed Antigravity models do not send an option Antigravity ACP skips or rejects in rosters, and kept unobserved Antigravity models at `capabilities: null` (preserving empty `optionDescriptors` only for models probed with no thinking option) so delegation allows `thought_level` before an explicit refresh.
- **Antigravity `thought_level` fallbacks for unobserved models:** added `agy 1.6.0`-matching `thought_level` capability profiles (`low`/`medium`/`high` for `gemini-4-carbon`, `low`/`medium`/`high`/`xhigh` for `gemini-4-neon`, `gemini-helium`, and `gemini-4-hydrogen`, none for orchestrators) to `model-manifest.json`, and applied `ModelCatalog.fillCatalogCapabilities` in `ProviderRegistry` after merging cached probes so unobserved models show their effort selector immediately on boot and session start without overriding live-probed capabilities.

## [0.5.0] - 2026-12-17

Hobotnica 0.5.0 (previously misnumbered and tagged as `v0.4.10`) is a comprehensive polish, hardening, performance, and security release covering the server, orchestration engine, provider adapters, MCP tooling, Cockpit, desktop shell, and Linux packaging, alongside safer Markdown video/audio handling in WebKitGTK.

> Upgrading from `v0.4.9` requires no SQLite schema migrations or configuration changes. On first start, extended activity search runs a one-time, metadata-gated background backfill to normalize apostrophes in indexed turn items. Re-run the Linux user-service installer if you use `systemd --user` or `hobotnica-desktop` so the desktop binary and launcher wrappers match `0.5.0`.

### Security

- **Preview upload confinement (`preview_act`):** below Full access, preview uploads require regular, single-link files inside the caller's checkout (excluding other managed worktrees). Every mode rejects server-internal and stock `~/.t3` paths and enforces single-link checks; Playwright receives bytes read from validated descriptors (< 50 MiB total), and external preview hosts cannot receive uploads.
- **Linux loopback session peer verification & launcher hardening:** on Linux (unless `HOBOTNICA_ALLOW_NON_LOOPBACK=1` or running on WSL2), `POST /api/auth/session` verifies that the inbound loopback TCP peer shares the server's UID before consuming a launch nonce or owner token, streaming `/proc/net/tcp` and `/proc/net/tcp6` with a 4 KiB per-row cap (removing the 4 MiB whole-table limit). `hobotnica-open.sh` passes launch URLs over stdin when rewriting thread fragments in Node, PowerShell nonce launches stream scripts over stdin before `unref`, and `hobotnica.sh` matches `hobotnica-open.sh`'s dual-home, fail-closed `~/.t3` guard.
- **Fail-closed MCP push-hook consent:** when a thread's provider adapter does not display Hobotnica approval cards, `McpClientInput` returns `unavailable` (leaving push hooks off) instead of trusting self-asserted client replies or trapping callers in a retry loop; unsolicited replayed accepts stay `unconfirmed`.
- **Stricter CSP, proxy blocklist, and markup audit:** added `img-src 'self' data: blob:` to the Cockpit SPA CSP and `media-src 'none'` to rendered HTML CSP; blocked `fec0::/10` and `::ffff:0:0:0/96` in the HTML-render SOCKS proxy; required literal `sandbox` on every Cockpit `<iframe>` and pinned the 7 existing `dangerouslySetInnerHTML` sinks in `cssAudit.test.ts`.

### Added

- **Multi-wave worktree cleanup (`hobotnica_worktree_cleanup`):** added optional `waveIds` (1–20 waves, deduplicated by child thread and reusing per-child cleanup receipts) while staying within `agentContextBudget.json`.
- **Compact launch receipt opt-in:** added optional `compactReceipt` on launch RPCs so Cockpit avoids serializing unused full thread projections on launch and replay while keeping full receipts for older clients.
- **WebKitGTK media opt-in (`HOBOTNICA_WEBKIT_MEDIA`):** `hobotnica-desktop` disables WebKitGTK media playback by default (`set_enable_media(false)`) to avoid `SIGABRT` crashes when optional GStreamer plugins are absent; set `HOBOTNICA_WEBKIT_MEDIA` to opt back in.

### Changed

- **Markdown video and audio rendered as file chips:** finalized local video and audio references render as clickable file-open chips (revealing in the file manager when supported, else opening in the preferred editor) without mounting `<video>`/`<audio>` or counting against the 32-image mint cap; `markdown-media` URL minting and sniffing are restricted to raster images.
- **MCP orchestration ergonomics:** `task_status` compact wave pages (`detail !== true`) now return as many rows as fit the wave-page byte budget (up to 100) with clearer `detail` vs `seatIndex` hints; `hobotnica_thread_wait` fails fast when a thread targets itself without `untilDelegatedWorkSettled: true`; `delegate_wave` removes its unconditional `idempotentHint: true` and recommends a stable retry key; `hobotnica_thread_search` documents literal-term matching (including `OR`); `hobotnica_project_launch` describes configured workspace defaults; delegation instructions allow checking `orchestrator_capabilities` for `worktreeSetup`.
- **Settings, provider, and voice guards:** built-in provider enablement requires loaded settings, uses `create` for absent instances, and passes `expectedDriver` on Cockpit `upsert` calls (verified under the server write semaphore); GLM cards validate executable/registry-agent identity even without a saved API key; global provider toggles reflect machine settings separately from project-enabled availability; failover pickers choose unused candidates and disable colliding effort options (including Default); dirty-draft guards aggregate across every explicit-save Settings form; Settings and Neural Grid share contract-aligned roster ID/slug/name length validation (plus 90-day auto-settle validation); voice shortcuts require confirmation before capturing typing/navigation or composer keys.
- **Metadata contrast & entry CSS headroom:** lifted quiet metadata and report ink contrast in Nightrunner (`2.68:1` → `5.97:1`) and Obsidian (`2.64:1` → `5.51:1`) and trimmed unused/duplicate entry CSS utilities and tokens (`13,865 B` → `13,793 B` gzip).

### Performance

- **Persistence, search, and projection reads:** added metadata-first cold opens with budgeted hydration, capped message hydration batches at 1 MiB / 256 rows, switched Markdown label scanning to linear time, replaced repeated position lookups with a single prefix count plus batched `ROW_NUMBER` calculation, switched pending operator-action discovery to SQL-filtered candidate queries with event-driven refresh, filtered inactive thread statuses before shell hydration (hydrating full shells only for `usage_limit`-ambiguous rows), and eliminated historical turn/message/request scans in `sendToThread`, `interruptThread`, attachment sends, and `hobotnica_pending_request`.
- **Assets, sessions, MCP, and ACP:** eliminated redundant Base64 round-trips via canonical validation, streamed SHA-256 revisions in 64 KiB chunks, skipped Antigravity history/artifact scans for ordinary Markdown batches, removed redundant sync attachment `stat` probes, filtered unrelated shared-session snapshots before encoding with cached byte sizes, switched Claude wake replay to a drain cursor with single compaction, narrowed exact MCP tool searches to activate only the exact permitted match, and capped ACP outstanding writes (64 MiB / 4,096 messages) with a 30 s stall deadline and shared 750 ms launch-lookup caching.
- **Cockpit & desktop:** coalesced streaming Markdown at 80 ms (deferring unfinished fence highlighting and settling Mermaid after 250 ms, flushing immediately on completion), unsubscribed loaded `LocalMediaEmbed` instances from Zustand while preserving reconnect recovery, suppressed hidden Settings portrait and quota polling, skipped unchanged child scans in Fleet selectors, and debounced/flushed desktop zoom writes off the GTK main thread.

### Fixed

- **Orchestration, delegation, and waves:** preserved manual holds across drain recovery; serialized attachment validation, commit, and cleanup per thread; retried guarded terminal writes without resending prompts; kept transient projection failures retryable and released claimed attachment copies on pre-commit failures; recorded explicit reasons on eventless refusals; excluded message-mode questions from execution-budget timeout blockers; checked current task ownership under the child lock before cancelling a finished task's thread; fingerprinted single-task retry keys canonically (normalizing defaults, excluding per-call `mode`/`timeoutMs`); shared owed-run eligibility for `untilOutput` waits; excluded unfinished/non-completed assistant items from parent digests; acknowledged recovered earlier reports; deduplicated final-seat `first_failure_or_all` wave notices; refreshed wave counts after synchronous completion repair; rejected `branch`/`baseRef` overrides without `isolation: "worktree"`; prevented conflicting structured-output overwrites and surfaced recorded refusal reasons on repeated retries; refreshed expired/pending workspace model catalogs.
- **Provider sessions & adapters:** preserved active Codex ownership on rejected first Stops; buffered and replayed early native child terminals; guarded initial shared-session release writes against overwriting replacements while still updating remaining threads; avoided nested `Stream.interruptWhen` `Channel.merge` stalls in `sessionEventPump`; excluded async alerts from ordinary final-answer and image deduplication; preserved streamed assistant text on empty completions; confirmed every abandoned turn before projection repair (ignoring stale turns on Claude when a newer turn is active); retried failed retry-stall watchdog Stops with escalation after 3 failures; keyed runtime load cache by attached runtime identity; retained minimal late-command routes and cleared them on closure; added a narrow fallback decoder for schema-drifted Codex turn completions; skipped interrupted queued Codex RPCs; preserved constructed probe environments without restoring ambient credentials; redacted credentials in API errors before truncation; preserved concurrent sparse usage-limit updates; ran ACP reverse requests in bounded scoped fibers (cap 32) with independent process-exit monitoring; kept GLM cooldowns shared and surfaced Grok context exhaustion as a failed terminal; skipped unreadable Antigravity inbox files without holding turns open indefinitely on permanent scan caps.
- **Settings, cleanup, VCS, and GitHub:** preserved plain duplicate environment variables during inline secret migration; reconciled post-rename durability failures before rolling back secrets; bounded WebSocket config subscriptions to sliding(32) buffers with snapshot resync on overflow; retried failed settings watches with backoff; pinned Git admin-directory identity for leftover cleanup (dropping stale legacy/replaced records without deleting replacements); ran markers-only nested-repo inspection under the removal lease without a repeating 30 s timeout; serialized rotated-log removal with rotation; preserved `unref()`'d external apps on Linux launcher shutdown; prevented spawner probe starvation; verified restore leftover identities and preserved adopted checkouts on launch cancellation; triggered authorized setup after recreating restored primary task folders; pinned automatic pulls (broadcaster and startup) to observed branch and OID with non-interactive, bounded fetches outside the checkout lock; retried failed initial remote-status reads when auto-fetch is off; streamed `TaskFolders.cleanupMerged` `git status` records above 1 MB (avoiding truncation errors on `node_modules/`); streamed bounded NUL-delimited index checks; paginated GitHub workflow runs through 1,000 results and marked incomplete reads unavailable.
- **MCP schemas & handlers:** preserved explicit nullable fields (`beforeRunId`, `defaultModelSelection`, `defaultThreadEnvMode`) in advertised schemas; advertised required `instanceId` and `model` while keeping legacy `provider` decoding; validated question IDs and required answers against the question card before dispatch; rejected duplicate stdio-bridge `initialize` calls; restricted `clientRequestId` retry advice to tools exposing it.
- **Cockpit, Synaptic, voice, preview, and desktop:** stopped the `LiveChildInspector` telemetry strip from overlapping tabs on narrow panels; moved board notes to per-board persistence with cross-window isolation; used valid WebSocket close code `4000` on defect teardown; reconciled paged older-settled threads across live updates and moving cutoffs; fenced stale HTTP, upload, and session failures; kept `NeedsYouTray` details fetched while hidden under React `Activity`; mapped Unicode Find offsets accurately; preserved composer/settings edits during saves; remounted `ImageLightbox` with fresh index and zoom on replacement galleries; cleared stale HTML board controls on failed reload while preserving notes; allowed renewed favicons to recover after two errors; blocked Attention Triage shortcuts behind the open command fan; preserved edits on stale or deleted roster saves; passed live quota clocks consistently across Grid, HUD, and Settings countdowns; cancelled active voice recordings when Voice Mode is disabled; restricted `CockpitUiCommandHub` coalescing to adjacent entries so dictation stays on the target thread; filtered inactive threads before batching Wayland presence alerts; preserved restart retry eligibility after failed desktop navigation; reaped external openers on background threads; fixed literal `~/` expansion in all 3 Linux packaging scripts, IPv6 proxy loopback binds, and dev port selection.

## [0.4.9] - 2026-12-17

Hobotnica 0.4.9 streamlines Cockpit thread chrome by removing redundant unread/away counters and return-passage bookmarks, tones down failed command previews in completed turns, and fixes MCP orchestration ergonomics around answering subagent questions, surfacing MCP failure diagnostics, and setting wave-wide `baseRef`.

> Upgrading from `v0.4.8` requires no SQLite migrations or configuration changes.

### Changed

- **Cleaner Cockpit chrome across split panes, sidebar, Constellation, and timeline:** removed the split `PaneHeading` unread pill (`Since <time> · N new replies`), the sidebar and Constellation card unread/away reply and failure counters, and the floating `Back to <time>` return-passage bookmark (while keeping `Jump to latest`, hidden pane tab indicators, and inline timeline change markers).
- **Calmer failed-command previews in `Timeline`:** toned down failed command preview styling and folded recovered non-zero commands cleanly once a turn completes.

### Fixed

- **Subagent question answering (`hobotnica_pending_request` & `DelegatedTaskQuestionReactor`):** advertised a typed `question.id -> string | string[]` schema for `answers`, accepted JSON-stringified objects and legacy Codex `{ answers: string[] }` payloads, returned an actionable `invalid_request` message instead of an opaque orchestration error on malformed answers, included question `id` and metadata (`multiSelect`, `allowCustomAnswer`, `required`, option `value`) in question wake notifications, and explicitly instructed parents to call `action: "read"` first when inline questions are incomplete or truncated.
- **Readable MCP failure previews in Cockpit:** preserved bounded `OrchestratorMcpFailure.message` in `compactHobotnicaMcpToolOutput` for ACP-recovered results and hydrated failed `dynamic_tool` items with `outputOmitted: true` in `Timeline` so the actual error text surfaces instead of bare `{ "isError": true }`.
- **Wave-wide `baseRef` in `delegate_wave`:** accepted optional top-level `baseRef` on `OrchestratorMcpDelegateWaveInput` as the shared worktree default for both task waves and roster waves while preserving per-seat overrides.

## [0.4.8] - 2026-12-16

Hobotnica 0.4.8 delivers a broad Cockpit UX and readability overhaul across **Council Compare** (signal-first Observatory & full-width Matrix), **Neural Grid & Diagnostics**, and **Threads** (pane-local Find & turn stepping, Finished-Turn Ledger mode, responsive diffs/waves, and split-pane ergonomics).

> Upgrading from `v0.4.7` requires no SQLite migrations or configuration changes.

### Added

- **Council Observatory Two-Zone Signal Board & finding-level extraction:** replaced the radial SVG diagram with a pure HTML/CSS Nightrunner **Two-Zone Signal Board** separating **Converging Findings (`2+` seats)** on the left from **Lone High-Criticality (`1` seat at `BLOCKER`, `MAJOR`, or `RISK`)** on the right, with linked dual placement for single-voice severity escalations (`ONLY S# BLOCKS` / `ONLY S# MAJOR`), an interactive seat-filter ribbon, a collapsed low-signal tail, and an on-demand **Reading Desk** drawer (`Esc` to close) offering multi-seat **Compare N seats in Raw Columns** jumps.
- **Threads pane-local Find & prompt stepping (`TimelineFindBar`):** added pane-local Find (`Ctrl+F`, with a second `Ctrl+F` or `Alt+1` escalating to library search) plus `Alt+Up`/`Alt+Down` prompt stepping.
- **Finished-Turn Ledger mode:** added a 3-mode **Tool grouping** setting (defaulting to the Finished-Turn Ledger) with outcome-first summaries, touched file chips, and automatic recovered-failure folding.
- **Split-pane ergonomics:** added draggable pane splitters, `Ctrl+PageUp`/`Ctrl+PageDown` pane cycling, unread and focus actions in `PaneHeading`, sticky code and diff headers with intra-line diff marks, and responsive `DelegationWaveCard` headers with live tool activity and inline verdict peek.

### Changed

- **Full-width Council Findings Matrix & 2-bar chrome:** collapsed five-to-six stacked Council header bars down to two compact bars (dropping the duplicate thread title, empty overview marks strip, and redundant Matrix telemetry card strip), widened the sticky **Finding** column (`clamp(280px, 42cqi, 560px)`) with multi-line wrapping and muted section/`file:line` provenance, added a sticky **Signal** column (`n/N` support bars, `LONE`, and `SPLIT` / `ONLY S#` badges), replaced the permanent 40% Reading Desk in Matrix with **inline row evidence expansion**, demoted `NOTE` cells to quiet neutral styling, and auto-collapsed all-silent helper seats behind an explicit `SILENT ≠ PASS` toggle.
- **Finding-level clustering & multi-wave scoping (`councilMatrix.ts`, `fleetReducer.ts`):** split multi-bullet prompt sections into individual finding rows clustered conservatively via `file:line` anchor proximity and stop-word token overlap, stripped leading ordinal prefixes (`1. `, `3. `) from display labels, tightened severity inference and word-boundary excerpt clipping, and defaulted heterogeneous multi-wave threads with a single follow-up seat to the latest multi-seat review wave (with one-click follow-up merge and `All waves` buttons plus `R#·S#` mixed-wave seat badges).
- **Neural Grid decluttering & runtime-only Diagnostics:** replaced always-open Grid inspectors with a collapsible inspector (`Esc` to close), defaulted **Live routing** to engaged providers with an idle-column toggle, unified the **Low quota** warning threshold at `≤ 20%` remaining across Grid and Settings with passive elapsed-time pace ticks, separated the **Roster workbench** from live provider cards, and scoped **Diagnostics** strictly to local endpoint health, ClaudeVille Bridge, provider CLI/auth/refresh status, and service release details without duplicating quota gauges.

### Fixed

- **Threads diff readability & split-pane selection:** fixed diff wrap width, improved heading hierarchy and container-query narrow density, and fixed copy and quick-quote behavior in inactive split panes.
- **Reading Desk duplication & Serbian localization:** eliminated duplicated opening sentences in Council evidence cards, removed dead radial SVG/telemetry CSS, updated Overdrive and `forced-colors` non-color styling, and kept Serbian Cyrillic catalogs synchronized across Council, Grid, and Threads.

## [0.4.7] - 2026-12-16

Hobotnica 0.4.7 supercharges the Cockpit **Overdrive** HUD across every spatial lens with a lazy-loaded GPU-composited stylesheet (`hud-overdrive.css`), live activity badges, expanded WAAPI event impulses, and richer Constellation canvas kinematics, while keeping entry CSS budgets untouched for Stealth and Tactical modes.

> Upgrading from `v0.4.6` requires no SQLite migrations or configuration changes.

### Added

- **Lazy Overdrive HUD stylesheet (`hud-overdrive.css`):** dynamically loaded via `themeSync` only when `hudIntensity === "overdrive"` (zero entry-CSS bytes in Stealth and Tactical) and enforced by `cssAudit.test.ts` (compositor-only `transform`/`opacity` keyframes, strict `[data-hud="overdrive"]` scoping, Focus-mode calm overrides, and `prefers-reduced-motion` / `forced-colors` gates).
- **Overdrive chrome across all Cockpit lenses:** styled the shell topbar (with an Overdrive activity/oscilloscope badge), split pane frames, monolithic command strip, composer transmit bar and live streaming wave, timeline stream and plan circuit, delegation wave cards, holographic Octopus command fan and NavRail spine, Attention Triage, Council Observatory, and Neural Grid diagnostics.
- **Overdrive Constellation canvas effects & WAAPI impulses:** added traveling photon pulses along cross-repo sightlines and inspector tethers, child-moon neon filaments and photon packets, rotating active-system compass arcs, expanding amber/rose attention and failure shockwave rings, and expanded single-shot WAAPI impulses in `hudImpulse.ts`, while keeping the canvas RAF loop at 0% CPU when idle.

### Fixed

- **Overdrive topbar brand sharpness:** kept the `Хоботница` topbar wordmark unfiltered at rest (with a single clean violet glow on hover and `filter: none` in Focus mode) so 14px Cyrillic display typography stays crisp.

## [0.4.6] - 2026-12-15

Hobotnica 0.4.6 unifies the Cockpit composer, split-pane chrome, trays, timeline, and navigation rail around slanted-seam geometry, keeps the model picker open for effort adjustment, stabilizes topbar and dock layout slots across lenses, and enables signed Markdown media URLs for Antigravity conversation brain artifacts.

> Upgrading from `v0.4.5` requires no SQLite migrations or configuration changes.

### Changed

- **Slanted-seam Cockpit chrome & composer transmit bar:** integrated the composer transmit bar with slanted-seam geometry and carried the streamlined slanted-seam styling across split `PaneHeading` chrome, `NeedsYouTray`, `QueueTray`, `DelegationWaveCard`, `SynapticPlanStrip`, `Timeline`, and `NavRail`.

### Fixed

- **Antigravity brain artifact Markdown media (`AssetAccess`):** allowed authenticated `markdown-media` URL minting for Antigravity conversation artifact (`brain/<sessionId>`) directories recorded for the source thread (including detached native subagents listed under `.system_generated/subagents/`) while excluding `.system_generated/` itself and other conversations' brain directories.
- **Model picker effort workflow:** kept `ModelPickerPopover` open and focused on the chosen row after selecting a model via click or `Enter` so effort options can be adjusted immediately without reopening the picker.
- **Split topbar & bottom command strip stability:** kept `PaneSwitcher` and bottom command strip slots mounted consistently across lenses with accurate active and pressed states, stabilizing `SynapticTopbar` and `SynapticDock` geometry when switching views or focus mode.

## [0.4.5] - 2026-12-15

Hobotnica 0.4.5 streamlines Cockpit thread headers, the Mission Launchpad, and the composer reading controls, alongside a comprehensive monorepo test-suite and CI overhaul that cuts full local test runs from ~11–15 minutes to ~2.3 minutes without reducing coverage.

> Upgrading from `v0.4.4` requires no SQLite migrations or configuration changes.

### Changed

- **Cockpit chrome & composer simplification:** decluttered thread headers (`StreamHeader`, `PaneHeading`), removed Launchpad roster cards, moved tool-row grouping into **Settings → Interface**, and removed the composer feedback bar and floating turn/change pills.
- **Monorepo test suite & CI acceleration:** defaulted new server tests to the 4-worker `isolated` lane, drained all 199 legacy `serial` server tests, promoted 275 vetted server suites into `parallel` behind a transitive-import safety guard, switched Cockpit (`133/144` files) and root packages (`227/232` files) to shared-module execution with deterministic singleton resets and post-unmount listener leak guards, unified CI package test runs into one root Vitest invocation, merged static Knip checks into `knip:check:static`, gated Tailwind CSS compilation out of Vitest runs, and introduced per-run `globalSetup` ACP mock bundling, `cp -R` template git repositories, and a pre-migrated `:memory:` SQLite template (retaining fresh migrations for all persistence, migration, golden-schema, and recovery suites).
- **Test hotspot & suite hygiene:** split `storageCleanup.test.ts` and `ProviderSwitch.integration.test.ts` for parallel execution, batched `oxlint-plugin-hobotnica` rule fixtures to one `oxlint` spawn per harness, bounded redundant document-text CLI spawns and real-git `config.lock` exhaustion waits, converted `watchDirectoryReplacements.test.ts` to `TestClock`, relocated `cockpitUi` and `ComposerDraftQueue` tests into owning component suites, and deduplicated Desktop `ServerRecovery` test fixtures.

## [0.4.4] - 2026-12-15

Hobotnica 0.4.4 introduces local Linux Voice Mode (PipeWire microphone capture, loopback OpenAI-compatible speech-to-text, custom shortcuts and global Hyprland CLI bindings, Unicode dictionaries, optional consent-gated transcript cleanup, and an external Wayland dictation bridge) alongside general file attachments, native run resume, Markdown preview/table copy, user-blocked background wait triage, and hot SQLite query indexes.

> Upgrading from `v0.4.3` applies SQLite migration 17 (additive indexes on the effect outbox, limit-recovery wakes, and subagent context transfers; `hobotnica update activate` takes an automatic pre-migration backup). Voice recording, transcript cleanup, and the external dictation bridge all start off by default.

### Added

- **Built-in PipeWire voice recording & local speech-to-text:** added server-side Linux `pw-record` capture (16 kHz mono PCM WAV, configurable 60–300 s and 10 MiB caps, single global capture slot, live RMS meter and elapsed timer) paired with a strict literal-loopback OpenAI-compatible STT client (default `http://127.0.0.1:8000` for Speaches / `faster-whisper-server`, zero outbound calls), lazy-loaded Cockpit Voice controls and **Settings → Voice** tab (including Serbian Cyrillic localization), and PipeWire ordering/discovery in `packaging/linux`.
- **Voice shortcuts, global Hyprland CLI & send-while-recording:** added an in-app shortcut recorder (default `Alt+V`, Auto tap/hold, Hold push-to-talk, or Toggle modes, conflict warnings, and `Esc` cancellation), `hobotnica voice start|stop|toggle|cancel` over authenticated loopback control for global Hyprland bindings (such as Razer M6), send/queue-while-recording (`Enter`/`Ctrl+Enter` or send/queue buttons queue intent until transcription completes without auto-sending unrequested drafts), and one-step **Undo** preserving concurrent edits.
- **Voice dictionary & optional pinned transcript cleanup:** added personal dictionaries in **Settings → Voice** and shared project `voiceDictionary` entries in `hobotnica.json` (up to 100 Unicode/Cyrillic terms with aliases used as local STT hints and whole-word replacements), plus optional consent-gated transcript cleanup pinned strictly to a chosen model or text generator in an isolated `0700` directory outside repositories (no cross-model fallback), with **Correction cue**, **Skip cleanup**, and **Use raw transcript**.
- **External Wayland dictation bridge:** added an opt-in loopback-only `POST /api/integrations/dictation/draft` endpoint authenticated via a lazy `0600` `dictation-bridge-token` (rejecting cookies, 32 KiB UTF-8 cap, zero MCP surface) for Voxtype, `hyprwhspr`, and `nerd-dictation`, with draft-only delivery and one-step **Undo**.
- **General file attachments & large-paste folding:** unlocked arbitrary file uploads up to 50 MiB via drag-and-drop, paste, or **Attach files** (including pasting files or screenshots into Needs You question cards) and automatically fold pastes of at least 16,000 characters or 250 lines into `pasted-text-<timestamp>.txt` attachments while keeping the draft intact.
- **Native run resume & Markdown reading tools:** added one-click **Resume** on stopped runs from an empty composer (or beside quota-limit switch options) for providers supporting native resume, **Preview / Source** toggles on completed Markdown code blocks, and **Copy text** (aligned plain text) / **Copy HTML** actions on rendered tables.
- **User-blocked background wait triage:** routed background tasks flagged as needing user action (such as sign-in prompts) to thread **Input** state and surfaced **Action needed** across **Triage → Questions**, Fleet, Constellation Inspector, and the Command Palette.
- **Hot SQLite indexes (Migration 17):** added indexes for outbox claiming, settled-effect pruning, auto-resume limit-recovery wakes, and subagent context-transfer lookups, along with settle-script cleanup protection.

### Fixed

- **Voice settings persistence & hardening:** saved `voice.shortcut` and `voice.cleanup.modelSelection` atomically so recording custom shortcuts no longer fails with `ServerSettingsError`, refused silent model or family fallback for `cleanTranscript` in `CodexTextGeneration`, resolved literal loopback/IPv6 hosts in `hobotnica voice`, switched dictionary matching to locale-independent case-folding, and eliminated a pre-ready retry race in CLI voice control.
- **Shared-worktree settlement, composer drops & resume flow:** serialized concurrent shared-worktree settle-script claims in outbox order while ignoring archived co-users and protecting active settle scripts during storage cleanup, detected dropped Linux directories cleanly, dropped redundant follow-up `queue.resume` calls during native resume, and forwarded same-provider model selections consistently.

## [0.4.3] - 2026-12-15

Hobotnica 0.4.3 delivers a comprehensive Late-2026 Nightrunner visual and UX upgrade across Typography, Perimeter & Split Chrome, Synapse Stream clarity, the View-Only V2 Council Observatory, Swiss-Cyberpunk Neural Grid, Swarm-Scale Constellation, Mission Launchpad, Overdrive WAAPI impulses, and native Linux/Wayland Tauri shell polish, alongside eager MCP direct-tool loading for Antigravity.

> Upgrading from `v0.4.2` requires no SQLite migrations or configuration changes.

### Added

- **Typography F2 & Perimeter Cohesion:** bundled variable `Unbounded`, `Martian Mono` (full weight & width axes, eliminating synthetic bold), and true `Inter Italic` with kerning and Latin Extended-A, alongside a 7-step size scale, Serbian Cyrillic tracking (`:lang(sr)`), a 44px unified perimeter datum, a 4-lens topbar switcher, a 44px collapsed `NavRail` cybernetic spine with optional sticky Project Sector headers, and inline `/slash` & `@roster` composer syntax highlighting.
- **View-Only V2 Council Observatory & `R1 -> R2` Progression:** introduced the Spatial Argument Observatory (provider pods, severity-scaled issue clusters, central verdict/coverage ring, crimson lone-blocker fault lines, and expanded Multi-Seat Reading Desk explicitly separating raised findings, explicit clearances, and `SILENT != PASS` / unreported seats), paired with a read-only compact per-cell findings matrix, Raw Columns heading jumps sharing one `{ seatKey, topicKey }` coordinate, and multi-round `R1 -> R2` delta tracking (`resolved / persistent / new`).
- **Neural Grid Option B Capacity & Routing Board:** replaced the crossing Bezier cable rack with a 3×2 Provider Capacity Matrix (5H/7D bars with live elapsed pace ticks, Antigravity dual-pool split, DeepSeek prepaid USD ledger, hatched `UNKNOWN`, and `EXHAUSTED` HTTP 429 spillover targets), a draft-independent orthogonal failover cascade, a live Mission × Provider routing table, and an always-live Roster Workbench with zero new backend RPCs.
- **Swarm-Scale Constellation & Polish:** scaled Constellation dynamically across circumference-spaced concentric rings (48–128 visible satellites per system instead of collapsing behind `+27`), added automatic dense-mode label suppression past 8 satellites with instant full-label reveal on hover/focus/selection and ranked urgent callouts, plus a cached `0.35×` midground parallax star-dust layer, curved quadratic repo sightlines with chevrons, double-stroked rose-amber collision bands with core overflow badges, cached O(n) plate-avoiding Inspector tethers, and flat blueprint Stealth SVG styling.
- **Mission Launchpad, Overdrive WAAPI Impulses & Secondary Chrome:** upgraded `NewThreadDraft` into a Mission Launchpad (`Unbounded` hero, verified git branch chip, 1-click Team Roster launch cards, integrated worktree controls, and split-open recent missions), added strictly finite single-shot WAAPI event impulses (`<=400ms`, off in Stealth/reduced-motion) for real `Stealth / Tactical / Overdrive` differentiation, deterministic inline SVG Provider Species Auras in `AgentPortrait` fallbacks, `CommandPalette` intent breadcrumbs and preview footer, a Nightrunner Loopback Airlock `AuthTokenForm`, and a unified hazard-rail `AppStatusBanner`.
- **Linux/Wayland Tauri Desktop Shell Chrome & Fault Tray Urgency:** styled the native GTK window and HeaderBar with Nightrunner dark chrome and added distinct crimson fault vs. amber attention tray badges driven by `WaylandPresenceService`'s `failedCount` (strictly zero JS→Rust IPC).

### Changed

- **Synapse stream & split-pane ergonomics:** demoted mid-turn narration to quiet `13px` marginalia that bridges tool runs without breaking grouping, upgraded mixed work-log summaries with concrete category and note counts, auto-expanded and hydrated failed tool output previews, kept `workedDuration` visible without hover, added `[` / `]` turn navigation with live `Turn n/N` controls, styled cyan-tinted inline code, `file:line` path pills, and lightweight lazy diff syntax highlighting, collapsed split headers into single-row `PaneHeading`, dimmed inactive split timelines, bound split operator frames to `--pane-signal`, and retired `RunControlBar.tsx` plus Council draft/remediation/picks chrome.
- **Topbar, dock, and composer polish:** hid nominal connected loopback host text behind a clean status LED (showing non-loopback and degraded hosts inline), added `Council` and luminous tendon/snap-tick accents to `SynapticCommandFan`, quieted default `full-access` posture, and ported wave-to-step correlation into `SynapticPlanStrip`.

### Fixed

- **Antigravity MCP eager direct-tool loading (`7cdb7eb4`):** tagged `DIRECT_TOOLS` with `antigravity/alwaysLoad: true` alongside `anthropic/alwaysLoad: true` so Antigravity loads direct tools up front instead of behind lazy `call_mcp_tool`, and inlined `WaveTaskTarget` inside `delegate_wave`'s schema.
- **Council verdict and consensus accuracy:** guarded lexical negation and clearance prose (`"does not block"`, `"I don't approve"`, `"Tests have not yet passed"`, `"No blockers found"`), extracted prose paragraphs under severity headings, restricted consensus and split detection to ready seats, excluded unresolved seats from claiming `FULL CONSENSUS`, and deferred `R1 -> R2` resolution while rounds are incomplete.

## [0.4.2] - 2026-12-14

Hobotnica 0.4.2 focuses on runtime hardening, agent orchestration ergonomics, server and Cockpit efficiency, and documentation parity across the codebase.

> Upgrading from `v0.4.1` requires no SQLite migrations or configuration changes.

### Added

- **Agent orchestration and MCP ergonomics:** unified direct-load tools across providers (keeping `delegate_wave` direct and adding `hobotnica_background_wait`), added fair per-parent wave admission across shared provider instances, single-seat reads via `task_status({ waveId, seatIndex })`, act-then-observe snapshots in `preview_act`, optional persistent PNG saving in `html_preview({ save: true })` for write-enabled callers, and batched replies in `pull_request_respond`.
- **Constellation star emblems and thread cards:** orchestrator stars now display the project logo inside the core when available (falling back to the four-point star otherwise), reuse the sidebar thread card for inspection, and lock session nameplates below active orbits.
- **Documentation and agent tooling:** added dedicated user guides for Constellation/Neural Grid and multi-agent orchestration, internal owner docs for Cockpit views and preview automation, new repository skills (`mcp-tool-change`, `cockpit-ui-change`), `check:changed --server-suite`, Knip baseline pruning (`knip:check:production --prune`), a local Cockpit bundle budget gate (`check:cockpit-budgets`), and a deterministic cross-driver structured-output parity suite across all six built-in drivers plus GLM.

### Changed

- **Cockpit bundle and runtime consolidation:** reclaimed 12.9 KB gzip from the Cockpit entry JS bundle (`173.9 KB` to `160.9 KB`) and trimmed entry CSS (`13.8 KB` to `13.3 KB`), retired the legacy `AttentionInboxModal` in favor of Attention Triage, removed dead CSS/i18n entries, consolidated approval resolution, provider capacity, shared clock and element sizing logic, and decomposed `NeuralGridView` and `CommandPalette`.
- **Agent context diet:** split child subagent instructions from top-level orchestrator guidance (~40% smaller per-turn child instructions), defaulted `preview_snapshot` to omit `visibleText` unless requested or scoped, trimmed redundant schema fields, and slimmed `AGENTS.md`.
- **Server hotpaths and architecture:** coalesced concurrent provider registry refreshes, reduced SQLite query counts across idle WebSocket resumes, startup migrations and storage cleanup, pruned unmounted PR/issue UI residue and unused GraphQL fields with revision-keyed diff caching, unified contract turn-item/event builders, and decomposed `PullRequestService`, `GitHubPullRequestApi`, `Orchestrator` delegated recovery and `ClaudeVilleBridge`.
- **Linux desktop idle probing:** reduced idle HTTP health checks by verifying process identity and non-zombie state via `/proc/<pid>/stat` with periodic HTTP re-checks, and hardened the D-Bus tray watcher lifecycle.

### Fixed

- **Server ownership and provider safety:** rejected ownership lock replacement immediately during server acquisition, bounded all ACP session setup RPCs with deadlines, enforced live permission-mode policy across admission waits, plan writes, prompt-steer and busy retries (including Antigravity native mode mapping and Grok model retry guards), and capped Codex diagnostic payload memory.
- **Delegated orchestration and PR tools:** self-healed lost child completions on `task_status` and `hobotnica_thread_wait`, typed orchestrator dispatch rejections for clearer agent retryability, fixed `ci_logs` ignoring `failedStepOnly` when a check name was given, fixed team reviewer validation in `pull_request_update`, bounded browser preview capture-lock waits and `select` deadlines while returning `snapshotError` without losing successful clicks, and gated `html_preview(save=true)` behind write access.
- **DeepSeek and GLM providers:** removed `deepseek-v4-pro` from selectable DeepSeek models, and allowed GLM tuning env vars and the default Coding Plan `ACP_GLM_BASE_URL` when attributing Caelestia quotas.

## [0.4.1] - 2026-12-14

Hobotnica 0.4.1 turns Constellation into a full-screen orbital star chart and hardens multi-pane reading continuity, Council reviews, Attention Triage and Neural Grid diagnostics across desktop layouts.

> Upgrading from `v0.4.0` requires no SQLite migrations or configuration changes.

### Added

- **Full-screen Constellation star chart:** orchestrating threads render directly as star cores with repository tags and same-repo dotted sightlines (no project hub nodes, top project bar or permanent sidebar). Actively working subagents orbit on concentric rings with luminous wakes, approvals and pauses halt as amber beacons, failures halt in rose, nested delegates orbit their parent as sub-moons, and shared-edit paths arc between colliding editors.
- **Star-chart navigation and floating inspector:** hover a star system to brake its orbit, drag to pan, scroll to zoom, use arrow keys to move between orchestrators and subagents, and press `0` or **Reset view** to return to the fitted camera. Selecting any mark opens a floating inspector card with a leader line (`Escape` or clicking empty space dismisses it); double-clicking opens the thread or subagent directly. Stealth, forced-colors and canvas fallback render the full chart in SVG with pan, zoom and keyboard support intact.
- **Council and Fleet review continuity:** Council remembers your wave, topic, open columns and synthesis selections across inspection and Triage detours, adds blocker jump controls and draft insertion previews, and keeps wave seat identities stable with **First blocker** / **Next blocker** stepping in the execution stage.
- **Neural Grid alternatives and Diagnostics links:** compare alternative providers or models for individual planned roster seats with keyboard navigation, and jump from Diagnostics straight to the affected provider's **Connection** or **Limits** settings.
- **Reading passage anchors:** conversations retain your exact reading anchor, expanded code blocks and boundaries across layout shifts, interruptions, clearing and reconnects, with markers to jump back to earlier passages.

### Changed

- **Diagnostics and capacity truth:** Neural Grid separates provider capacity warnings, account health, failed probes, expired readings and roster blockers, sharing localized Serbian labels across the Grid.
- **Constellation topbar and controls:** the topbar now reports `ORCHESTRATORS` and `ACTIVE AGENTS` (excluding paused seats and archived projects while counting unresolved-owner seats), and compact floating corner pills switch **Live / All / Settled** and **Star map / Cards**.

### Fixed

- **Triage and palette approval identity:** Triage actions and `!ap` inline palette approvals stay bound to the exact visible request and reviewed batch, requiring deliberate re-selection if an item changes underneath.
- **Short split panes and desktop zoom:** coalesced timeline reflows at fractional desktop zoom, kept following replies when WebKit clamps a pending scroll, and kept decisions, steering controls, blocker evidence and menus reachable in short split panes.
- **Keyboard focus and shortcuts:** restored focus cleanly to Grid settings triggers, Council actions and Constellation star triggers after dismissing overlays, and kept single-press `Ctrl+Space` switching directly to the Synapse composer even with the Constellation inspector open.
- **Roster saves and review races:** prevented stale model/save races, kept roster comparison targets fixed while saving, isolated Council cache keys against late obsolete reports, and guarded provider restarts and pending turn starts.

## [0.4.0] - 2026-12-13

Hobotnica 0.4.0 brings independent conversations into one desktop workspace. Choose **Two** or **Three** on the command strip to work across projects. Use **Focus** to concentrate on one conversation while keeping its agents within reach.

### Added

- **Multi-project panes** keep separate drafts, attachments, models, permissions, queues and reading positions. Open a thread beside the current one with `Shift+Enter` in the command palette. **Quote into…** previews selected text, code or an answer before adding it to another pane’s draft.
- **Holographic Constellation** connects projects, threads and agents on an orbital map. Locate a completed wave from Fleet, trace a seat to its owner or provider, and use the inspector to reach grouped seats. Cards and an accessible SVG fallback remain available.
- **Neural Grid** shows live provider load, roster previews and runtime diagnostics. Eligible local instances can display Caelestia’s cached Antigravity, Grok and GLM allowances, plus DeepSeek’s USD balance and estimated spend today. These readings never determine routing or failover.
- **Serbian Cyrillic** is available in Settings → General → Interface. Switch languages in place, including in saved conversations, model options and tool activity. Commands, file paths, agent text and provider output keep their original wording.

### Changed

- The bottom command strip and corner fan replace the vertical dock. Press `Ctrl+1` through `Ctrl+5` for Constellation, Workspace, Council, Triage and Neural Grid. Use `Ctrl+B` for Threads, `Ctrl+E` for the palette, `Ctrl+G` for models and `Ctrl+S` for Settings. An open model picker owns `Ctrl+1` through `Ctrl+9`.
- **Approval shortcuts have changed.** `Alt+A` now opens Triage. In the palette’s `!ap` results, use `Ctrl+Shift+A` or `Ctrl+Shift+D` to approve or deny an eligible highlighted request. The existing numbered Alt+Shift view shortcuts still work.
- The execution stage shows outcomes, changed paths and comparison actions for the selected wave. Triage identifies the project and thread that own each decision.
- The composer combines attachments, permissions, model choice and send controls in one adaptive bar. Plan mode is available from the model picker or `/plan`. Click the mission bar or press `Ctrl+T` to see the steps. Threads shows the same progress separately from the agent count.
- Settings separates interface, defaults, projects, integrations and system controls. Providers & Auth separates connections from limits and routing.

### Fixed

- Switching panes, recovering a connection or finishing a delayed launch preserves the intended destination. Command output and board shortcuts stay with their source conversation.
- Opening Fleet from Focus keeps one conversation visible. Returning to Constellation restores both rendering layers immediately, including after the desktop discards a hidden canvas.
- Provider readiness counts in Neural Grid keep the figures and separator distinct in both compact and expanded views.

## [0.3.9] - 2026-12-13

Hobotnica introduces the Synaptic Ghost 3.0 spatial command OS across the Cockpit: a 5-lens dock with a fused 44px instrument header, the Nightrunner default theme with a HUD intensity dial, segmented LED telemetry gauges, a Cephalopod Orbital Radar, a Council Verdict Matrix, a keyboard Attention Triage deck, and a verb-first `GHOST//CMD` command palette.

> Upgrading from `v0.3.8` requires no SQLite migrations. If you later roll back to `v0.3.8` after saving settings in `v0.3.9`, switch **Settings -> General -> Appearance -> Theme** to `Obsidian` or `Caelestia` before rolling back so `v0.3.8` does not reject the new `"nightrunner"` `themePreference` value in `settings.json`.

### Added

- **5-lens spatial Cockpit shell (`Alt+Shift+1` to `Alt+Shift+5`):** persistent 48px left Synaptic Dock with a hex-matrix octopus crest and whole-shell reactive alert postures (`nominal`, `working`, `hazard`, `collision`), plus five lazy-loaded lenses:
  - **Constellation (`Alt+Shift+1`):** repository mission clusters with fiber-optic agent tentacles, collision chords, Fleet Pulse dual-track quota dials, an Omni-Directive launcher, and a toggleable **Cephalopod Orbital Radar** SVG map.
  - **Synapse Workspace (`Alt+Shift+2`):** decoupled Narrative Focus mode, skewed LED sticky mission plan strip, dual-layer Live Execution Stage with token-scaled Wave Graph, fail-closed `STEER WAVE` (with failed-only retry), full-operation Working-Set Churn Matrix, docked `LiveChildInspector`, and a 990px half-tile compact monitor strip.
  - **Council Verdict Matrix (`Alt+Shift+3`):** consensus arc radar, topic-aligned severity matrix, Evidence & Divergence drawer, dynamic Synthesis Funnel, persisted wave/topic/pick continuity, a prefilled review-wave builder, and a `Matrix | Raw Columns` toggle.
  - **Attention Triage (`Alt+Shift+4`):** Inbox-Zero resolution deck with concentric Blast Radius radar, diagonal hazard-striped approval cards, safe exact-command batch approval (snapshot-bound confirmation above 5 items), and Stalled/Flatline seat recovery (`Shift+S` steer, `Shift+K` stop, `Shift+R` resume).
  - **Neural Grid (`Alt+Shift+5`):** BYO CLI provider mesh with dual-track `5h` + `7d` remaining-quota dials, gated `on 429` failover conduits, inline Roster Architect (including read-only `hobotnica.json` repo rosters), live seat filtering, and Local Runtime Guard telemetry.
- **Dual-axis theme engine:** `Nightrunner` is now the default theme alongside lazy-loaded `Obsidian` and an upgraded `Caelestia` sync (dual-tone `--accent-brand`, recessed `--surface-code`, and stepped ink contrast). A new client-side **HUD Intensity** dial (`Stealth`, `Tactical`, `Overdrive`) controls chamfer geometry and glow intensity independently of the palette.
- **`GHOST//CMD` verb palette (`Ctrl+K`):** indexes live seats (`@seat`), pending approvals (`!ap` with `Alt+A`/`Alt+D` safe inline actions), waves (`#wave`), collision-aware working-set files (`/file`), saved and repo rosters (`>roster`), and context-window pressure (`ctx`).
- **Telemetry & worktree instruments:** shared zero-entry-CSS SVG kit (`HudLedMeter`, `DualTrackQuotaDial`, `NeuralTapeSpark`, `DiffTapeBar`, `BlastRadiusRadar`) surfacing cached-input share, auto-compact thresholds, prompt-cache expiry countdowns, per-seat worktree `diffStat` / commits / dirty counts, and flatline vs background-task wait states.

### Changed

- **Fused 44px top instrument bar:** merges the top ribbon and thread header in Synapse to reclaim 32px vertically, keeping the segmented LED context meter visible across narrow and half-tile widths alongside a 5-stage Checkout-to-Merge PR circuit.
- **Core daily workspace:** upgraded `Composer`, `LimitedThreadStrip`, `Timeline`, `CommandRow`, `DelegationWaveCard`, `AgentRow`, `AgentPortrait`, `NavRail`, `FleetRail`, and `NeedsYouTray` with Nightrunner HUD geometry, 2px tool signal spines, bracketed semantic stamps, laser progress bars, and tactical reticle portraits while reducing entry CSS gzip size to `13.1 KB` (under the `15 KB` budget).

## [0.3.8] - 2026-12-12

Hobotnica now guides orchestrators to give each worker a focused assignment and share only the facts the whole wave needs.

> Upgrading from `v0.3.7` requires no database migration or configuration changes.

### Changed

- **Wave briefs** put common facts in `sharedContext` and keep goals, edit scope, paths and checks in each task or roster seat brief.
- **Child handoffs** ask workers to report the outcome, relevant paths, checks and remaining risks while respecting the requested output format.
- **Delegation documentation** includes a reusable brief and explains how to retrieve truncated results, resume paused tasks and request an independent review.

## [0.3.7] - 2026-12-12

Codex children started with `delegate_task` or `delegate_wave` can now use a smaller context window than the thread that delegates them, so they compact earlier while the orchestrator keeps its large window.

> Upgrading from `v0.3.6` requires no SQLite migrations. `v0.3.6` ignores the new setting, so rolling back is safe.

### Added

- **Delegated task context window for Codex:** set `delegatedContextWindow` (`100000` to `1000000`) in the Codex instance config in `settings.json`. Hobotnica sends it as `model_context_window` for `delegate_task` and `delegate_wave` children only; other threads keep the window from Codex's `config.toml`. To give Codex's own `spawn_agent` children the model's default window too, set `subagent_default_context_limits = true` under `[features]` in `config.toml`.

## [0.3.6] - 2026-12-12

Hobotnica now puts approvals, failures and blocking reviews first when you return to a wave. You can jump to the request, make a decision and return to the message you were reading with `Alt+R`.

> Upgrading from `v0.3.5` requires no SQLite migrations. If you need to roll back, let pending Stop and restart requests finish first. Check the paused queue and any delivery notices before resending a message.

### Changed

- **Fleet and wave cards** count each agent once and keep requests and failures visible in narrow panes. Wider views show elapsed time and waits for a decision. **Stop Wave** asks for confirmation and includes agents hidden by filters.
- **Council Compare** opens blocking reviews first. Digests preserve disagreements, source locations and proposed fixes, and distinguish full reports from summaries. Large wave notices reserve space for verdict totals and blocking seat indexes.
- **Follow-ups** show whether the provider can **Steer**, must **Interrupt & restart**, or will **Queue** the message. During a run, `Enter` queues and `Ctrl+Enter` uses the displayed action. Receipts track the outcome.
- **Agent tools** let a parent read up to eight specific seats in order with `task_status({ waveId, seatIndexes })`. Batch and wave results use bounded pages with `nextCursor`. Read-only agents see tools and guidance appropriate to their permissions.
- **Providers** prefer GPT-6.3 Astra when available in Codex and label its Persistent effort option. Claude routes cross-provider work through Fleet.
- **Long threads and archives** use compact transfers and batched maintenance. In local fixtures, opening a 900-row turn used about 62% fewer WebSocket bytes for both Codex and Claude. Checking 10,000 unchanged settled agents took 88 SQL statements, down from 10,009.

### Fixed

- **Stop during a restart** targets the session that owns the turn and checks for surviving background commands. Recovery holds unsent steers in order and flags uncertain delivery instead of automatically sending them again.
- **Needs You** opens the thread that owns a nested request. Desktop notifications retain requests that arrive in bursts. Switching threads restores reading position, including commands that joined a group while you were away.
- **Search** can continue past filtered or empty pages in the sidebar, command palette and agent tools. Thread reads return matching excerpts.
- **Quota routing** keeps unrelated Claude models available when one allowance runs out, skips aliases that share the rejected allowance, and uses the applicable Codex plan reset for retries.
- **Worktree setup** reports failures even when the child has already started. PR creation with a checks watch reports the initial CI state, including checks that already finished.

## [0.3.5] - 2026-12-10

> Upgrading from `v0.3.4`: zero SQLite migrations (`001` to `016` unchanged), no new stored event types and no new stored literals, so `hobotnica update rollback` to `v0.3.4` stays possible. Two things change by default for agents: a delegated child that hits a resumable per-turn request limit now continues once on its own (`maxAutoContinuations` defaults to `1`; pass `0` to keep the old pause), and delegations with `role: "review"` get a built-in verdict schema (pass `outputSchema: false` to opt out). Before rolling back to `v0.3.4`, copy your Delegation guidance from **Settings -> Teams & Rosters**. If `v0.3.4` rewrites `settings.json`, including when you save any setting, it removes the saved guidance. Paste your copy back after returning to `v0.3.5`. If you stop a capped delegated child while its automatic continuation is still pending, for example after a transient read failure, `v0.3.4` can resume it on startup despite the Stop. Before rolling back, restart `v0.3.5` and verify that recovery cleared the pending continuation for every stopped child. If a continuation is still pending, postpone rollback until it clears or the delegation is cancelled and settled.

### Added

- **Seat lists, wave aliases and one-seat reads:** `delegate_wave` returns each seat's index, label and status, with task and thread ids once launched. `task_status` and `task_cancel` accept the `clientRequestId` given to `delegate_wave` wherever a wave id goes, and `task_status({ waveId, seatIndex })` reads one seat in full.
- **Batch worktree cleanup:** `hobotnica_worktree_cleanup` takes one child (`threadId`), up to 20 tasks (`taskIds`) or a whole wave (`waveId`) and returns one row per child, each with its own receipt and an authority recheck. The final wave message names the call when settled seats still hold worktrees.
- **Failure facts on delegated results:** failed task results carry `failure` (class, code, retryable) and, after a usage limit, `usageLimit.limitedUntil`. `delegate_task` and `delegate_wave` warn when the target model is inside a known usage-limit window, and `orchestrator_capabilities` blocks a model whose reset is still ahead.
- **Delegation guidance:** an operator text under **Settings -> Teams & Rosters** and a `delegationGuidance` key in `hobotnica.json` are returned by `orchestrator_capabilities` as `operatorGuidance` and `projectGuidance`; the operator text wins.
- **Built-in review verdicts:** review delegations return a structured verdict (verdict, counts, up to 12 findings). Verdict chips read it instead of parsing the report, and compact rows, wake-ups and large-wave rows carry the verdict when the full value is omitted.
- **Setup-script notices:** a worktree child is told while the project setup script is still running, and the delegating call says whether that script runs for the child.
- **`hobotnica_background_wait`** accepts a single `taskId` and says what it returns.

### Changed

- **Automatic continuation by default:** delegated children continue once after a resumable per-turn request limit. A pause the server is about to continue no longer wakes the parent or ends a wait; a refused or failed continuation wakes it exactly once, and a child the operator stopped is never continued.
- **Compact `task_status` rows:** batch and wave reads return compact rows (ids, link, status, a 600-byte summary, the `task_resume` handle, failure and usage-limit facts, a short workspace record). `detail: true` returns full records; single task reads and seat reads are unchanged.
- **Large-wave wake-ups:** each failed seat is named with the first line of its error, completed seats drop their task ids, generated "Seat N" labels are gone in favour of 0-based `seatIndex`, and the paging and cleanup hints survive a full message.
- **PR and issue tools:** `link_pull_request`, `unlink_pull_request` and `watch_pull_request` accept a bare PR number for the project's repository; `set_issue_state` takes open or closed and lists the valid states when it refuses.
- **`ci_logs`:** strips timestamps, ANSI codes and a leading BOM, keeps the failed step (its last 80 lines) when reading failed checks, and caps the text of one call at 16,000 characters, shared by need across logs. A cut log keeps the line that names its step and says in `detail` how much was kept.
- **Shared-checkout warnings and wave refusals** are one bounded line that names seats by `seatIndex` and label.
- **`delegate_wave` `sharedContext`** takes 32,000 characters (was 8,000), and the brief caps are stated in the tool text.
- **Tool and instruction text:** wake groups, wake policy, continuations, roles, briefs, output schema, PR watch, `ci_logs` and cleanup are described as they behave; orchestrator guidance covers parallel delegates and requires green CI before shipping.
- **GLM usage-limit resets:** a 5-hour reset time without a zone is read as UTC+8, so GLM threads take part in usage-limit recovery and the queued-start hold.

### Fixed

- **`task_resume` refusals** name their reason, including on replay, instead of the generic dispatch error.
- **`pull_request_create`** says when it armed no CI watch.
- **Worktree cleanup on desktops:** the cleanup process probe no longer keeps every checkout when same-user daemons have an unreadable working directory, and a real blocker is named by PID and command.

## [0.3.4] - 2026-12-05

> Upgrading from `v0.3.3`: zero SQLite migrations (`001` to `016` unchanged) and no new `OrchestrationV2ProviderFailureClass` literals, so rolling back to `v0.3.3` stays safe. Existing `glm-acp` instances preserve `enabled` state and native session history; any plaintext `Z_AI_API_KEY` or `ZAI_API_KEY` entries in `settings.json` are migrated into `ServerSecretStore` on startup, and `maxConcurrentDelegatedSessions` defaults to `3` for GLM unless configured otherwise in **Settings -> Providers & Auth -> GLM (Z.AI)**.

### Added

- **First-party GLM (Z.AI) ACP flavor and Settings card:** Adds a dedicated `GlmConfigControls` card in **Settings -> Providers & Auth** (including secondary GLM instances under **Additional Providers**) with secret-backed `Z_AI_API_KEY` input (and legacy `ZAI_API_KEY` bridging), **Max output tokens** (`ACP_GLM_MAX_TOKENS`), **Max turns per prompt** (`ACP_GLM_MAX_TURNS`), and per-instance **Max concurrent subagents** (`maxConcurrentDelegatedSessions`, `1-64`, defaulting to `3` for GLM Coding Plan and preserving `12` for non-GLM registry agents).
- **GLM HTTP MCP transport with stdio fallback:** Enables `mcpOverHttp: true` for GLM (eliminating per-seat `acp-mcp-bridge` stdio subprocesses and `Z_AI_API_KEY` inheritance by stdio MCP children) with automatic per-session fallback to stdio MCP across start, replacement, restart, `session/load`, `session/resume`, and `session/fork`, backed by truthful negotiated transport tracking in `acpPromptParts` and a 45-second blocking HTTP MCP verification test.
- **Per-instance GLM 429 cooldown, connection-loss recovery, and 15-minute watchdog:** Surfaces and redacts Z.AI error details instead of generic JSON-RPC `"Internal error"`, maps Z.AI codes (`1308`/`1310`/`1113` quota/balance limits, `1302`/`1303` transient concurrency 429s, `1261` context overflow, `5xx`/stream idle timeouts) with validated timezone-aware `resetAt` extraction, pauses subsequent GLM prompts with `3s -> 8s -> 18s -> 30s` backoff plus burst deduplication and 500 ms release staggering, detects dropped connections across closed or split assistant segments (`connection_lost`), suggests `ACP_GLM_MAX_TOKENS`/`thought_level` adjustments on `max_tokens`, and adds a 15-minute GLM prompt inactivity watchdog.

### Fixed

- **GLM permission-mode ownership, secret migration, and stderr redaction:** Pins GLM sessions to native `"default"` mode on fresh start, session resume (including sessions previously saved in `bypass_permissions`), and live mode drift; hides GLM's native **Mode** selector and omits unsupported **Auto** mode; migrates `kind: "environment"` `Z_AI_API_KEY`/`ZAI_API_KEY` secrets at startup and save; and hardens opt-in stderr line logging with structured + literal redaction and safe >64 KiB line discarding.
- **Ephemeral probe/text-generation isolation and `learnedModelOptions` defaults:** Isolates GLM discovery probes and hidden `textGeneration` runs in scoped temporary `ACP_GLM_SESSION_DIR` directories, hardens `textGeneration` model/option validation and `stopReason: "error"` diagnostics, preserves discovered `thought_level` defaults across live updates, restarts, and cached refreshes (bumping the learned-options cache format to `v2`), and fixes `thought_level` and `acpRegistry` provider identity across Cockpit views.
- **GLM auto-seeding safety, spawn-time `~/.t3` checks, review-wave warnings, and ACP docs:** Protects foreign drivers and non-GLM executables from `seedLocalGlmInstance` collisions, records a non-symlink-following `glm-acp-seeded.json` marker so deleted `glm-acp` instances stay deleted across restarts and Refresh All, validates executables and real paths against `~/.t3` and Windows `.cmd`/`.bat` targets at spawn and post-login verification, bases review-wave shared-checkout warnings on effective `resolvedWorkspaceAccess`, and removes stale online ACP Registry download claims from user docs.

## [0.3.3] - 2026-12-05

> Upgrading from `v0.3.2`: zero SQLite migrations (`001` to `016` unchanged). The new watch and check fields (`passedCheckIds`, `failedCheckIds`, `completionOwed`, `observationId`, `synthetic`) are optional and backward-compatible with persisted watches and replay history.

### Fixed

- **Same-head PR watch rerun detection and fan-in gate wakes:** Detects same-head CI reruns (such as `gh pr ready`, `pull_request_update({ ready: true | updateBranch: true | state: "open" })`, `ci_rerun`, `gh run rerun`, and in-place workflow reruns) even when a fast fan-in required check (such as `PR gate`) completes between poll sweeps, whether the PR is continuously watched or unwatched and re-watched.
- **GitHub check identity, active-suite masking, and >1,000-check rollup handling:** Queries GraphQL node `id` on both `CheckRun` and `StatusContext` (`observationId`), `checkSuite.status`, and `statusCheckRollup.state`; fixes Actions `checkRunId` extraction (so `ci_logs` queries job annotations instead of workflow run IDs); masks superseded passing required checks during active newer runs while keeping cross-workflow `Workflow / name` disambiguation and 3-run failure precedence intact; marks REST unfinished-workflow rows `synthetic: true` so they do not defeat DAG-gap detection or prematurely trigger `no-checks`; and resolves truncated >1,000-context check lists using GitHub's complete rollup state without infinite pending loops or missed out-of-window failures.
- **Re-watch completion obligation and scoped check reopening:** Preserves prior `endedWatch` history (`failedChecks`, `passedCheckIds`, `failedCheckIds`, `approvalAnnounced`, `checksAwaitedSince`) when re-watching a PR while recording `completionOwed` when the host reports pending checks; scopes `thread.pull-request-watch.checks-reopen` to the targeted pull request in `ci_rerun` and `pull_request_update` (reading the live post-action thread shell with normalized keys); and extends shell command detection to cover `gh pr ready` (with full Go `pflag` `--undo` handling), `gh pr update-branch`, `gh pr reopen`, and `gh run rerun`.

## [0.3.2] - 2026-12-04

> Upgrading from `v0.3.1`: zero SQLite migrations (`001` to `016` unchanged). Existing `waylandPresence` setups keep publishing `$XDG_RUNTIME_DIR/hobotnica/status.json` for Waybar and desktop-shell badges, while desktop `notify-send` alerts now default to `off`. Choose `Needs you` or `All` under **Settings -> General -> Integrations -> Desktop notifications** if you want pop-up alerts.

### Added

- **Independent Desktop notifications setting (`desktopNotifications`):** Decouples Linux `notify-send` pop-up alerts from **Wayland / Hyprland presence** (`waylandPresence`) with three modes (`off` by default, `needs-you` for approvals/questions/secrets/paused tasks only, and `all` including non-delegated run and wave completions), configurable live under **Settings -> General -> Integrations** without recreating `$XDG_RUNTIME_DIR/hobotnica/status.json`.

## [0.3.1] - 2026-12-04

> Upgrading from `v0.3.0`: SQLite migration `016_DropRetiredStorage` is one-way and drops 7 retired tables and 13 unused projection columns while preserving `payload_json` (including `activeProviderThreadId`). `hobotnica update activate` backs up `userdata/statev2.sqlite*` automatically before migrating; back up manually if upgrading without staged releases. Historical `v1_import` rows and older payloads with removed capability or dormant settings keys still decode and replay cleanly; downgrading after writing new capability payloads requires a pre-upgrade backup.

### Added

- **Permanent Knip production-export and contract dead-schema ratchets:** Extends `knip:check:production` to ratchet unused production exports (including application entry exports in `apps/server` and `apps/cockpit`) and adds `knip:check:contracts` across the full monorepo production graph with schema filtering disabled so dead Effect schemas in `packages/contracts` are caught automatically in CI and `check:changed`.
- **Shared zero-Effect runtime helpers:** Extracts `orchestrationV2RunMerge`, `orchestrationV2DedupedBodies`, and unified `hobotnicaMcpToolPresentation` (preserving exact Cockpit timeline labels and Antigravity prompt matching) into `@hobotnica/shared`.

### Changed

- **SQLite migration `016_DropRetiredStorage` and legacy cleanup:** Drops 7 retired tables (`issue_tracker_accounts`, `issue_tracker_bindings`, `layout_command_approvals`, `provider_session_runtime`, `orchestration_v2_turn_checkpoints`, `orchestration_v2_checkpoint_operations`, `orchestration_v2_verification_logs`) and 13 unused projection columns, shrinks `composerContextLegacy` to a validated text-only marker stripper for thread search, and retires `v1_import` runtime branches (historical `v1_import` threads still decode and replay, while forks, handoffs, title regeneration, and side-chat digests no longer carry run-less imported history).
- **Server, provider, MCP, and Cockpit consolidation:** Consolidates `orchestration-v2` run-start/handoff/error-mapping/read facades, folds `ThreadMetadataMcpService` into `mcp/orchestrator/threads.ts`, merges `OrchestrationCommandReceipts` into `CommandReceiptStore`, migrates `AntigravityAuth` onto extended `ProviderAuthFlow.make` (preserving disconnect-safe callback forwarding, immediate `cancelled` status on sign-out, and a 90-second logout timeout covering session shutdown), replaces no-op `ModelManifest` refreshes with a static bundled manifest, simplifies `ServerLifecycleEvents` to a readiness `Deferred`, consolidates Cockpit feedback hooks and row components, and prunes unused leaf `Wire*` aliases in `cockpitWireTypes.gen.ts`.
- **Test harness consolidation and CI wall-time speedup:** Bundles the mock ACP agent for `AcpJsonRpcConnection.test.ts` (15.3 s to 8.0 s), clones a suite-scoped template repository across the 12 `GitVcsDriver*` suites (95.5 s to 50.0 s), moves 15 isolated heavy suites into the parallel Vitest lane (172.7 s to 77.3 s combined), recalibrates all 392 measured shard weights, and removes 6,146 lines of test boilerplate across adapter, MCP/registry/PR, and Cockpit suites without dropping assertions.

### Removed

- **Dead endpoints, runtime hooks, preview viewer layer, dormant settings, and SEA packaging:** Retires uncalled WS/HTTP endpoints (`orchestration.getThreadFamily`, `vcs.removeWorktree`, `/api/projects*`, `/transcript`) and dead Cockpit `signOut` (preserving server `DELETE /api/auth/session`), strips the unreachable interactive viewer layer from `ServerBrowser.ts` (preserving the live Playwright MCP broker host), deletes unused `ProviderAdapter` runtime hooks (`rollbackThread`, `prepareRollback`, `readThreadSnapshot`, `uploadFeedback`, `mcpApps`, `mcpSignIn`), removes the prompt-suggestion pipeline, `provider-core` usage reader, `agentFeedback`, dormant settings (`promptSuggestionsEnabled`, `agentFeedback`, `usagePriceOverrides`, `usageModelAliases`, `enablePreviewTunnel`), 51 write-only capability fields, retired driver residue, Node SEA packaging (`postject`, `linux-arm64-sea.ts`), 3 unwired manual scripts, and dead/test-only shared utilities (net `-33,245` lines across 593 files).

### Fixed

- **Recorded run preservation and legacy rollback parity:** Preserves recorded run fields across projection updates and normalizes legacy `rolled_back` `run.updated` events identically across server projection, replay, and Cockpit.
- **Effect patch hygiene:** Trims `patches/effect@4.1.5.patch` to the active `SqlClient` fix and documents all workspace patches.

## [0.3.0] - 2026-12-03

> Upgrading from `v0.2.9`: zero SQLite migrations (`001` to `015` unchanged). Every historical delegated-task row decodes losslessly with no database schema changes.

### Added

- **Explicit delegated-task lifecycle state machine:** Replaces implicit flag combinations across orchestration, MCP, and recovery with a zero-Effect lossless decoder (`@hobotnica/shared/delegatedTaskLifecycle`) and a server-only transition reducer (`delegatedTaskReducer.ts`), backed by an 11,008-state canonical BFS model checker, a real-store transition oracle, SQL-twin parity tests, and deterministic `TestClock` crash-replay interleaving suites.
- **Canonical Cockpit wire `lifecycle` phase:** Adds optional `lifecycle: { phase, outcome?, atMs }` (pinned to `subagent.updatedAt`, never persisted on `OrchestrationV2Subagent`) to `SubagentTelemetryEntry` and `OrchestrationV2SubagentSummary`, unifying Fleet Rail, Live Child Inspector, `SubagentActivityHub`, `subagentsSlice`, and `ClaudeVilleBridge` around task-identity-first reconciliation and exact terminal outcomes (`cancelled`, `interrupted`, `rolled_back`).
- **Disjoint parallel server Vitest lanes and bounded `check:changed` batching:** Splits server tests into four disjoint inline Vitest projects (`parallel`, `serial`, `browser`, `transfer`), adds dynamic worker-scaled shard cost and seeded shuffle support to `WeightedShardSequencer`, calibrates 1-worker shard-weight collection, batches `check:changed` across four disjoint time-capped lanes to eliminate 900-second pre-push step timeouts, unifies `check:changed` and `--exact-base` pass-cache keys on `base^{tree}`, and adds dotted-stem and directory-prefix test discovery.

### Changed

- **Orchestration, MCP, adapter, VCS, and Settings monolith decomposition:** Splits ten large monoliths into acyclic domain modules with verified span, transaction, LIFO finalizer, and `--no-static-parse` test parity while eliminating pre-existing server runtime import cycles:
  - Orchestration and MCP: `ProjectionReads`, `OrchestratorMcpService`, `messageDispatch`, `ProviderSessionManager`, `ProviderTurnStartService`, and domain test splits for `DelegatedCompletionDelivery` and `OrchestratorMcpService`.
  - Providers, VCS, and Cockpit: incremental `ctx/state/cell/ops` closure splits for `ClaudeAdapterV2`, `packages/provider-acp/src/server/adapter.ts` (plus `acpProcessTree`/`acpProcessSpawn`, startup-drain, and flavor-hook pinning tests), `CodexAdapterV2` (plus a 28-handler registration pinning test), `GitVcsDriverCore` and `GitManager` (splitting the 112 s and 79 s VCS test monoliths into 15 files all under 30 s), `SettingsModal.tsx` (six tab modules), and minimal four-item helper deduplication in `@hobotnica/provider-core`.
- **Dependency security hygiene:** Updates transitive `cross-spawn` to `7.1.2` and prunes unused optional peer `terser` from `pnpm-lock.yaml` (retaining `glib 0.18.5` until upstream GTK/WebKitGTK bumps and keeping the Linux ARM64 Node SEA workaround while `nodejs/node#67048` remains open).

### Fixed

- **Parent Stop precedence over child timeout during shutdown:** When an explicit parent Stop is durably stopping a timed-out child, the task settles as plain `interrupted` (clearing both `cancellationReason` and `cancelledRunId` so `RestartBackgroundNote` still reports it), keeps its run-scoped timeout claim until terminal settlement, and verifies derived child-Stop receipts so `run.interrupt`, `stopDelegatedTasks: false`, and independent child interrupts still settle as `cancelled` with `execution_timeout`.
- **Unattended recovery resend fencing and legacy paused-row restart guards:** Blocks unattended `provider-turn.start` resends when an earlier owned attempt holds a timeout claim, and preserves raw-row restart blocking for legacy cancelled rows that retained `workState: "paused"`.
- **MCP undelivered continuation hold and live observation:** Keeps undelivered turn-limit continuations without `executionTimeoutMs` provisional so `task_status` cannot prematurely acknowledge them and suppress the final completion wake, while preserving live parent observation IDs without duplicate wakes.
- **Cockpit follow-up task inspection, resume-frame consistency, and `'idle'` window reads:** Matches follow-up tasks on a shared child thread by task identity first in `LiveChildInspector` and `boardFeedbackRouting`, suppresses stale paused urgent bridge flushes during resume transitions, and includes `'idle'` active delegated tasks in `ProjectionReads` window queries (replacing nonexistent `'starting'`).

## [0.2.9] - 2026-12-03

> Upgrading from `v0.2.8`: SQLite migration `015_RetireTurnCheckpoints` settles any turn checkpoint capture or rewind left in progress (and resets a thread's provider session if a rewind was interrupted after changing provider state). Back up `userdata/statev2.sqlite*` before upgrading.

### Added

- **Native `--needs-you` in the desktop shell:** `hobotnica-desktop --needs-you` opens the verified instance's oldest Needs You thread, also when forwarded to a running window. `hobotnica-open` passes `--needs-you`, `--thread` and `hobotnica://thread/...` links straight to the shell, which now exits with an error on a malformed thread ID or link, so the desktop path no longer needs Node.js. The Chromium fallback keeps its Node.js resolver.
- **Generated zero-import Cockpit wire types:** Replaces hand-maintained Cockpit wire mirroring with TS Compiler API codegen (`vp run generate:cockpit-wire-types` and `vp run check:cockpit-wire-types`), emitting zero-import `packages/contracts/src/cockpitWireTypes.gen.ts` verified in `check:changed` and CI.
- **Strict `knip:production` ratchet:** Adds `knip:check:production` to `check:changed` and CI with a ratchet baseline driven to zero unreachable production files, dependencies, and binaries.

### Changed

- **Resumable delegated execution timeouts and Cockpit timed-out status:** `delegate_task` and `delegate_wave` now describe `executionTimeoutMs` as an optional cap to omit unless bounded or requested. When a delegated child with a resumable native session hits `executionTimeoutMs`, it pauses (`reason: "execution_timeout"`) instead of immediately terminating, waking the parent and surfacing **Continue** and **Stop** controls in the Cockpit; explicitly resuming grants one fresh timeout budget window, while stopping or exhausting continuations settles terminally with `cancellationReason: "execution_timeout"`. Fleet Rail, Delegation Wave Cards, Needs You Tray, Live Child Inspector, and Council Compare now label timed-out pauses and cancellations as **Timed out** (with the configured budget when known) instead of generic **Stopped** or **Turn limit reached**.
- **Lean Markdown extractor (replaces `unified`/`remark`/`rehype`/`micromark`):** Replaces the legacy Markdown pipeline with a linear-time CommonMark extractor in `@hobotnica/shared/markdownText` backed by a 183-case golden corpus, preserving `<template>` inertness for inherited media authorization and dropping 15+ npm dependencies along with all five vendored Markdown pnpm patches.
- **Cockpit store slicing, dedup, and bundle headroom:** Slices `cockpitStore`, extracts shared stream controllers, modal/form primitives and unified tool-row grouping (making the live child inspector fold tool rows with the same rules as the thread timeline), and lazy-loads `NavRail` and the new-thread draft banner, cutting Cockpit entry JS gzip by `26.3 KB` (`163.1 KB` to `136.8 KB`).
- **`html_preview` Chromium plumbing unified on `playwright-core`:** Replaces raw CDP/pipe browser process plumbing with `playwright-core` while preserving `publicProxy` socket-level SSRF isolation, launch-time Linux process-group leader verification for descendant retirement, and bounded, interruptible Playwright setup; folds `previewControls` into `preview`.
- **Server, provider, VCS, and schema consolidation (`-154.8k` source LOC):** Splits `Orchestrator` and `ProjectionStore`, extracts shared provider adapter primitives into `@hobotnica/provider-core` and splits the god adapters, collapses single-driver VCS layering while preserving explicit unsupported-kind refusal in `.hobotnica/vcs.json`, hash-consed and allowlisted Codex generated schemas (`56.6k` to `6.6k` lines), tree-shook ACP v1/v2 generated schemas, removes 31 dead server files, and deduplicates orchestration, Cockpit, and provider test suites.

### Fixed

- **`#1234` GitHub issue key normalization:** Normalizes optional leading `#` at target resolution and in `GitHubIssueTracker` so `#1234`, `1234`, and full GitHub issue URLs match identically across `link_issue`, `unlink_issue`, and link deduplication.
- **Staged release and installer SHA clarity:** `hobotnica update stage`, `activate`, and `install-user-service.sh` now surface both the selected commit and the built bundle SHA, print explicit `hobotnica update activate <sha>` guidance while a staged release is pending, and guard `build-info.json` against `~/.t3` symlinks.
- **Scoped `BackgroundPolicy` demand:** Replaces the unwired `BackgroundPolicy` lease map and `HostPowerMonitor` with per-scope UI and subscription demand so an idle Cockpit never triggers unrequested Claude usage GETs or 1-minute PR discovery sweeps, while keeping startup backfill, post-turn refresh, headless `autoPull`, and `KeepAwake`.
- **Queued `defer_start` option preservation:** Preserves `followsThreadSelection`, `workspacePreparation`, and `workspaceStrategy` when `dispatchMessage` takes the `defer_start` branch.

### Removed

- **Codex worker pilot and startup worker fencing:** Retires Codex worker pilot launches, adoption, legacy worker credentials, and the temporary startup fencing path (`Fencing.ts`, `Scope.ts`, `FencedWorkerInstances`, and `ServerSecretStore.removeByPrefix`).

- **CLI `thread` and `project` commands, `preview_recording`, and `VisualRoundCompare`:** Removes the `hobotnica thread` and `hobotnica project` CLI subcommand trees (keeping `serve`, `open`, `focus`, `update`, `doctor`, `browser`, and `__claude-history`), the `preview_recording` MCP tool and video recording controls (keeping all 10 other `preview_*` tools), and the Cockpit `VisualRoundCompare` modal (keeping `HtmlRenderFrame` and `ImageLightbox`).
- **Desktop shell remote and HTTPS modes:** `hobotnica-desktop` now opens only a loopback `http://` server. It refuses `https://` and non-loopback `HOBOTNICA_URL` or `HOBOTNICA_HOST` values, ignores `HOBOTNICA_ALLOW_NON_LOOPBACK` (the server still honors it) and `HOBOTNICA_NODE_BIN`, and no longer runs a Node.js readiness probe. The shell now builds for Linux only. Use the Chromium fallback (`HOBOTNICA_LAUNCHER=chrome`) or a browser to reach a server behind a TLS proxy.
- **Installer GLM diagnostic:** `install-user-service.sh` no longer prints the newest local `glm-acp-agent` binary; the server still discovers it at runtime, and the installer still keeps its hash directories out of the unit `PATH`.
- **Verify gates:** Removes `verifyGates` from `hobotnica.json`, the `hobotnica_verify_gate` and `hobotnica_verify_gate_list` MCP tools, the `threads.runVerifyGate`, `threads.verifyGateHistory`, `threads.verifyGateStatus` and `threads.verifyGateDiff` RPCs, and the Cockpit gate settings, pills and diff view. Pull request creation and merges no longer require gates. Older `hobotnica.json` files that still list `verifyGates` load with their scripts, stored approvals stay in `settings.json`, history still replays, and storage cleanup removes leftover `refs/hobotnica/verify/*` pins after seven days.
- **Multi-repo task folders and `worktreeLayout`:** New worktrees hold only the project's own repository. Removes the `worktreeLayout` commands from `hobotnica.json` and their approvals, the `hobotnica_worktree_add_repo` MCP tool, the `workspace.addTaskFolderRepository` RPC, and adding or removing tracked folders when creating or editing a project. Older `hobotnica.json` files that still set `worktreeLayout` load with their scripts, projects keep the tracked folders they already had, and task folders created with several repositories still clean up.
- **Turn checkpoints and rewind:** Removes automatic turn checkpoint capture, the Cockpit turn diff view with **Rewind to here** and **Fork thread at checkpoint**, the `threads.turnDiff` and `threads.applyCheckpoint` RPCs, and the `hobotnica_checkpoint_diff` MCP tool. `/fork` from the latest stable run is unchanged. SQLite migration `015` settles any capture or rewind still in progress so queued and new turns start, and older history still replays. A rewind interrupted after it changed the provider's conversation resets that thread's provider session, so its next turn starts fresh with the thread transcript instead of resuming the shortened conversation. Existing `refs/hobotnica/checkpoints/*` refs in your repositories are left in place; delete them with `git update-ref -d` if you no longer need them. Back up `userdata/statev2.sqlite*` before upgrading.
- **Wave synthesis seats:** Removes the `synthesis` option from `delegate_wave`, the synthesis brief built from primary seat outcomes, a synthesis seat's read access to its sibling seats, and the Cockpit synthesis row in Fleet and wave cards. Waves admitted with a synthesis seat before the upgrade still settle and wake the parent: the seat never launches and is marked cancelled once the other seats finish or the wave stops. Migrations `004` and `007` are unchanged and older history still replays.
- **Thread merge-back:** Removes the `merge_back` action from `hobotnica_thread_transfer`; `fork` and `status` are unchanged. A merge-back still pending from before the upgrade no longer blocks idle compaction, queued messages or `/clear`, and the thread's next message marks it superseded without applying its context.
- **Per-instance failover chains and account pools:** Quota failover now uses two layers: the global **Failover chain** (`quotaFailoverChain`), then the legacy `fallbackModelSelection` for new threads when no chain is set. Removes `quotaFailoverChains`, `quotaAccountPools`, wave seat pool balancing and saved alternates, the `pinInstance` delegation target and the `poolId` field in `orchestrator_capabilities`. Older `settings.json` files that still hold these keys load without error and the keys are dropped on the next save; wave seats saved with alternates still launch on their primary model.
- **Server `keybindings.json` and unused server APIs:** The server no longer reads, validates, watches or rewrites `userdata/keybindings.json`, and **Settings → Keybindings** drops **Open keybindings.json** and the validation issues list; the read-only shortcut reference stays. An existing file is left in place and ignored. Also removes the unused storage cleanup report and database reclaim status APIs, PR review guide and transcription generation, text generator model listing, provider reset-credit claiming, ACP registry session management, and unreachable shared modules. Storage cleanup, background database compaction, `hobotnica doctor` and a reclaim request left by an earlier version still run. Older servers' `keybindingsUpdated` config events are ignored by the Cockpit.
- **Thread snooze and pin:** Removes snoozing and pinning threads from the sidebar, context menus, Command Palette and `hobotnica_thread_organize`, the **Snooze limited threads until reset** setting (`snoozeLimitedThreads`), `snoozePresets`, the Pinned sidebar section and the `thread.pin` keybinding command (`Ctrl+Shift+P`). Settle, unsettle, mark unread, drag-to-reorder, project pinning and resuming limited threads after reset are unchanged. Threads snoozed or pinned before the upgrade show in **Active**, can be reordered and auto-settle, and a limited thread that was snoozed still resumes after its reset. Older history still replays.
- **Secret providers and unused settings:** Removes the secret provider integration (the `secret-provider-core` and `secret-provider-definitions` packages, the `secret_providers` feature flag, reference answers to `request_secret`, and the **Use secret provider** option in the Attention Inbox), plus server settings no build read any more, such as the device, workflow, review guide, theme default, hidden tag and usage retention fields and the host power overrides in `backgroundActivity`, and 70 environment capability fields that were always on or never set. `request_secret` still takes values typed in the Inbox. Older `settings.json` files that still hold `secretProviders` or the removed keys load without error and keep the rest of their settings. A provider instance, text generator or GitHub host whose credential still names a secret provider stays unavailable instead of falling back to credentials the server inherited; enter the value in Settings to use it again.
- **Unused federation, guest share, managed policy and record writers:** Removes server code that nothing in Hobotnica reached: linked-environment delegation (`delegated_task.remote.request` and MCP peer forwarding), guest share links and guest messages, managed policy limits, scheduled task schemas, and the `thread.tag.set`, `thread.created.record`, `feedback_request.record` and `link_request.record` commands and the side chat option on `thread.fork`. MCP tools no longer take a top-level `environmentId`; a call that names one is refused as an unknown argument, and `delegate_task` still refuses a foreign `target.environmentId` instead of running the task here. The `guestSharingEnabled` and `linkedEnvironmentsEnabled` settings are dropped from `settings.json` on the next save. Older history, guest shares, tags, side chats and remote delegated tasks still replay, a remote task's stored result or Stop still lands, and deleting a thread still removes a guest's waiting files.
- **Unmounted pull request and issue operations:** Removes server and GitHub code that no RPC or MCP tool reached: pull request list stats, filter options, label candidates, previews, diff file contents, viewed files, reactions and comment edits; issue templates, candidates and reactions; standalone issue tracker connections and project bindings; repository starring; and the `source-control-definitions` package, now inlined into the server. `pull_request_create` with `private: true` is refused before anything is pushed instead of opening a private companion pull request. The eight issue MCP tools are unchanged.
- **Terminal QR code and macOS/Windows package manager detection:** `hobotnica serve` no longer prints a QR code for non-loopback listeners; it still prints the connection string and single-use launch URL. Provider update detection no longer recognizes WinGet, Chocolatey or MacPorts installs, or the macOS and Windows pnpm global folders, so a provider installed that way gets the same update offer as any other install. The desktop shell, OS packaging and provider maintenance are supported only on Linux; the browser-only server on macOS and Windows is best-effort.

## [0.2.8] - 2026-12-02

> Upgrading from `v0.2.5` or earlier: also review the `v0.2.6` and `v0.2.7` entries below (retired MCP aliases and SQLite migrations `011` to `014`; back up `userdata/statev2.sqlite*` before upgrading).

### Added

- **Remove projects from Cockpit:** Settings shows a remove button on each project row, and right-clicking a project in the sidebar switcher opens a Select/Remove menu. One confirmation states that files on disk are kept and warns when threads and their history will be deleted. The server refuses to remove the scratch workspace or a project whose clone is still running.
- **Pre-push `check:changed` gate for `main`:** `.vite-hooks/pre-push` runs `check:changed` against the remote's old commit and refuses unless the pushed commit is a clean `HEAD`. The repo's `hobotnica.json` proposes `check:changed` as a verify gate.
- **Automatic releases after green CI:** `auto-release.yml` runs on `workflow_run`, tags an eligible `main` commit whose desktop CI covers it, and dispatches `release.yml`. `release:bump` now writes the release section and compare links, and `check:versions` requires release notes and valid links.
- **Repo agent skills and docs parity gates:** Adds the `add-provider`, `wire-contract-change` and `release` skills (shared with Claude Code through `.claude/skills`), new internals docs for the cockpit, orchestration, MCP tools, persistence and workspaces, and DeepSeek and verify-gate user guides. Five parity tests check links, anchors, doc indexes, skills, providers, CLI commands, Settings tabs, shortcuts and `hobotnica.json` fields against the code, in CI and `check:changed`.

### Changed

- **Faster, exact `check:changed`:** Selects affected package suites and cross-cutting audits instead of Vitest's import graph, takes exact snapshots, hardens deadlines and caching, and skips real-Chromium tests when no local browser exists.
- **Real-Chromium tests split out:** The 47 real-Chromium cases moved into `*.browser.test.ts` files that run offline, so the mocked cases run in the sharded server jobs. Cockpit and provider tests share thread, projection, render and driver fixtures.
- **Desktop CI:** The repo root pins the Rust toolchain in `rust-toolchain.toml`, CI caches builds with `Swatinem/rust-cache`, and Test Desktop is skipped on unrelated `main` pushes.
- **Lint and dead code:** `@effect-diagnostics` directives require a reason, effects that only pair a subscription with its cleanup no longer need a state-sync reason, and 423 unused exports were removed. CI now fails on new unused exports and stale knip config.
- **User and contributor docs:** The user guides, `AGENTS.md`, `SECURITY.md`, runbooks and internals match the current Settings tabs, shortcuts, CLI, providers and `hobotnica.json` fields.

### Fixed

- **Exact workspace context identifiers:** First-turn workspace context keeps thread ids, project ids, branches and verify gate lists whole instead of cutting them to 48-byte labels, so long delegated thread ids no longer collide.
- **`.repos` in linked worktrees:** `sync:repos` refuses to sync through a shared link, and `.repos` is no longer committed.
- **Commit prompts with an `AGENTS.md` import:** A `CLAUDE.md` that only imports `AGENTS.md` is skipped in commit prompts.

## [0.2.7] - 2026-12-02

### Added

- **First-party DeepSeek ACP driver (`packages/provider-deepseek`):** Adds native DeepSeek support over `@deepseek-ai/dsh` (`dsh acp`) with per-instance private `DSH_HOME` isolation, three-layer fail-closed Supervised mode (`approval-required` + `full-access`, allowing read-only tools and `mcp__hobotnica__*` while gating writes/exec via ACP permission prompts with `Allow once` / `Reject`), headless `read-only-never` policy pools for delegated research/review seats, per-session MCP bearer credentials bound to `workspaceAccess: "read_only"` and rotated on human takeover, and disabled native DSH subagent/team/workflow tools.
- **Reusable multi-session `AcpSharedProcessPool` (`packages/provider-acp`):** Multiplexes up to 32 concurrent ACP sessions per pooled child process (configurable `1..128`), routing per-session `session/update` and `session/request_permission` traffic with dedicated FD 3 sideband framing (`slot_ready` / `session_policy`), compatibility-key isolation, per-slot concurrency permits, and clean process retirement.
- **100-seat wave fan-out, admission control, and paged wave `task_status`:** Scales `delegate_wave` and team rosters up to 100 seats with bounded per-root admission queues, `workspaceAccess: "read_only"` checkpoints for shared read-only waves, fair-share wake summaries (`wakePolicy: "each"` rejected above 20 seats), `<= 30,000 B` wire-capped cursor pagination on `task_status({ waveId, cursor? })`, shared `fork_latest_stable` snapshot caching, and lazy `NeedsYouTray` / `CouncilCompare` hydration.
- **Cockpit DeepSeek identity, Settings card, and ClaudeVille bridge mapping:** Adds the DeepSeek whale SVG icon, `#6b8afd` accent token (with Caelestia theme sync), DeepSeek Model Picker branding, Settings provider card (`DEEPSEEK_API_KEY` redacted secret storage, `binaryPath`, `dshHomePath`, `maxSessionsPerProcess`, `enableUsagePatchPlugin` toggle, ID-collision and pending-mutation guards), and token-bounded `deepseek` provider normalization in `ClaudeVilleBridge`.
- **Opt-in FD 3 DeepSeek usage plugin (`enableUsagePatchPlugin`):** Default-off local Cordis `--patch` plugin emitting prompt-scoped per-step token telemetry over FD 3 into a separate pool slot (`compatibilityKey` isolated), with multi-turn reconciliation, disjoint cache-token normalization, interruption/cancel `partial` flushing, and fail-closed `unavailable` handling on ambiguous turn ownership.

### Fixed

- **Antigravity native subagent model and effort attribution:** Reads capitalized `Model` from `invoke_subagent` (ignoring `inherit`), stops stamping the parent thread's effort onto Antigravity native subagents at launch, parses `PLANNER_RESPONSE.model` and effort suffixes from child `transcript.jsonl` into `subagent.task.modelSelection` through `ProviderEventIngestor` without overwriting renamed child titles, clears batch labels on multi-worker disagreement, and resolves custom reasoning option IDs in Fleet diagnostics.
- **Settings `Quotas & Failover` typography and card alignment:** Adds the standard `text-xs` tab scale, uppercase `text-2xs` section headers, and bordered Settings card styling to `Providers & Auth > Quotas & Failover` so it matches `General`, `Teams & Rosters`, and `Keybindings`.
- **GitHub pull request base commit reads:** Passes `baseOid` explicitly when reading pull requests so diff base resolution stays accurate.

## [0.2.6] - 2026-12-02

### Added

- **Extended FTS5 history and subagent search (migration `011_ExtendedSearchIndex`):** Materializes sanitized text into nullable `extended_search_text` and `subagent_search_text` columns kept in sync by SQLite triggers. `hobotnica_thread_search` and Cockpit search support `scopes` (`messages`, `tool_activity`, `subagents`, `errors`, `all`), scoping thread callers strictly to their own thread and descendants (owner credentials for project-wide search) and indexing only enumerated error classes and allowlisted codes without raw failure messages.
- **Delegated `wakeGroup` barriers and suspended execution timeouts (migration `012_WakeGroupsAndTimeouts`):** Adds `wakeGroup`, `wakeGroupPolicy`, and `timeoutMinutes` to `delegate_task` so multi-task delegations can coalesce wakes on one barrier and enforce bounded suspended wait deadlines.
- **Delegated `fork_latest_stable` filtered portable handoff (migration `013_DelegatedHistoryMetadata`, worker protocol v3):** Allows `delegate_task` and `delegate_wave` to pass filtered parent conversation history (`contextMode: "fork_latest_stable"`) with durable handoff metadata and verified Codex worker protocol v3 handling.
- **Fail-closed post-merge worktree cleanup and dynamic repository attachment (migration `014_WorktreeCleanupRequests`):** Adds `hobotnica_worktree_cleanup` (strict `git merge-base --is-ancestor` ancestry checks, durable cleanup fences and receipts, opt-in `deleteBranch` defaulting to `false`, conservative `kept` on squash merges) and `hobotnica_worktree_add_repo` (opaque tracked `folderId` attachment preserving nested managed-worktree isolation).
- **Multi-field secret provider references and event-driven `request_secret` waits:** Adds `{ type: "reference", references }` across wire contracts and Cockpit `SecretRequestCard` (gated on advertised server capabilities and registered provider drivers), one-use `secretRefs` delivery alongside default `"file"` delivery, generation-bound crash-safe storage, event-driven `Deferred` waits with overflow-safe cursor recovery, and `McpProxy`/Undici long-wait deadlines with premature caller disconnect propagation.
- **Cockpit `QuestionCard` per-question file dropzone and provider-safe delivery:** Derives per-question `attachmentsAllowed` and `attachmentsAllowedInMessage` from native provider metadata, adds lazy-chunk drag-and-drop and keyboard-accessible upload controls in `NeedsYouTray` with drafts preserved across navigation and remounts, renders fresh signed download URLs in `CommandRow`, enforces receipt-first replay in `ThreadMessageIntake`, and enriches verified readable live free-text replies (Claude `AskUserQuestion`) at dispatch time alongside message-mode prompt attachments across all four providers.

### Changed

- **Prewarmed single-use Chromium pool for `html_preview`:** Lazily prewarms one single-use spare Chromium process after the first capture with no idle loopback proxy listener (starting a scoped proxy on claim inside an isolated CDP browser context), POSIX process-group liveness checks before returning permits, and immediate TTL/RSS-scan cancellation on claim.
- **Idle compaction barriers and cache-expiry fidelity:** Defers idle `/compact` across active waves and `wakeGroup` barriers without consuming receipts, tracks earliest mixed Claude 5m/1h cache expiry, binds cache ownership and `requiredNativeSessionId` across timer sleeps so a failed resume skips cleanly instead of creating a replacement session, and honors runtime-restarting Stop on queued and expiring compactions.
- **Request-scoped deferred MCP notifications over ACP:** Delivers `notifications/tools/list_changed` on the authenticated `tool_search` response that expands the tool list, gating ACP deferral strictly on certified executable/transport pairs while keeping uncertified ACP clients eager.
- **SQLite schema migrations (`010` to `014`):** Adds migrations `011_ExtendedSearchIndex`, `012_WakeGroupsAndTimeouts`, `013_DelegatedHistoryMetadata`, and `014_WorktreeCleanupRequests`. Back up your SQLite database before upgrading if you may need to downgrade to `v0.2.5`.

### Removed

- **Breaking — retired eight `v0.2.5` legacy MCP aliases:** Removed `preview_resize` and `preview_set_appearance` (use `preview_configure`), `preview_recording_start` and `preview_recording_stop` (use `preview_recording`), `hobotnica_preview_list` (use `preview_status`), `link_pull_requests` (use `link_pull_request` with `urls`), `unlink_pull_requests` (use `unlink_pull_request` with `states` or `urls`), and `unwatch_pull_request` (use `watch_pull_request` with `action: "unwatch"`).
- **Dead server compatibility shims:** Removed the no-op `DesktopBrowserChannel`, `PortScanner`, and `AGENT_THREAD_ENV` alias.

### Fixed

- **Dev DB migration with virtual generated columns and extended search indexes:** `migrate-dev-db` now selects explicit non-generated columns from `pragma_table_info` (fixing `013_DelegatedHistoryMetadata`'s virtual `delegated_metadata` column) and rebuilds extended FTS5 search indexes alongside message search.
- **Settled subagent storage compaction:** Compacts oversized `command_execution` and `dynamic_tool` inputs (to 8 KiB) and refreshes `extended_search_text` during >24h settled subagent maintenance passes, keeping SQLite size tightly bounded across migrations `011`–`014`.
- **Dual-budget context handoff and ACP runtime instructions:** Stops `handoffBudget` from subtracting current user prompt/attachment bytes from the imported history byte cap (tokens already reserve prompt and attachment space), and caches steady-state ACP runtime instructions separately from turn-1 `<workspace_context>` so turn 2 does not spuriously resend `<runtime_info>`.

### Security

- **Secret storage hardening and unified lock serialization:** Startup recovery under the server ownership lock unlinks stale `secret-request-*.bin.<uuid>.tmp` files, both startup recovery and `ServerSecretStore` reject symlinked secrets directories consistently, multi-field file delivery validates and stages atomically while enforcing expiry on replay before the hourly sweep, and answer/consume/expiry/settlement serialize under one lock without leaking secret values or provider reference paths.
- **Per-question attachment confinement and restricted-field enforcement:** Preserves field-level restrictions (`isSecret`, choice-only, Antigravity exact-option, and ACP constrained schemas) across restart recovery, validates global attachment uniqueness, existence, and ownership before the first claim, keeps `questionAnswer.answers` unpolluted, and leaves Codex `writableRoots` unchanged.

## [0.2.5] - 2026-12-01

### Added

- Finalized assistant messages **display local raster images, audio, and video** through `LocalMediaEmbed` and batched `assetsCreateMarkdownMediaUrls`. Screenshots use per-thread SHA-256 directories, and inherited messages use the source thread's media roots.
- **Wave cancellation** via `task_cancel({ waveId })` checks mode authority across descendants and pending seats before cancelling. Batch, wave, and synthesis sibling `task_status` reads include live `SubagentActivityHub` telemetry without acknowledging pending completion delivery.
- **Crash-safe delegate workspace preparation** uses migration `010_TaskFolderReservations` to record child checkout reservations so preparation can recover after a crash. Settlement waits for post-finalization workspace artifacts with `verifyGateStatus` and bounded `diffStat`. Handoffs have both token and byte budgets, with optional `sharedContext` and a frozen `parent_digest`. Pre-launch routing checks quota for standalone, wave, and synthesis seats and exposes privacy-safe headroom.
- Agents receive turn-one `<workspace_context>`, richer `hobotnica_worktree_status` results, dirty-root handoff protection, and a read-only `hobotnica_checkpoint_diff` for their own thread. Failed verification logs can be paged by receipt through migration `009_VerificationLogs`.
- `pull_request_read` includes more metadata and supports an intra-page `diffCursor`. `ci_logs` streams into a bounded ring buffer and surfaces annotations. Issue tools support pagination and updates.
- **Browser diagnostics** include `pageerror`, console source locations, and redacted 4xx/5xx response snippets. Snapshots support compact, restart-safe ARIA references and scoped or incremental reads. `preview_act` can fill fields and return `newPopupTabId`. `preview_configure` and `preview_recording` consolidate browser controls.
- MCP thread search includes `async-answer:%` messages. The messages view includes `send_to_user` and `html_render` output, and `hobotnica_thread_read` accepts a query. `hobotnica_thread_send_attachments({ localPaths })` copies and sends local files in one call.

### Changed

- **Wayland notifications** use the Hobotnica app name, desktop-entry hint, and shipped `hobotnica-128.png` icon. Delegated child run-completion alerts are suppressed while wave completions and operator requests can still notify.
- **MCP context budgets** track provider prompts, the unfiltered tool list, and caller-specific discovery separately. Discovery follows live capabilities and caller roles, and eight redundant names including `hobotnica_preview_list` remain callable as unadvertised aliases for one release. Restored JSON Schema descriptions and typed `ModelSelection`, enabled a safe Claude 1M `ENABLE_TOOL_SEARCH` override, and tailored instructions to the provider and OS.
- `request_secret` defaults to `"file"` and cleans up owned secret files on thread settlement.
- `html_render` skips the nine-width cold Chromium measurement when its result is unused and applies 2,000 px and 4,000 px height bounds. Visual comparison supports direct **Send**, and feedback to child renders stays pinned to the owning thread.
- Wave synthesis uses a dedicated 48 KB brief cap.

### Fixed

- Parents receive paused-child updates, including wave pauses and failed auto-resumes, with inline `user_input` questions and truncation tracking. `awaitTask` can upgrade a nonterminal wake across all exit paths.
- `hobotnica_worktree_handoff` rolls back failures before binding, reports a scrubbed setup output tail, and uses canonical workspace leases.
- Failed provider continuations back off for five minutes. Force Stop preserves a reused session when a queued follow-up has already been promoted.
- Suppressed redundant watch notifications for self-merges and stack merges. `ci_logs` iteratively appends matching `failedStepOnly` lines.
- **Verification gates** expose `proposedGates` before the first approval, report `mutatedFiles` and `mutationDetail`, and preserve `previousFailures` on infrastructure errors.
- Inline style handling in HTML renders preserves CSS strings and entities.

### Security

- The assistant-only `markdown-media` asset scope confines raster, audio, and video files to the source thread's allowed roots. It requires a single hard link and binds the validated MIME type and file revision to the signed URL. The Markdown segment cache keys on author trust.
- `hobotnica_checkpoint_diff` limits reads to checkpoints owned by the calling thread. Local attachment inputs and workspace HTML paths enforce nested managed-worktree isolation and single-link checks.
- Per-thread MCP credentials fail closed when delegation status is unavailable and use `isDelegatedAppThread` to identify child threads. `interruptThread` rejects delegated child threads, which use the authority-checked `task_cancel` flow.
- Verification logs and browser error snippets redact recognized secrets. Browser snippets also strip data payloads. The Linux installer and runtime notification icon lookup reject symlinks into stock `~/.t3`.

## [0.2.4] - 2026-11-30

### Added

- **Turn checkpoints, per-turn diffs, coordinated rewind, and checkpoint forks (migration `008_TurnCheckpoints`):** Automatically capture per-turn Git checkpoints for managed workspaces, inspect per-turn diffs in Cockpit, rewind threads across both Git state and provider conversation state (using absolute boundaries for Codex/Claude and strict fork-only handling for providers without native rollback), fork from any historical checkpoint boundary, and restore an idle worktree to the last verified green snapshot with durable repair fences on divergence.
- **Cross-thread Attention Inbox and return point:** Added a global **Needs You** Attention Inbox modal (`Alt+I`), oldest-first attention jump (`Alt+U`), and **Return to Interrupted Work** (`Alt+R`) in Cockpit so operators can triage pending approvals, questions, secrets, and paused tasks across threads without losing their place.
- **End-to-end thread deep-linking, verified local focus, and clickable desktop alerts:** Added `--thread <id>` support across `hobotnica open`, `hobotnica-open`, `hobotnica-desktop`, and Cockpit; `hobotnica focus <id>` / `hobotnica thread open <id>` with authenticated `POST /api/cockpit/focus` and `localOwner` binding; the headless Rust `hobotnica-focus-peer` `SO_PEERCRED` helper; Waybar `needsYouThreadId` targeting; and clickable `notify-send` alerts that focus the pending thread.
- **Tray-resident Linux desktop shell, window state, desktop actions, and `hobotnica://` URI handler:** Added a native AppIndicator tray icon with live Needs You badges and actions (**Show Hobotnica**, **Open oldest Needs You**, **Quit**) that hides on close only while a D-Bus `StatusNotifierWatcher` owner is present, persisted normal window size and maximized state in `window-state.json`, `.desktop` actions (**Open Cockpit**, **Open oldest Needs You**), and `hobotnica://thread/<percent-encoded-id>` URI registration (up to 512 decoded chars) for both native and Chromium launches.
- **Quota-aware routing, 3-layer failover chain, mid-thread failover, and wave pool balancing:** Added a 3-layer ordered **Failover chain** with Provider, Model, and Effort dropdowns plus automatic failover mode (`quotaFailoverMode: "manual"` by default) in **Settings → Providers & Auth**, unified preflight routing for WebSocket and MCP thread launches, automatic or manual mid-thread continuation on an eligible provider when a turn hits a usage limit (with a Cockpit **Limited** strip), wave seat balancing across quota pools with saved alternates, and `quotaBlockedUntil` exposure in `orchestrator_capabilities`.
- **Structured delegate results and one-hop wave synthesis (migration `007_WaveSynthesis`):** Added `outputSchema` support for delegated tasks with a 16 KB task-scoped cap, frozen settlement payloads, and typed `CouncilCompare` rendering, plus an optional one-hop `synthesis` seat on `delegate_wave` surfaced as a sibling synthesis row in Fleet and wave cards.
- **Verification gate policies, PR/merge enforcement, receipt history, and submodule-safe pinning:** Added gate policy rules (`requireBefore`, `autoRunOn`), structured receipts, `hobotnica_verify_gate_list`, server-enforced required gates before pull request creation and merges (`VerifyGateRequiredError`, operator `threads.runVerifyGate` and `threads.verifyGateStatus`), Cockpit stream verification pills/popovers and Fleet badges, and clock-dated submodule-preserving `refs/hobotnica/verify/*` pinning with 7-day orphan ref garbage collection.

### Changed

- **Thread status and scroll-following refinements:** Audited `rolled_back` terminal-state handling across orchestration and projections, kept non-top anchor positions stable in `useFollowBottom`, and preserved the latest warm deep-link thread target across Cockpit auth and shell sync.
- **Verification and managed Git isolation:** Kept legacy-compatible SHA-256 gate hashes while pinning managed Git operations against repository hook execution (including configured hooks) and enforcing strict workspace lease fences during checkpoint and verification mutations.

### Fixed

- **Caelestia M3 dark theme contrast validation:** Stopped validating 20% status-tinted badge overlays against `--surface-kbd` (`surfaceContainerHighest`, used only for `<kbd>` keycap labels) and brightened the fallback `--status-working` (`info`) tone to `#9bcaff`, so standard Material 3 Caelestia dark palettes without an `info` color role activate cleanly instead of falling back to Obsidian with `insufficient_contrast`.
- **URL-encoded delegated thread IDs on MCP read:** Normalized `%3A`-encoded delegated thread IDs on read-only MCP thread lookups so copied or URL-escaped child thread links resolve cleanly.
- **Quota failover restart recovery:** Reconciled provider-adopted and unclaimed durable quota continuations across server restarts without stranding or double-sending turns, and scoped provider-switch cooldowns cleanly.
- **Desktop test fixtures under long `TMPDIR`:** Kept `hobotnica-focus-peer` Unix domain socket test fixtures under Linux `SUN_LEN` when `TMPDIR` is deep.

### Removed

- **Passive follow-thread / follow-repo integrations:** Removed the `ClaudeVille follow active thread` and `GitHobotnica follow active repo` settings toggles, the `integrations.followThread` WebSocket RPC, and the `IntegrationFollow` service (keeping ClaudeVille portraits/telemetry and explicit GitHobotnica repo open / draft insertion intact).

### Security

- **Zero JS→Rust IPC capability boundary and verified local focus:** Preserved zero JS→Rust IPC permissions in `apps/desktop/capabilities/default.json`, enforced `SO_PEERCRED` verification before sending credentials from `hobotnica-focus-peer`, validated direct IDs and `hobotnica://` URIs strictly before launching native or Chromium targets, required verified origin checks for warm native thread navigation, and enforced owner-only guards on verification gate settings updates across both WebSocket mutation paths.

## [0.2.3] - 2026-11-30

### Fixed

- **Paused delegated tasks mislabeled as `Approval` and `Interrupted` in Cockpit:** Fixed `deriveFleetAgents` wiping `pause` metadata when server telemetry or subagent summaries emit `phase: "interrupted"` alongside `workState: "paused"` (such as when a GLM/ACP delegated agent hits `max_turn_requests`), so paused tasks now render as `Paused` in Fleet (`Attention` count, wave counts, and paused badge) and surface in the **Needs You** tray and **Live Child Inspector** instead of appearing as `Interrupted` with `Attention 0`.
- **Dedicated `Paused` thread status badge:** Added a `"paused"` `ThreadCardStatusKind` in `shellReducer` and `NavRail` (`CirclePause` icon and amber accent/subagent chip) so parent threads with `paused_task` operator actions show `Paused` instead of falling through to the `Approval` shield warning, while preserving `Approval > Input > Paused` priority.
- **Stopping paused delegated tasks and frozen elapsed timers:** Enabled **Stop** controls for paused delegated tasks in the **Needs You** tray (`PausedTaskContinue`), **Fleet Rail** (row actions and **Stop Wave**), and **Live Child Inspector** (propagating parent `subagent.stop` failures and avoiding duplicate pending-request banners), and froze per-agent elapsed timers at the pause timestamp instead of ticking indefinitely.

## [0.2.2] - 2026-11-30

### Added

- **Grok Build provider (`@hobotnica/provider-grok`):** Added an opt-in first-party ACP driver for xAI's `grok agent stdio` CLI with a **Settings → Providers & Auth** card (enable toggle, optional **Binary path** override, and `grok login` guidance), Model Picker rail entry, inline vector icon, and distinct accent token. Auto-detects `grok` across `PATH`, `$GROK_HOME/bin/grok`, and `~/.grok/bin/grok` (for `systemd --user` setups), discovers models and server-advertised reasoning effort levels, isolates `GROK_HOME` per instance for additional and `XAI_API_KEY` accounts, and keeps zero-phone-home defaults (`supportsTextGeneration: false`, manual `grok update`, no remote billing scraping or periodic OAuth probing).
- **X (Twitter) search and delegation support for Grok:** Use Grok Build in direct threads, `delegate_task`, `delegate_wave`, and Team Rosters; when your Grok account has X search enabled, native search calls render as standard search activity in the timeline.

### Changed

- **Model-and-effort-only team rosters:** Simplified team roster seats to configure **provider, model, effort/options, and count** only, removing the `Role`, `Isolation`, and `Brief template` fields from the Cockpit `Settings → Teams` editor and `Save as roster` dialog, grouping saved wave seats strictly by `(provider, model, effort)`, and displaying model/provider/effort in the Composer matched-roster popover instead of role names.
- **Orchestrator-defined seat roles and readable Fleet titles:** Stopped stamping legacy `seat.label` values onto spawned child thread titles in Fleet (including when a legacy `briefTemplate` prefixes `{{seatLabel}}`), exposed seat `options` (including explicit `[]` resets, without `label`) in `orchestrator_capabilities`, and extended `delegate_wave` to accept per-seat `tasks` alongside `roster` so the orchestrating agent controls each seat's `title`, `role`, `isolation`, and authoritative prompt while inheriting or partially overriding the roster seat's provider/model/effort (with key-order-independent option-map retry fingerprints). Existing `settings.json` and `hobotnica.json` rosters with legacy seat fields continue to decode and round-trip without stripping hidden execution settings on edit.

### Fixed

- **Wave completion timeline notice count:** Fixed delegated wave settlement notices displaying `"0 of N delegated tasks finished"` in chat because wave deliveries leave `delegatedCompletion.taskIds` empty; `notificationTurnItem` now resolves the settled wave's subagents via `waveNoticeId` (with a header/outcome fallback when seats fail before launch).

## [0.2.1] - 2026-11-30

### Security

- **Owner-private Unix control socket for local auth (`local-control.sock`):** Server control routes and launch-nonce minting now authenticate over a `0600` Unix domain socket (inside a `0700` state directory) with `SO_PEERCRED` peer verification on Linux, so neither `hobotnica-desktop` nor local CLI clients transmit the durable owner bearer token over plain loopback TCP. The desktop shell now targets the verified runtime's exact advertised origin for nonce handoff, opens unassociated loopback HTTPS proxies via browser auth without reading the owner token, and checks both `$HOME` and the effective UID's account home (`getpwuid_r`) against `~/.t3`.
- **Connected-socket Linux peer-UID verification for ClaudeVille:** Authenticated outbound ClaudeVille POST calls verify the reverse established 4-tuple peer UID in `/proc/net/tcp{,6}` before sending any HTTP bytes and cap POST acknowledgements at 64 KiB.
- **FD-pinned workspace HTML previews and server hardening:** Workspace HTML and dependency previews now serve from request-scoped open file descriptors, session logout revokes in memory immediately and retains cookies until disk persistence succeeds, custom trace files stay `0600` across rotation, text-generator HTTP responses cancel past 8 MiB, `DELETE` is advertised for approved CORS origins, and secret cleanup preserves entries on transient store read errors.
- **Hardened CLI, launcher, and desktop persistence:** CLI clients validate Unix socket ancestor permissions and active server ownership locks (refusing plain-HTTP bearer transmission), `hobotnica-open` checks both `$HOME` and account home plus canonical `chrome-profile` paths while rejecting caller profile overrides, and desktop zoom persistence uses atomic `O_CREAT|O_EXCL` `0600` files with bounded non-blocking reads.

### Fixed

- **Cockpit multi-tab drafts and launch idempotency:** Persisted drafts per thread key with dirty-key flushing (eliminating cross-tab clobber and preserving drafts across sign-out), removed empty post-send residuals from the 100-entry LRU cap, and made `NewThreadDraft` launches receipt-idempotent across disconnects, timeouts, reloads, and edited retries without spawning duplicate agents.
- **Cockpit races, error feedback, and UI stability:** Scoped `/clear` (`freshContext`) per thread in memory, gave `<Timeline>` and `<Composer>` distinct sibling keys to prevent React 19 per-frame Timeline remounts, deduplicated in-flight `initialize()` with `storeEpoch` guards, added a 5-second `AbortController` timeout on reconnect session probes, made board operator-note clearing atomic, prevented duplicate `NeedsYouTray` fetches and missed `CouncilCompare` terminal reports, honored stale HTTP `401`s on history loaders, shared invalid-cursor recovery across active and inspected history, and routed rejected Stop/Fork/Settle/mode commands to the error banner.
- **Data-loss prevention and atomic dev DB migration:** Guarded paused Git operations (attached and detached HEAD) and locked worktrees before `git clean -ffdx` in storage cleanup, preserved hook edits and advanced/checked-out branches when worktree creation is cancelled (plus `:/` revision-search handling), and rewrote `migrate-dev-db.ts` to hold ownership and exclusive SQLite locks through integrity-checked atomic POSIX replacement.
- **Staged updates, drain recovery, and SQLite orchestration:** Prevented self-SIGTERM drain rollbacks during staged handoff, moved backup `PRAGMA integrity_check` off the lock-heartbeat thread before stopping the service, bumped migration readiness timeout to 10 minutes (`TimeoutStartSec=630s` in `install-user-service.sh`) with fast rollback on failed starts, added startup reconciliation for drain-held queued runs outside the drain fence, rejected SQLite migration history gaps, cleared stale `RunLedger` rows on rewind, validated both `threadId` and `commandType` on command receipt replay, and prevented `doctor --dry-run` from creating directories or claiming "Nothing to repair" against an active WAL.
- **Codex worker pilot, GitHub auth, and provider protocols:** Drained worker event queues on app-server exit and allowed post-exit `attach`/`read`/`ack` through the final sequence, switched `Journal.replay` to O(limit), keyed worker MCP write claims by proxy-verified SHA-256 JSON-RPC invocation IDs with terminal/recovery cleanup and worker protocol v2 fencing, made GitHub App token refresh atomic under the settings lock, propagated `ServerSettingsError` instead of falling back to ambient `GH_TOKEN`/`gh`, handled truncated 1,000-repo GitHub App installations and failed legacy secret migrations safely, fixed ACP lazy line routing and terminal pump cleanup, ignored omitted stdin in `ProcessRunner`, closed Codex raw-protocol queues on EOF, fixed Codex/Claude/ACP steered token-usage accounting, fixed cancellation cleanup in `ManagedProjectFolders` and `IssueTrackerConnections`, normalized Windows nested checkout/worktree paths, fixed WebSocket provider-status subscription ordering, and disposed `bootstrap.ts` readline streams on all exits.
- **CI suite repairs and release gating:** Fixed all five failing CI suites (offline dependency staging via shared `scripts/lib/stage-runtime-deps.ts`, MCP tool presentations, `OrchestratorMcpToolkit` mock, `setup-worktree` offline fixture, and headless Chrome per-command CDP timeouts), gated `release.yml` on verified `main` CI runs for `HEAD^{commit}`, removed duplicate `v*` tag CI runs, rebalanced all 359 server test files across 4 shards, and switched `smoke-installed-artifact.ts` to independent offline staged runtime dependencies.

### Changed

- **Desktop runtime efficiency and server cleanup:** Connected desktop sessions no longer spawn periodic Node readiness subprocesses, `CodexDriver` prepares ordinary shadow homes once per driver creation, read-only `IssueTrackerBindings` and `DatabaseStorage` queries route through `NodeSqliteClient.readOnly`, `Send`/`Queue`/`Steer` share one dispatch builder in Cockpit, and unreachable legacy provider-history migration code was removed from `serverSettings.ts`.

## [0.2.0] - 2026-11-29

### Added

- **Durable wave barriers and keyword team rosters (`delegate_wave`, migration `004_Waves`):** Run multi-seat parallel agent waves with persisted barriers (`all_settled`, `first_failure_or_all`, `each`), save reusable team rosters in Settings or directly from a wave card, trigger rosters by keyword or `@` menu in the Composer, and copy or insert full-round Council Compare digests.
- **Workspace guardrails, resumable turn caps, and run ledger (migration `005_RunLedger`):** Keep the header project/branch chip visible with checkout-drift alerts, add a per-project and global Plan default with a compact Composer Plan toggle, warn when delegated seats share a busy checkout, speed up worktree setup with checkout-local offline installs, surface per-instance provider model refresh diagnostics, pause delegated tasks on provider turn caps (`task_resume` and Continue controls in Needs You, Fleet Rail, Live Child Inspector, and Council Compare), and track accounting token/duration rollups per thread and wave.
- **Document-bound interactive decision boards and Visual Round Compare:** Support declarative `[data-hbt-choice]` controls and `window.hobotnicaBoard` inside `html_render` frames over a private `MessageChannel`, with clickjack-safe draft insertion/submission, unified Escape arbitration, and a lazy side-by-side `VisualRoundCompare` layout preset.
- **Self-contained local releases, graceful fleet drain (migration `006_DrainState`), and seamless desktop reload:** Stage immutable detached-worktree builds with `hobotnica update stage|activate|rollback`, pre-migration SQLite backups with automatic and offline rollback, admission- and outbox-fenced drain with an app-level `Disconnected > Draining > New build ready` banner, draft-preserving lazy-chunk reload handoff, and HTTP readiness plus atomic binary replacement in `hobotnica-desktop`. Also install `~/.local/bin/hobotnica` in `packaging/linux/install-user-service.sh`.
- **Operator-consented verification gates (`hobotnica_verify_gate`):** Run SHA-256 hash-pinned project verification commands in-place (or in isolated `$HOBOTNICA_HOME/verify-runs` exports) with private `$HOBOTNICA_HOME/verify-tmp` isolation, pre/post workspace and nested dirty-submodule fingerprinting, timeline badges, and read-only diff inspection since the last verified green snapshot.
- **Opt-in out-of-process Codex worker pilot (`HOBOTNICA_PROVIDER_WORKER_PILOT=codex`, default off):** Persist instance-hashed systemd worker scopes, private Unix socket HMAC authentication, bounded redacted event journals, persisted scoped MCP credentials with revocation tombstones, and consumer-first replay across restarts.
- **Personal Linux workstation integrations (all opt-in):** Focus-aware Wayland/Hyprland notifications (`notify-send`) and per-instance Waybar status files, WCAG AA-validated live Caelestia Material 3 theme sync with pre-mount Cockpit apply and desktop startup canvas color (`theme-bg`), bidirectional Hobotnica/GitHobotnica handoff (repo-only launch, loopback TCP HMAC v2 passive follow, and bearer-authenticated draft insertion), and additive ClaudeVille `v1` telemetry (`teamName`, `lastTurnActivityAtMs`, flicker-free mood portraits, and passive `mode: "follow"`).

### Changed

- Reclaimed static MCP and prompt context budget (bringing `mcpToolListJsonBytes` down to `44,761 B` even after adding `delegate_wave`, `task_resume`, and `hobotnica_verify_gate`) and trimmed dead project script fields (`previewUrl`, `autoOpenPreview`).
- Exposed account-gated Claude models (such as Mythos) and reported `fastMode` capabilities in provider catalogs.

### Fixed

- Resolved an `EventSink` `publishLane` / SQLite writer AB-BA deadlock under concurrent wave writes with live run-ledger subscriptions, and routed `DrainService.snapshot` and `WaveCoordinator` read queries through `NodeSqliteClient.readOnly`.
- Fixed Fleet Rail wave-header text overlap with hover/focus controls and tightened `FoundationPersistence` shutdown transaction coverage.

### Security

- Hardened `html_render` sandboxes with first-port-wins `MessageChannel` binding, unexpected-navigation state revocation, sibling-frame message rejection, CSS `url(` blocking, rate-gating, and a 500 ms post-change clickjack guard.
- Enforced strict operator consent and `writesEnvironment` caller gates on `hobotnica_verify_gate`, bearer-only cookie-rejecting auth with a 64 KiB cap on `POST /api/integrations/githobotnica/draft`, `O_NOFOLLOW`/UID/size checks on Caelestia theme and Wayland runtime paths, and owner-only WebSocket auth on fleet drain controls.

## [0.1.3] - 2026-11-29

### Added

- Release version checks, a dry-run version bump command, and a tag-triggered GitHub Release workflow with notes from this changelog.
- Installed-artifact checks for the CLI version, shipped SVG, and authenticated Cockpit startup in headless Chromium. CI also verifies orchestration transfer budgets.

### Changed

- Refined the Obsidian Cockpit layout, thread context menus, keyboard navigation, scroll following, provider setup guidance, and the Needs You tray. Lazy-load the conversation stream and its styles to keep startup within the bundle budgets.
- Reduced Cockpit rerenders and routed WebSocket events by thread. Added SQLite migration 003 for hot-query indexes and tightened bounded thread history paging.
- Updated visible Hobotnica branding and retained compatibility with older HTML-render and provider protocol identifiers where existing sessions and clients rely on them.
- Renamed `oxlint-plugin-t3code` to `oxlint-plugin-hobotnica`. Custom lint rules now use `hobotnica/*`, and the plugin pins `@oxlint/plugins` to Vite+'s bundled version.
- Removed the obsolete `hobotnica app` command and the no-op `LegacyV1ThreadImporter` layer. Use `hobotnica open` to open a running server.
- Raised the server’s Node.js minimum to 26.13.1 to match the workspace and CI. The Linux installer installs a themed icon, backs up modified service and desktop files, and can restart a matching active user service after an upgrade.

### Fixed

- Fixed Cockpit black screens and settled-thread history handling. Improved native Linux desktop startup, fallback, and reconnect behavior.
- Fixed Hyprland focus for Chrome and Chromium app windows created on custom loopback ports.
- Improved provider and thread lifecycle cleanup, including outstanding turn controls and ACP session resources.

### Security

- Persisted hashed browser sessions across server restarts and tightened local authentication, native desktop navigation, and HTML render handling.
- Restricted startup QR codes to non-loopback listeners with a non-loopback launch URL. Managed background services continue logging only the server address.

## [0.1.2] - 2026-11-28

### Added

- F-03 dot-matrix Hobotnica brand mark, updated desktop icons, and Cockpit sidebar brand banner with live server version badge.
- Static sidebar thread ordering with drag-and-drop thread reordering in Cockpit (`@hobotnica/cockpit`, `@hobotnica/contracts`).
- `CHANGELOG.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `.github/dependabot.yml`; added Security Advisories contact link to issue templates and `apps/desktop` to issue/PR templates.
- `vp run desktop:clippy` and `vp run desktop:fmt:check` scripts, Rust MSRV (`1.90`) metadata in `apps/desktop/Cargo.toml`, and `HOBOTNICA_SERVICE_MANAGED=1` support in `hobotnica.service` / server startup so managed background services do not log single-use launch nonces to journald.
- Automatic `cssAudit.test.ts`, `noPhoneHome.test.ts`, `desktop:fmt:check`, `desktop:test`, and `desktop:clippy` coverage in `vp run check:changed`, plus a dedicated `Zero phone-home audit` step in CI `static`, `v*` tag triggers, and `cargo fmt --check` / `cargo build --release --locked` in `test_desktop`.

### Changed

- Rewrote `README.md` with clear audience framing, platform support matrix (Linux/Wayland first-class vs. macOS/Windows browser-only), split runtime vs. build requirements, `apps/desktop` coverage, source-built notice, and ClaudeVille bridge explanation.
- Tightened `AGENTS.md` (fixed `.hobotnica/setup-running` marker path, added custom lint/desktop/MCP guardrails), updated `SECURITY.md` (aligned remote Markdown image blocking and documented the `apps/desktop` security boundary), fixed `CONTRIBUTING.md` (`175 KB` gzip budget and Rust `1.90+` deps), and synced `docs/user/*`, `docs/internals/*`, `docs/operations/*`, `packaging/linux/README.md`, and `.env.example` against current code.
- Updated `TaskFolders`, `WorkspaceFolders`, and MCP project handlers to prefer `hobotnica.json` over `t3.json` (and report actual filenames in `T3ProjectFileLoadError`).
- Fixed `scripts/dev-runner.ts` and `scripts/profile-startup.mjs` to emit `HOBOTNICA_*` environment variables (with fail-fast validation on malformed primary values) and `.hobotnica/startup-profiles`, and extended `noPhoneHome.test.ts` to scan `apps/desktop/src/*.rs`, `packaging/linux/*`, and non-test `scripts/*`.
- Hardened `packaging/linux/install-user-service.sh` and `hobotnica-open.sh` (`XDG_CONFIG_HOME` / `XDG_DATA_HOME` support with `~/.t3` guards, Node `engines.node` check, minted URL port validation), updated `.devcontainer/` with Rust and WebKitGTK/GTK deps, pruned stale entries from `third-party-licenses.config.json`, and updated workspace manifests to `0.1.2` with MIT/repository metadata.

### Fixed

- Extracted lazy-only wave label formatting (`fleetWaveLabel.ts`) out of the Cockpit entry chunk to stay within the `175 KB` entry JS gzip budget after adding sidebar thread drag-and-drop.

### Removed

- Unwired `HOBOTNICA_DEV_AUTH_TOKEN` / `devAuthToken` config field and stale documentation/tests.
- Broken `publish` release stub in `apps/server/scripts/cli.ts`, orphaned `docs/internals/adding-a-provider.md`, orphaned `alchemy-effect` entry in `scripts/lib/reference-repos.ts`, unused `@shadcn/lint` dependency, and 15 dead/unreferenced rules in `oxlint-plugin-t3code`.

## [0.1.1] - 2026-11-28

### Added

- Thin Linux/Wayland Tauri v2 desktop shell (`apps/desktop` / `hobotnica-desktop`) with isolated WebKitGTK storage, single-instance focus, native `Ctrl++` / `Ctrl+-` / `Ctrl+0` / `Ctrl+Scroll` zoom controls, and `hobotnica-open` / Hyprland launcher integration (`HOBOTNICA_LAUNCHER`).
- Custom right-click context menus across the Cockpit navigation rail and workspace.
- Optional ClaudeVille villager portrait integration in the navigation rail, fleet rail, delegation waves, and inspector.
- Obsidian design system refinements, markdown/stream polish, control plane enhancements, and W1–W5 wire enrichments.

### Fixed

- Zoom scrollbar hardening and Wave 4 Cockpit UI polish.
- CI workflow streamlining, test sharding, Cargo cache handling, Ubuntu 24.04 headless browser userns support, and settlement test alignment.
- Lint, typecheck, and test regressions across workspace packages.

## [0.1.0] - 2026-11-28

### Added

- Initial public release of Hobotnica: loopback-first event-sourced Node HTTP/WebSocket server (`apps/server`), zero-Effect React + Tailwind + Zustand Cockpit (`apps/cockpit`), and shared workspace packages (`packages/*`).
- Multi-provider orchestration for Claude Code, Codex, Google Antigravity, and ACP / GLM agents with mid-thread handoff, Fleet Rail, Live Child Inspector, and Council Compare.
- Strict runtime isolation from stock `~/.t3`, `/mcp` per-thread and owner-token bearer authentication, zero phone-home enforcement, and staged artifact smoke gates.
- Opt-in Linux `systemd --user` service, isolated Wayland Chromium launcher, XDG desktop entry, Hyprland Lua window rules, and opt-in ClaudeVille loopback bridge (`packaging/linux`).

[Unreleased]: https://github.com/TokenBrice/hobotnica/compare/v0.6.8...HEAD
[0.6.8]: https://github.com/TokenBrice/hobotnica/compare/v0.6.7...v0.6.8
[0.6.7]: https://github.com/TokenBrice/hobotnica/compare/v0.6.6...v0.6.7
[0.6.6]: https://github.com/TokenBrice/hobotnica/compare/v0.6.5...v0.6.6
[0.6.5]: https://github.com/TokenBrice/hobotnica/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/TokenBrice/hobotnica/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/TokenBrice/hobotnica/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/TokenBrice/hobotnica/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/TokenBrice/hobotnica/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/TokenBrice/hobotnica/compare/v0.5.5...v0.6.0
[0.5.5]: https://github.com/TokenBrice/hobotnica/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/TokenBrice/hobotnica/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/TokenBrice/hobotnica/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/TokenBrice/hobotnica/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/TokenBrice/hobotnica/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/TokenBrice/hobotnica/compare/v0.4.9...v0.5.0
[0.4.9]: https://github.com/TokenBrice/hobotnica/compare/v0.4.8...v0.4.9
[0.4.8]: https://github.com/TokenBrice/hobotnica/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/TokenBrice/hobotnica/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/TokenBrice/hobotnica/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/TokenBrice/hobotnica/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/TokenBrice/hobotnica/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/TokenBrice/hobotnica/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/TokenBrice/hobotnica/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/TokenBrice/hobotnica/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/TokenBrice/hobotnica/compare/v0.3.9...v0.4.0
[0.3.9]: https://github.com/TokenBrice/hobotnica/compare/v0.3.8...v0.3.9
[0.3.8]: https://github.com/TokenBrice/hobotnica/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/TokenBrice/hobotnica/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/TokenBrice/hobotnica/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/TokenBrice/hobotnica/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/TokenBrice/hobotnica/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/TokenBrice/hobotnica/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/TokenBrice/hobotnica/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/TokenBrice/hobotnica/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/TokenBrice/hobotnica/compare/v0.2.9...v0.3.0
[0.2.9]: https://github.com/TokenBrice/hobotnica/compare/v0.2.8...v0.2.9
[0.2.8]: https://github.com/TokenBrice/hobotnica/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/TokenBrice/hobotnica/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/TokenBrice/hobotnica/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/TokenBrice/hobotnica/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/TokenBrice/hobotnica/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/TokenBrice/hobotnica/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/TokenBrice/hobotnica/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/TokenBrice/hobotnica/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/TokenBrice/hobotnica/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/TokenBrice/hobotnica/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/TokenBrice/hobotnica/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/TokenBrice/hobotnica/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/TokenBrice/hobotnica/releases/tag/v0.1.0
