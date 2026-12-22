import type { WireSubagentWorkingSetOp } from "@hobotnica/contracts/cockpitWireTypes";
import { memo, useMemo, useState, type CSSProperties } from "react";

import { useT, type Translator } from "../../i18n/index.ts";
import type { FleetAgentEntry } from "../../state/fleetReducer.ts";
import {
  detectWorkingSetCollisions,
  type WorkingSetCollision,
} from "../../state/subagentDetails.ts";
import { splitPathParts } from "../../state/formatHelpers.ts";
import { normalizeWorkingPath } from "../../state/valueHelpers.ts";
import { resolveSeatColorVar, seatColorStyle } from "./SynapticWaveGraph.tsx";

export interface WorkingSetMatrixProps {
  readonly agents: ReadonlyArray<FleetAgentEntry>;
  readonly inspectedKey: string | null;
  readonly onSelectSeat: (agent: FleetAgentEntry) => void;
}

const MATRIX_FILE_LIMIT = 8;
const CHURN_W = 44;
const CHURN_H = 10;
const RECENCY_MIN_OPACITY = 0.45;

type MatrixOp = "write" | "read";
type MatrixGlyph = "active-write" | "earlier-write" | "read" | "collision";
type TouchOp = WireSubagentWorkingSetOp;

interface SeatTouch {
  readonly counts: Readonly<Record<TouchOp, number>>;
  readonly writes: number;
  readonly reads: number;
  readonly lastAt: number;
}

interface WorkingSetMatrixRow {
  readonly path: string;
  readonly touchesByKey: ReadonlyMap<string, SeatTouch>;
  readonly writeCount: number;
  readonly totalTouches: number;
  readonly lastAt: number;
  readonly collidingKeys: ReadonlyArray<string>;
}

interface WorkingSetMatrixModel {
  readonly rows: ReadonlyArray<WorkingSetMatrixRow>;
  readonly seats: ReadonlyArray<FleetAgentEntry>;
  readonly totalFiles: number;
  readonly collisionCount: number;
  /** Touches on the wave's hottest file; every churn sparkbar is normalized to it. */
  readonly hottestTouches: number;
  readonly oldestAt: number;
  readonly newestAt: number;
}

const EMPTY_COUNTS: Readonly<Record<TouchOp, number>> = {
  edit: 0,
  write: 0,
  read: 0,
  search: 0,
  exec: 0,
};

// Mirrors detectWorkingSetCollisions' path normalization so collision paths match matrix rows.
function normalizePath(rawPath: string): string | null {
  const normalized = normalizeWorkingPath(rawPath);
  return normalized.length > 0 ? normalized : null;
}

function addTouch(touch: SeatTouch | undefined, op: TouchOp, at: number): SeatTouch {
  const counts = { ...(touch?.counts ?? EMPTY_COUNTS), [op]: (touch?.counts[op] ?? 0) + 1 };
  const write = op === "edit" || op === "write";
  return {
    counts,
    writes: (touch?.writes ?? 0) + (write ? 1 : 0),
    reads: (touch?.reads ?? 0) + (write ? 0 : 1),
    lastAt: Math.max(touch?.lastAt ?? Number.NEGATIVE_INFINITY, at),
  };
}

/** Folds every working-set op (edit, write, read, search, exec) into per-(path, seat) touches. */
function buildWorkingSetMatrix(
  agents: ReadonlyArray<FleetAgentEntry>,
  collisionsByAgentKey: ReadonlyMap<string, ReadonlyArray<WorkingSetCollision>>,
  limit = MATRIX_FILE_LIMIT,
): WorkingSetMatrixModel {
  const files = new Map<string, Map<string, SeatTouch>>();
  for (const agent of agents) {
    for (const entry of agent.workingSet) {
      const path = normalizePath(entry.path);
      if (path === null) continue;
      let touches = files.get(path);
      if (touches === undefined) {
        touches = new Map();
        files.set(path, touches);
      }
      const at = Number.isFinite(entry.at) ? entry.at : 0;
      touches.set(agent.key, addTouch(touches.get(agent.key), entry.op, at));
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
    .map(([path, touchesByKey]): WorkingSetMatrixRow => {
      let writeCount = 0;
      let totalTouches = 0;
      let lastAt = 0;
      for (const touch of touchesByKey.values()) {
        if (touch.writes > 0) writeCount += 1;
        totalTouches += touch.writes + touch.reads;
        lastAt = Math.max(lastAt, touch.lastAt);
      }
      return {
        path,
        touchesByKey,
        writeCount,
        totalTouches,
        lastAt,
        collidingKeys: collidingKeysByPath.get(path) ?? [],
      };
    })
    .toSorted(
      (left, right) =>
        Number(right.collidingKeys.length > 0) - Number(left.collidingKeys.length > 0) ||
        Number(right.writeCount > 0) - Number(left.writeCount > 0) ||
        right.writeCount - left.writeCount ||
        right.touchesByKey.size - left.touchesByKey.size ||
        right.lastAt - left.lastAt ||
        left.path.localeCompare(right.path),
    );

  const rows = ranked.slice(0, limit);
  const seats = agents.filter((agent) => rows.some((row) => row.touchesByKey.has(agent.key)));
  const cellTimes = rows.flatMap((row) => [...row.touchesByKey.values()].map((t) => t.lastAt));
  return {
    rows,
    seats,
    totalFiles: ranked.length,
    collisionCount: ranked.filter((row) => row.collidingKeys.length > 0).length,
    hottestTouches: Math.max(0, ...ranked.map((row) => row.totalTouches)),
    oldestAt: cellTimes.length === 0 ? 0 : Math.min(...cellTimes),
    newestAt: cellTimes.length === 0 ? 0 : Math.max(...cellTimes),
  };
}

/** Maps a touch time onto 0.45..1 between the matrix's oldest and newest touch; no clock involved. */
function recencyOpacity(at: number, oldestAt: number, newestAt: number): number {
  if (!(newestAt > oldestAt)) return 1;
  const ratio = Math.min(1, Math.max(0, (at - oldestAt) / (newestAt - oldestAt)));
  return Math.round((RECENCY_MIN_OPACITY + (1 - RECENCY_MIN_OPACITY) * ratio) * 100) / 100;
}

function resolveGlyph(touch: SeatTouch, seat: FleetAgentEntry, colliding: boolean): MatrixGlyph {
  if (colliding) return "collision";
  if (touch.writes === 0) return "read";
  return seat.isActive ? "active-write" : "earlier-write";
}

function describeTouch(touch: SeatTouch, t: Translator): string {
  const edits = touch.counts.edit + touch.counts.write;
  const { read, search, exec } = touch.counts;
  const parts = [
    edits > 0
      ? edits === 1
        ? t("{count} edit", { count: edits })
        : t("{count} edits", { count: edits })
      : null,
    read > 0
      ? read === 1
        ? t("{count} read", { count: read })
        : t("{count} reads", { count: read })
      : null,
    search > 0
      ? search === 1
        ? t("{count} search", { count: search })
        : t("{count} searches", { count: search })
      : null,
    exec > 0 ? t("{count} exec", { count: exec }) : null,
  ];
  return parts.filter((part) => part !== null).join(", ");
}

function MatrixGlyphIcon({ glyph }: { readonly glyph: MatrixGlyph }) {
  if (glyph === "collision") {
    return (
      <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true" data-glyph-svg={glyph}>
        <polygon points="4.5,2 8,7 4.5,12 1,7" className="syn-matrix-glyph-fill" />
        <polygon points="9.5,2 13,7 9.5,12 6,7" className="syn-matrix-glyph-line" />
      </svg>
    );
  }
  if (glyph === "read") {
    return (
      <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true" data-glyph-svg={glyph}>
        <rect x={4} y={4} width={6} height={6} className="syn-matrix-glyph-line" />
      </svg>
    );
  }
  return (
    <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true" data-glyph-svg={glyph}>
      <polygon
        points="7,1.5 12.5,7 7,12.5 1.5,7"
        className={glyph === "active-write" ? "syn-matrix-glyph-fill" : "syn-matrix-glyph-line"}
      />
    </svg>
  );
}

function ChurnSparkbar({
  row,
  seats,
  hottestTouches,
}: {
  readonly row: WorkingSetMatrixRow;
  readonly seats: ReadonlyArray<FleetAgentEntry>;
  readonly hottestTouches: number;
}) {
  const t = useT("fleet");
  const scale = hottestTouches > 0 ? CHURN_W / hottestTouches : 0;
  let writeX = 0;
  let readX = 0;
  const writes: Array<{ key: string; x: number; width: number; color: string }> = [];
  const reads: Array<{ key: string; x: number; width: number; color: string }> = [];
  let writeTotal = 0;
  let readTotal = 0;
  for (const seat of seats) {
    const touch = row.touchesByKey.get(seat.key);
    if (touch === undefined) continue;
    const color = resolveSeatColorVar(seat);
    writeTotal += touch.writes;
    readTotal += touch.reads;
    if (touch.writes > 0) {
      const width = touch.writes * scale;
      writes.push({ key: seat.key, x: writeX, width, color });
      writeX += width;
    }
    if (touch.reads > 0) {
      const width = touch.reads * scale;
      reads.push({ key: seat.key, x: readX, width, color });
      readX += width;
    }
  }
  const round = (value: number) => Math.round(value * 100) / 100;
  return (
    <svg
      role="img"
      aria-label={t("Churn {edits}, {reads}", {
        edits:
          writeTotal === 1
            ? t("{count} edit", { count: writeTotal })
            : t("{count} edits", { count: writeTotal }),
        reads:
          readTotal === 1
            ? t("{count} read", { count: readTotal })
            : t("{count} reads", { count: readTotal }),
      })}
      data-churn-sparkbar={row.totalTouches}
      width={CHURN_W}
      height={CHURN_H}
      viewBox={`0 0 ${CHURN_W} ${CHURN_H}`}
      shapeRendering="crispEdges"
      className="syn-matrix-churn"
    >
      <rect x={0} y={0} width={CHURN_W} height={CHURN_H} className="syn-matrix-churn-track" />
      {writes.map((segment) => (
        <rect
          key={`w:${segment.key}`}
          data-churn-seat={segment.key}
          data-churn-op="write"
          x={round(segment.x)}
          y={0}
          width={Math.max(1, round(segment.width))}
          height={6}
          fill={segment.color}
        />
      ))}
      {reads.map((segment) => (
        <rect
          key={`r:${segment.key}`}
          data-churn-seat={segment.key}
          data-churn-op="read"
          x={round(segment.x)}
          y={7}
          width={Math.max(1, round(segment.width))}
          height={3}
          fill={segment.color}
          fillOpacity={0.5}
        />
      ))}
    </svg>
  );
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
  const { dir, base } = splitPathParts(path);
  return { dir, name: base };
}

export const WorkingSetMatrix = memo(function WorkingSetMatrix({
  agents,
  inspectedKey,
  onSelectSeat,
}: WorkingSetMatrixProps) {
  const t = useT("fleet");
  const [expanded, setExpanded] = useState(false);
  const model = useMemo(
    () =>
      buildWorkingSetMatrix(
        agents,
        detectWorkingSetCollisions(agents, { includeCompleted: false }),
        expanded ? Number.POSITIVE_INFINITY : MATRIX_FILE_LIMIT,
      ),
    [agents, expanded],
  );
  const agentsByKey = useMemo(() => new Map(agents.map((agent) => [agent.key, agent])), [agents]);
  const hiddenFiles = model.totalFiles - model.rows.length;
  const hiddenCollisions =
    model.collisionCount - model.rows.filter((row) => row.collidingKeys.length > 0).length;

  const selectNextColliding = (row: WorkingSetMatrixRow) => {
    const index = inspectedKey === null ? -1 : row.collidingKeys.indexOf(inspectedKey);
    const nextKey = row.collidingKeys[(index + 1) % row.collidingKeys.length];
    const agent = nextKey === undefined ? undefined : agentsByKey.get(nextKey);
    if (agent !== undefined) onSelectSeat(agent);
  };

  return (
    <section aria-label={t("Working set matrix")} data-working-set-matrix="" className="syn-matrix">
      <div className="flex items-center gap-2">
        <span className="syn-section-title">{t("Working set")}</span>
        {model.totalFiles > 0 ? (
          <span className="tabular-nums truncate font-mono text-2xs text-[var(--ink-muted)]">
            {model.totalFiles === 1
              ? t("{count} file", { count: model.totalFiles })
              : t("{count} files", { count: model.totalFiles })}
            {model.collisionCount > 0 ? (
              <span className="text-[var(--status-failed)]">
                {" "}
                ·{" "}
                {model.collisionCount === 1
                  ? t("{count} collision", { count: model.collisionCount })
                  : t("{count} collisions", { count: model.collisionCount })}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {model.rows.length === 0 ? (
        <p data-working-set-empty="" className="syn-matrix-empty">
          {t("No file touches recorded in this wave yet")}
        </p>
      ) : (
        <>
          <div className="syn-matrix-scroll">
            <table className="syn-matrix-table">
              <thead>
                <tr>
                  <th scope="col" className="syn-matrix-file-cell">
                    {t("File")}
                  </th>
                  {model.seats.map((seat) => (
                    <th key={seat.key} scope="col" className="syn-matrix-seat-head">
                      <button
                        type="button"
                        data-matrix-seat={seat.key}
                        aria-current={seat.key === inspectedKey ? "true" : undefined}
                        aria-label={t("Inspect {title}", { title: seat.title })}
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
                      <ChurnSparkbar
                        row={row}
                        seats={model.seats}
                        hottestTouches={model.hottestTouches}
                      />
                      <span className="syn-matrix-file-path">
                        <span className="syn-matrix-file-name">{name}</span>
                        {dir ? <span className="syn-matrix-file-dir"> {dir}</span> : null}
                      </span>
                      {colliding ? (
                        <span className="syn-collision-badge">{t("COLLISION")}</span>
                      ) : null}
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
                            title={t("{path}: edited by {count} live seats", {
                              path: row.path,
                              count: row.collidingKeys.length,
                            })}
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
                        const touch = row.touchesByKey.get(seat.key);
                        const seatColliding = row.collidingKeys.includes(seat.key);
                        if (touch === undefined) {
                          return <td key={seat.key} className="syn-matrix-cell" />;
                        }
                        const op: MatrixOp = touch.writes > 0 ? "write" : "read";
                        const glyph = resolveGlyph(touch, seat, seatColliding);
                        const opacity = recencyOpacity(
                          touch.lastAt,
                          model.oldestAt,
                          model.newestAt,
                        );
                        const summary = describeTouch(touch, t);
                        return (
                          <td key={seat.key} className="syn-matrix-cell">
                            <button
                              type="button"
                              data-matrix-dot={`${seat.key}:${row.path}`}
                              data-op={op}
                              data-glyph={glyph}
                              data-recency={opacity}
                              data-collision={seatColliding ? "true" : undefined}
                              aria-current={seat.key === inspectedKey ? "true" : undefined}
                              aria-label={
                                op === "write"
                                  ? t("{title} edited {path} ({summary})", {
                                      title: seat.title,
                                      path: row.path,
                                      summary,
                                    })
                                  : t("{title} read {path} ({summary})", {
                                      title: seat.title,
                                      path: row.path,
                                      summary,
                                    })
                              }
                              title={`${seat.title}: ${summary}`}
                              onClick={() => onSelectSeat(seat)}
                              className="syn-matrix-dot"
                              style={
                                {
                                  ...seatColorStyle(resolveSeatColorVar(seat)),
                                  "--syn-matrix-recency": String(opacity),
                                } as CSSProperties
                              }
                            >
                              <MatrixGlyphIcon glyph={glyph} />
                            </button>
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
            {model.totalFiles > MATRIX_FILE_LIMIT ? (
              <button
                type="button"
                data-matrix-more=""
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="cursor-pointer font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
              >
                {expanded
                  ? t("Show fewer")
                  : hiddenFiles === 1
                    ? t("+{count} more file", { count: hiddenFiles })
                    : t("+{count} more files", { count: hiddenFiles })}
                {hiddenCollisions > 0 ? (
                  <span data-matrix-more-collisions="" className="text-[var(--status-failed)]">
                    {" · "}
                    {hiddenCollisions === 1
                      ? t("{count} collision", { count: hiddenCollisions })
                      : t("{count} collisions", { count: hiddenCollisions })}
                  </span>
                ) : null}
              </button>
            ) : null}
            <span>{t("◆ live write")}</span>
            <span>{t("◇ earlier write")}</span>
            <span>{t("▫ read · search")}</span>
            {model.collisionCount > 0 ? (
              <span className="syn-matrix-legend-collision">{t("◆◇ live collision")}</span>
            ) : null}
            <span className="syn-matrix-legend-dim">{t("faded · older touch")}</span>
          </div>
        </>
      )}
    </section>
  );
});
