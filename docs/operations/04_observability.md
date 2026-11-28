# Observability

Server observability has three outputs: pretty stdout logs (captured by `journalctl --user -u hobotnica.service` when running as a systemd user service), a local NDJSON trace file (always on), and optional OTLP export (traces, metrics, logs).

## Local traces and event-loop stalls

Default trace paths (`server.trace.ndjson`):

- Production / explicit `--base-dir` / `HOBOTNICA_HOME`: `<home>/userdata/logs/server.trace.ndjson` (default `~/.local/share/hobotnica/userdata/logs/server.trace.ndjson`)
- Development run (`vp run dev`): `<repo>/.hobotnica/dev/userdata/logs/server.trace.ndjson` (or `<home>/dev/logs/server.trace.ndjson` when running the server directly with `--dev-url` and no explicit `HOBOTNICA_HOME`)

Logs emitted inside an active span (`Effect.log*`) attach as span events unless `HOBOTNICA_OTLP_LOGS_URL` is configured (which exports all log records directly to avoid duplicates).

Event-loop stalls (>2 s) write `server.eventLoop.stall` spans and append to `event-loop-stalls.ndjson` beside the trace file. SQLite spans carry `db.connection` (`writer`/`reader`) and `db.lock_wait_ms` (queue wait off the event loop—subtract it before blaming query speed). Metrics live only in-process unless OTLP export is enabled.

At trace level Info or above (the default), with timing enabled, the local server file samples routine spans: SQLite queries and spans marked with `routineSpan` from `@hobotnica/shared/observability` (high-volume lookups and sweeps). A routine span that succeeds in under 10 ms without events is kept only when its own span ID ends in `00` (about one in 256). The key is per span, not per trace or parent, because background fibers share the server's boot trace and recurring ticks reuse one parent span. Counts and averages for these spans in the local file are therefore a biased sample. `HOBOTNICA_TRACE_MIN_LEVEL=Debug` keeps everything. This sampling does not apply to OTLP export.

## Local OTLP stack (Grafana LGTM)

```sh
docker run --name lgtm -p 3000:3000 -p 4317:4317 -p 4318:4318 --rm -ti grafana/otel-lgtm
```

Open `http://localhost:3000` (`admin`/`admin`), export OTLP URLs in the shell, and restart the server from that same shell:

```sh
export HOBOTNICA_OTLP_TRACES_URL=http://localhost:4318/v1/traces
export HOBOTNICA_OTLP_METRICS_URL=http://localhost:4318/v1/metrics
export HOBOTNICA_OTLP_LOGS_URL=http://localhost:4318/v1/logs
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=development
vp run dev
```

## OTLP configuration and kill switches

- **Endpoints:** `HOBOTNICA_OTLP_{TRACES,METRICS,LOGS}_URL` outrank standard `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` (and persisted OTLP URLs in `userdata/settings.json`). `HOBOTNICA_OTLP_HEADERS` / `HOBOTNICA_OTLP_PROTOCOL` (`http/json` default) apply only to `HOBOTNICA_OTLP_*` endpoints; `OTEL_EXPORTER_OTLP_*` endpoints read `OTEL_EXPORTER_OTLP_*` headers/protocol (`http/protobuf` default).
- **Service name is fixed:** `hobotnica-server` (`service.namespace=hobotnica`). `OTEL_SERVICE_NAME` is ignored—distinguish installs with `OTEL_RESOURCE_ATTRIBUTES` (e.g. `deployment.environment.name=staging`).
- **Kill switches:** `HOBOTNICA_OTEL_SDK_DISABLED` (outranks `OTEL_SDK_DISABLED`, accepts standard boolean spellings; `OTEL_SDK_DISABLED` only accepts `true`) disables all OTLP export while keeping local traces and stdout intact. `OTEL_{TRACES,METRICS,LOGS}_EXPORTER=none` disables a single signal unless overridden by `HOBOTNICA_OTLP_*_URL`.
- **Trace tuning:** `HOBOTNICA_TRACE_FILE`, `HOBOTNICA_TRACE_MAX_BYTES`, `HOBOTNICA_TRACE_MAX_FILES`, `HOBOTNICA_TRACE_MIN_LEVEL`, `HOBOTNICA_TRACE_TIMING_ENABLED`, `HOBOTNICA_TRACE_BATCH_WINDOW_MS`.
- **Instrumentation rules:** Trace operation boundaries via `Effect.fn("Service.operation")` (see [Effect services](../internals/02_effect-services.md)). Put high-cardinality IDs/paths on span attributes, never on metric labels.

## Heap snapshots

On macOS and Linux, send `SIGUSR2` to the server PID from `server-runtime.json` (in the server's state dir beside `logs/`) to write `<logsDir>/server-<pid>-<timestamp>.heapsnapshot` for Chrome DevTools Memory tab:

```sh
pid="$(jq .pid "${HOBOTNICA_HOME:-$HOME/.local/share/hobotnica}/userdata/server-runtime.json")"
ps -p "$pid" -o command=   # verify it is the Hobotnica server process
kill -USR2 "$pid"
```

- Writing pauses the server (up to a minute+ on large heaps) and needs roughly as much free RAM as the heap—send once, and avoid on a swapping host.
- Snapshots contain tokens, secrets, and thread content. Never share them publicly, and delete them manually when finished.
