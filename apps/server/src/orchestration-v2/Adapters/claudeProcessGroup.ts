import {
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the SDK takes a Node ChildProcess for the CLI.
import * as NodeChildProcess from "node:child_process";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { signalProcessGroup } from "@hobotnica/provider-core/server/processGroup";

// fd 4 gates the launch until the server has recorded the process it is about to become.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "read -r _ <&4 || exit 1",
  "exec 4<&-",
  "{ trap '' TERM; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

/**
 * Kill the CLI's group on exit to stop MCP grandchildren; `onExit` stops its agent scope for
 * setsid daemons. The CLI keeps working after its pipes close, so a watcher stops the group on
 * EOF from a pipe only this server holds, including when the server crashes. `register` records
 * the CLI before it may run, so a restarted server can reap it if the watcher did not.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: () => void,
  onStderr: (text: string) => void = () => {},
  onStderrClose: () => void = () => {},
  register?: (pid: number) => () => void,
): ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid"> {
  // Relative to the server's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = options.cwd ?? ".";
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "hobotnica-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let forget: (() => void) | undefined;
  // Always drained, so a chatty CLI never blocks on a full stderr pipe.
  child.stderr?.setEncoding("utf8").on("data", onStderr).once("close", onStderrClose);
  child.once("exit", () => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {}
    try {
      forget?.();
    } catch {}
    onExit?.();
  });
  const gate = child.stdio[4];
  if (child.pid !== undefined && gate !== null && gate !== undefined && "end" in gate) {
    try {
      forget = register?.(child.pid);
      gate.on("error", () => child.kill("SIGKILL"));
      gate.end("ready\n");
    } catch (cause) {
      child.kill("SIGKILL");
      gate.destroy();
      throw cause;
    }
  }
  // Node's typings make stdin and stdout nullable once stdio has a fourth entry; both are pipes.
  return child as ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid">;
}

interface ClaudeProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startTimeSeconds: number;
  readonly startTimeMicros?: number;
}

const isClaudeProcessRow = Schema.is(
  Schema.Struct({
    pid: Schema.Int,
    ppid: Schema.Int,
    pgid: Schema.Int,
    startTimeSeconds: Schema.Int,
  }),
);

/** Parses the C-locale, UTC output of `ps -A -o pid=,ppid=,pgid=,lstart=`. */
export function parseClaudeProcessTable(table: string): ReadonlyArray<ClaudeProcessRow> {
  return table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, ...started] = line.trim().split(/\s+/);
    const start = DateTime.make(started.join(" ") + " GMT");
    if (Option.isNone(start)) return [];
    const row = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startTimeSeconds: DateTime.toEpochSeconds(start.value),
    };
    return isClaudeProcessRow(row) ? [row] : [];
  });
}

// A job leading its own group takes the processes it started since with it.
export function killClaudeDescendant(row: ClaudeProcessRow) {
  try {
    if (row.pgid === row.pid) signalProcessGroup(row.pid, "SIGKILL");
    else process.kill(row.pid, "SIGKILL");
  } catch {}
}

function indexClaudeProcessTable(rows: ReadonlyArray<ClaudeProcessRow>) {
  return {
    byPid: new Map(rows.map((row) => [row.pid, row] as const)),
    children: Map.groupBy(rows, (row) => row.ppid),
  };
}

type ClaudeProcessTable = ReturnType<typeof indexClaudeProcessTable>;

function claudeDescendants(
  { children }: ClaudeProcessTable,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ClaudeProcessRow> {
  const found: Array<ClaudeProcessRow> = [];
  const seen = new Set<number>(rootPids);
  const pending = [...rootPids];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      pending.push(child.pid);
    }
  }
  return found;
}

/** What one CLI started, validated by pid and start time on every successful read. */
function makeClaudeDescendantTracker(cliPid: number) {
  const tracked = new Map<number, ClaudeProcessRow>();
  const record = (table: ClaudeProcessTable, cliRunning: boolean) => {
    // An empty table means the read failed. Keep the previous observations for a later read.
    if (table.byPid.size === 0) return;
    const roots = cliRunning ? [cliPid] : [];
    for (const [pid, row] of tracked) {
      const current = table.byPid.get(pid);
      if (
        current?.startTimeSeconds === row.startTimeSeconds &&
        (current.startTimeMicros === undefined ||
          row.startTimeMicros === undefined ||
          current.startTimeMicros === row.startTimeMicros)
      ) {
        roots.push(pid);
        // Preserve the finer identity across an intervening ps fallback.
        tracked.set(
          pid,
          current.startTimeMicros === undefined && row.startTimeMicros !== undefined
            ? { ...current, startTimeMicros: row.startTimeMicros }
            : current,
        );
      } else tracked.delete(pid);
    }
    for (const row of claudeDescendants(table, roots)) tracked.set(row.pid, row);
  };
  return { tracked: tracked as ReadonlyMap<number, ClaudeProcessRow>, record };
}

/**
 * Process table reads for every working CLI. A poll reads the table once for all of them, so the
 * `ps` cost does not grow with open sessions. Jobs start only while a CLI works, so an idle CLI is
 * left out of polls; its turn ends with one last read.
 */
export function makeClaudeDescendantPoll(
  readProcessTable: Effect.Effect<ReadonlyArray<ClaudeProcessRow>>,
) {
  const live = new Set<ReturnType<typeof makeClaudeDescendantTracker>>();
  // Polls, session closes and exits read one at a time, so each table is newer than all recorded,
  // and a pid and start time it no longer lists never run again.
  const reading = Semaphore.makeUnsafe(1);
  const indexedTable = readProcessTable.pipe(Effect.map(indexClaudeProcessTable));
  const read = <A>(apply: (table: ClaudeProcessTable) => A) =>
    reading.withPermits(1)(indexedTable.pipe(Effect.map(apply)));
  return {
    // A table read before a CLI started may list an older process under its pid, so a poll records
    // only into the CLIs working when its read began.
    poll: Effect.suspend(() =>
      live.size === 0
        ? Effect.void
        : reading
            .withPermits(1)(
              Effect.suspend(() => {
                const working = [...live];
                return indexedTable.pipe(
                  Effect.map((rows) => {
                    for (const tracker of working)
                      if (live.has(tracker)) tracker.record(rows, true);
                  }),
                );
              }),
            )
            .pipe(Effect.withSpan("ClaudeAgentSdkQueryRunner.trackDescendants")),
    ),
    track: (cliPid: number) => {
      const tracker = makeClaudeDescendantTracker(cliPid);
      let exited = false;
      const refresh = read((rows) => void tracker.record(rows, !exited));
      return {
        tracked: tracker.tracked,
        refresh,
        /** Polls this CLI from now until its turn settles. */
        work: () => {
          if (!exited) live.add(tracker);
        },
        idle: () => live.delete(tracker),
        settle: Effect.suspend(() => {
          live.delete(tracker);
          return exited ? Effect.void : refresh;
        }),
        /** Reads the table after the CLI exited: what it left that is still the same process. */
        leftovers: Effect.sync(() => {
          exited = true;
          live.delete(tracker);
        }).pipe(
          Effect.andThen(
            read((rows) => {
              tracker.record(rows, false);
              return rows.byPid.size === 0 ? [] : [...tracker.tracked.values()];
            }),
          ),
        ),
      };
    },
    hasLive: () => live.size > 0,
  };
}
