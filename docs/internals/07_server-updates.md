# Restarts and crash recovery

Hobotnica runs as either a foreground CLI process (`hobotnica` / `hobotnica serve`) or an opt-in
Linux `systemd --user` service ([Linux packaging](../../packaging/linux/README.md#staged-releases)).
Staged upgrades build and select local release artifacts under `<HOBOTNICA_HOME>/releases` with
`hobotnica update stage|activate|rollback` ([`update.ts`](../../apps/server/src/cli/update.ts),
[CLI reference](../user/cli.md#local-releases)). A managed drain can hand off to a staged release
through the user unit's startup hooks.

- Activation takes the database ownership lock, saves a pre-migration backup under
  `<HOBOTNICA_HOME>/backups/` when the target release adds migrations, and restores both the
  previous release selection and that backup if the new release never becomes ready.

- Before a rollback stops the service, the updater validates the previous artifact and checks any
  pre-migration SQLite backup using an immutable connection. If an offline check refuses the
  rollback before restoring state, the updater starts the previously selected managed release.
- Startup readiness allows 90 seconds normally and 10 minutes when activation saved a migration
  backup. The staged unit allows 630 seconds for startup. Failed managed starts can roll back
  before the readiness deadline.
- A handoff is ready once the selected release serves its loopback readiness endpoint. The next
  handoff or startup check can clear a marker left by a crash after readiness was recorded.

## Server ownership and database maintenance

- A single running server holds an exclusive ownership lock under its state directory
  (`server-runtime.json` and `server-owner.sqlite`) so interactive CLI runs cannot silently start a
  second server against the same SQLite database.
- [`DatabaseMaintenance.ts`](../../apps/server/src/persistence/DatabaseMaintenance.ts) runs offline
  compaction (`hobotnica doctor`) while holding the server ownership lock, pruning superseded
  events, vacuuming `statev2.sqlite`, rebuilding both search index families (message search and
  the extended activity and subagent indexes, marked dirty before `VACUUM` can renumber rowids),
  and checkpointing the WAL. See [persistence](./09_persistence-migrations.md#full-text-search-indexes). If
  reclaim was requested before shutdown, the CLI runs it in `Effect.ensuring` once the server closes
  its SQLite handle.

## Provider workers across restarts

With the Codex worker pilot enabled, a restart adopts a leftover worker only when its recorded
protocol version, unit, process start time, and launch secret all match; every other worker scope
for this state directory is fenced before provider recovery. Fencing also runs when the pilot is
off, so disabling it cannot strand a scope. See
[Codex provider worker pilot](./03_providers.md#codex-provider-worker-pilot).

## Recovering interrupted threads

[`ProviderRuntimeRecoveryService.ts`](../../apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts)
reconciles in-flight orchestration work on shutdown and startup:

- On startup, retire effects and pending runtime requests tied to the lost process before admitting
  new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay HTTP/WebSocket readiness.
- For quota continuations, reconcile starts confirmed by adopted providers and retain durable starts
  no worker has claimed. A lost claim with uncertain delivery interrupts the continuation for the
  operator to review.
- On activation, reconcile queued runs held by a drain even if the previous process already cleared
  the restart intent.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
