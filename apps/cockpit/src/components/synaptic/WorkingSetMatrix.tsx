import { memo, useMemo } from "react";

import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import {
  detectWorkingSetCollisions,
  type WorkingSetCollision,
} from "../../state/subagentDetails.ts";
import { resolveSeatColorVar, seatColorStyle } from "./SynapticWaveGraph.tsx";

export interface WorkingSetMatrixProps {
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly inspectedKey: string | null;
  readonly onSelectSeat: (agent: FleetAgentEntry) => void;
}

const MATRIX_FILE_LIMIT = 8;

type MatrixOp = "write" | "read";

interface WorkingSetMatrixRow {
  readonly path: string;
  readonly opsByKey: ReadonlyMap<string, MatrixOp>;
  readonly writeCount: number;
  readonly lastAt: number;
  readonly collidingKeys: ReadonlyArray<string>;
}

interface WorkingSetMatrixModel {
  readonly rows: ReadonlyArray<WorkingSetMatrixRow>;
  readonly seats: ReadonlyArray<FleetAgentEntry>;
  readonly totalFiles: number;
  readonly collisionCount: number;
}

// Mirrors detectWorkingSetCollisions' path normalization so collision paths match matrix rows.
function normalizePath(rawPath: string): string | null {
  const normalized = rawPath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/\/+/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  return normalized.length > 0 ? normalized : null;
}

function buildWorkingSetMatrix(
  agents: ReadonlyArray<FleetAgentEntry>,
  collisionsByAgentKey: ReadonlyMap<string, ReadonlyArray<WorkingSetCollision>>,
  limit = MATRIX_FILE_LIMIT,
): WorkingSetMatrixModel {
  const files = new Map<string, { opsByKey: Map<string, MatrixOp>; lastAt: number }>();
  for (const agent of agents) {
    for (const entry of agent.workingSet) {
      if (entry.op !== "edit" && entry.op !== "write" && entry.op !== "read") continue;
      const path = normalizePath(entry.path);
      if (path === null) continue;
      let file = files.get(path);
      if (file === undefined) {
        file = { opsByKey: new Map(), lastAt: 0 };
        files.set(path, file);
      }
      if (file.opsByKey.get(agent.key) !== "write") {
        file.opsByKey.set(agent.key, entry.op === "read" ? "read" : "write");
      }
      file.lastAt = Math.max(file.lastAt, entry.at);
    }
  }

  const collidingKeysByPath = new Map<string, string[]>();
  for (const [key, collisions] of collisionsByAgentKey) {
    for (const collision of collisions) {
      const keys = collidingKeysByPath.get(collision.path);
      if (keys === undefined) collidingKeysByPath.set(collision.path, [key]);
      else if (!keys.includes(key)) keys.push(key);
    }
  }

  const ranked = [...files.entries()]
    .map(([path, file]): WorkingSetMatrixRow => {
      let writeCount = 0;
      for (const op of file.opsByKey.values()) if (op === "write") writeCount += 1;
      return {
        path,
        opsByKey: file.opsByKey,
        writeCount,
        lastAt: file.lastAt,
        collidingKeys: collidingKeysByPath.get(path) ?? [],
      };
    })
    .toSorted(
      (left, right) =>
        Number(right.collidingKeys.length > 0) - Number(left.collidingKeys.length > 0) ||
        Number(right.writeCount > 0) - Number(left.writeCount > 0) ||
        right.writeCount - left.writeCount ||
        right.opsByKey.size - left.opsByKey.size ||
        right.lastAt - left.lastAt ||
        left.path.localeCompare(right.path),
    );

  const rows = ranked.slice(0, limit);
  const seats = agents.filter((agent) => rows.some((row) => row.opsByKey.has(agent.key)));
  return {
    rows,
    seats,
    totalFiles: ranked.length,
    collisionCount: ranked.filter((row) => row.collidingKeys.length > 0).length,
  };
}

/** Distinct files that two or more live seats are editing, matching the matrix collision rows. */
export function countWorkingSetCollisionFiles(agents: ReadonlyArray<FleetAgentEntry>): number {
  const paths = new Set<string>();
  for (const collisions of detectWorkingSetCollisions(agents, {
    includeCompleted: false,
  }).values()) {
    for (const collision of collisions) paths.add(collision.path);
  }
  return paths.size;
}

function splitPath(path: string): { readonly dir: string; readonly name: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1
    ? { dir: "", name: path }
    : { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

export const WorkingSetMatrix = memo(function WorkingSetMatrix({
  agents,
  inspectedKey,
  onSelectSeat,
}: WorkingSetMatrixProps) {
  const model = useMemo(
    () =>
      buildWorkingSetMatrix(
        agents,
        detectWorkingSetCollisions(agents, { includeCompleted: false }),
      ),
    [agents],
  );
  const agentsByKey = useMemo(() => new Map(agents.map((agent) => [agent.key, agent])), [agents]);
  const hiddenFiles = model.totalFiles - model.rows.length;

  const selectNextColliding = (row: WorkingSetMatrixRow) => {
    const index = inspectedKey === null ? -1 : row.collidingKeys.indexOf(inspectedKey);
    const nextKey = row.collidingKeys[(index + 1) % row.collidingKeys.length];
    const agent = nextKey === undefined ? undefined : agentsByKey.get(nextKey);
    if (agent !== undefined) onSelectSeat(agent);
  };

  return (
    <section aria-label="Working set matrix" data-working-set-matrix="" className="syn-matrix">
      <div className="flex items-center gap-2">
        <span className="syn-section-title">Working set</span>
        {model.totalFiles > 0 ? (
          <span className="tabular-nums truncate font-mono text-2xs text-[var(--ink-muted)]">
            {model.totalFiles} {model.totalFiles === 1 ? "file" : "files"}
            {model.collisionCount > 0 ? (
              <span className="text-[var(--status-failed)]">
                {" "}
                · {model.collisionCount} {model.collisionCount === 1 ? "collision" : "collisions"}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {model.rows.length === 0 ? (
        <p data-working-set-empty="" className="syn-matrix-empty">
          No file edits recorded in this wave yet
        </p>
      ) : (
        <>
          <div className="syn-matrix-scroll">
            <table className="syn-matrix-table">
              <thead>
                <tr>
                  <th scope="col" className="syn-matrix-file-cell">
                    File
                  </th>
                  {model.seats.map((seat) => (
                    <th key={seat.key} scope="col" className="syn-matrix-seat-head">
                      <button
                        type="button"
                        data-matrix-seat={seat.key}
                        aria-current={seat.key === inspectedKey ? "true" : undefined}
                        aria-label={`Inspect ${seat.title}`}
                        title={seat.title}
                        onClick={() => onSelectSeat(seat)}
                        className="syn-matrix-seat-btn"
                        style={seatColorStyle(resolveSeatColorVar(seat))}
                      >
                        <span className="syn-matrix-swatch" />
                        <span>{seat.title}</span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {model.rows.map((row) => {
                  const colliding = row.collidingKeys.length > 0;
                  const { dir, name } = splitPath(row.path);
                  const label = (
                    <>
                      <span className="syn-matrix-file-path">
                        <span className="syn-matrix-file-name">{name}</span>
                        {dir ? <span className="syn-matrix-file-dir"> {dir}</span> : null}
                      </span>
                      {colliding ? <span className="syn-collision-badge">COLLISION</span> : null}
                    </>
                  );
                  return (
                    <tr
                      key={row.path}
                      data-matrix-file={row.path}
                      data-collision={colliding ? "true" : undefined}
                    >
                      <th scope="row" className="syn-matrix-file-cell">
                        {colliding ? (
                          <button
                            type="button"
                            title={`${row.path}: edited by ${row.collidingKeys.length} live seats`}
                            onClick={() => selectNextColliding(row)}
                            className="syn-matrix-file"
                          >
                            {label}
                          </button>
                        ) : (
                          <span title={row.path} className="syn-matrix-file">
                            {label}
                          </span>
                        )}
                      </th>
                      {model.seats.map((seat) => {
                        const op = row.opsByKey.get(seat.key);
                        const seatColliding = row.collidingKeys.includes(seat.key);
                        return (
                          <td key={seat.key} className="syn-matrix-cell">
                            {op === undefined ? null : (
                              <button
                                type="button"
                                data-matrix-dot={`${seat.key}:${row.path}`}
                                data-op={op}
                                data-collision={seatColliding ? "true" : undefined}
                                aria-current={seat.key === inspectedKey ? "true" : undefined}
                                aria-label={`${seat.title} ${op === "write" ? "edited" : "read"} ${row.path}`}
                                title={`${seat.title}: ${op === "write" ? "edited" : "read"}`}
                                onClick={() => onSelectSeat(seat)}
                                className="syn-matrix-dot"
                                style={seatColorStyle(resolveSeatColorVar(seat))}
                              />
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="syn-matrix-legend">
            {hiddenFiles > 0 ? (
              <span data-matrix-more="" className="font-medium text-[var(--ink-secondary)]">
                +{hiddenFiles} more {hiddenFiles === 1 ? "file" : "files"}
              </span>
            ) : null}
            <span>● edited</span>
            <span>○ read</span>
            {model.collisionCount > 0 ? (
              <span className="text-[var(--status-failed)]">● live collision</span>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
});
