# Restarts and crash recovery

Hobotnica runs as either a foreground CLI process (`hobotnica` / `hobotnica serve`) or an opt-in
Linux `systemd --user` service ([Linux packaging](../../packaging/linux/README.md)). There is no
in-app self-updater or bundled launcher supervisor; upgrades rebuild or reinstall the server bundle
and restart the process or user unit.

## Server ownership and database maintenance

- A single running server holds an exclusive ownership lock under its state directory
  (`server-runtime.json` and `server-owner.sqlite`) so interactive CLI runs cannot silently start a
  second server against the same SQLite database.
- [`DatabaseMaintenance.ts`](../../apps/server/src/persistence/DatabaseMaintenance.ts) runs offline
  compaction (`hobotnica doctor`) while holding the server ownership lock, pruning superseded
  events, vacuuming `statev2.sqlite`, rebuilding the search index, and checkpointing the WAL. If
  reclaim was requested before shutdown, the CLI runs it in `Effect.ensuring` once the server closes
  its SQLite handle.

## Recovering interrupted threads

[`ProviderRuntimeRecoveryService.ts`](../../apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts)
reconciles in-flight orchestration work on shutdown and startup:

- On startup, retire effects and pending runtime requests tied to the lost process before admitting
  new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay HTTP/WebSocket readiness.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
