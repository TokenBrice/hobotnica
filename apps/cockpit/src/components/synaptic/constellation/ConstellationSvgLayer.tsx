import { useId, useMemo } from "react";

import {
  chamferedPolygonAttr,
  commandBezel,
  commandSightlines,
  commandVector,
  computeInspectorTetherRoute,
  computeRepoSightlineArc,
  computeSatelliteCalloutLayout,
  worldToScreen,
  type CollisionPillLayout,
  type StarCamera,
  type StarPaintLabels,
} from "./constellationGeometry.ts";
import { STAR_LOGO_BOX_RATIO, STAR_LOGO_CLIP_INSET } from "./constellationPainter.ts";
import {
  isDenseSwarmSystem,
  resolveMarkAnchor,
  type ConstellationScene,
  type OrbitalFrame,
  type StarPoint,
  type StarScreenRect,
} from "./constellationScene.ts";

function starPolygonPoints(cx: number, cy: number, outerR: number, innerR: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const angle = (i * Math.PI) / 4 - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    pts.push(`${(cx + Math.cos(angle) * r).toFixed(1)},${(cy + Math.sin(angle) * r).toFixed(1)}`);
  }
  return pts.join(" ");
}

function diamondPolygonPoints(cx: number, cy: number, radius: number): string {
  return `${cx},${cy - radius} ${cx + radius},${cy} ${cx},${cy + radius} ${cx - radius},${cy}`;
}

function svgBracketPath(center: StarPoint, half: number): string {
  const arm = Math.max(6, half * 0.36);
  const { x, y } = center;
  return [
    `M ${x - half} ${y - half + arm} V ${y - half} H ${x - half + arm}`,
    `M ${x + half - arm} ${y - half} H ${x + half} V ${y - half + arm}`,
    `M ${x + half} ${y + half - arm} V ${y + half} H ${x + half - arm}`,
    `M ${x - half + arm} ${y + half} H ${x - half} V ${y + half - arm}`,
  ].join(" ");
}

function svgTargetCrosshairPath(center: StarPoint, half: number): string {
  const inner = half + 2;
  const outer = half + 8;
  const { x, y } = center;
  return [
    `M ${x} ${y - outer} V ${y - inner}`,
    `M ${x + inner} ${y} H ${x + outer}`,
    `M ${x} ${y + inner} V ${y + outer}`,
    `M ${x - outer} ${y} H ${x - inner}`,
  ].join(" ");
}

function svgCoreCrosshairPath(center: StarPoint, coreRadius: number): string {
  const r0 = coreRadius + 3;
  const r1 = coreRadius + 8;
  const { x, y } = center;
  return [
    `M ${x} ${y - r1} V ${y - r0}`,
    `M ${x + r0} ${y} H ${x + r1}`,
    `M ${x} ${y + r0} V ${y + r1}`,
    `M ${x - r1} ${y} H ${x - r0}`,
  ].join(" ");
}

/** Static SVG tier for Stealth HUD, forced colors, or a missing 2D canvas. */
export function ConstellationSvgLayer({
  scene,
  frame,
  camera,
  stageWidth,
  stageHeight,
  selectedId,
  selectedThread,
  focusedMarkId,
  hoveredId,
  hoveredThreadId,
  labels,
  logoUrlsByProjectId,
  portraitUrlsByThreadId,
  onPortraitError,
  collisionPillLayout,
  plateRects,
  inspectorPort,
  inspectorPortEdge,
}: {
  readonly scene: ConstellationScene;
  readonly frame: OrbitalFrame;
  readonly camera: StarCamera;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly selectedId: string | null;
  readonly selectedThread: string | null;
  readonly focusedMarkId: string | null;
  readonly hoveredId: string | null;
  readonly hoveredThreadId: string | null;
  readonly labels: StarPaintLabels;
  readonly logoUrlsByProjectId: ReadonlyMap<string, string>;
  readonly portraitUrlsByThreadId?: ReadonlyMap<string, string>;
  readonly onPortraitError?: (threadId: string, url: string) => void;
  /** Shared with the pointer hit test and the keyboard layer, which place the same pills. */
  readonly collisionPillLayout: CollisionPillLayout;
  readonly plateRects: ReadonlyArray<StarScreenRect>;
  readonly inspectorPort: StarPoint | null;
  readonly inspectorPortEdge: "left" | "top";
}) {
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const selectedAnchor =
    selectedId !== null ? resolveMarkAnchor(scene, frame, selectedId, camera.zoom) : null;
  const selectedScreen =
    selectedAnchor !== null ? worldToScreen(selectedAnchor.point, camera) : null;

  const collisionPills = useMemo(() => {
    return collisionPillLayout.pills.map((pill) => ({
      id: pill.id,
      dimmed: selectedThread !== null && selectedThread !== pill.threadId,
      selected: selectedId === pill.id,
      midScreen: pill.midScreen,
      rect: pill.rect,
      pathText: pill.pathText,
    }));
  }, [selectedId, selectedThread, collisionPillLayout]);

  const { callouts: satelliteCallouts, urgentBadges } = useMemo(() => {
    return computeSatelliteCalloutLayout(
      scene,
      frame,
      camera,
      stageWidth,
      stageHeight,
      collisionPillLayout,
      {
        selectedId,
        selectedThreadId: selectedThread,
        focusedId: focusedMarkId,
        hoveredId,
        hoveredThreadId,
        labels,
      },
    );
  }, [
    camera,
    focusedMarkId,
    frame,
    hoveredId,
    hoveredThreadId,
    labels,
    scene,
    selectedId,
    selectedThread,
    stageHeight,
    stageWidth,
    collisionPillLayout,
  ]);

  const tetherRoute = useMemo(() => {
    if (selectedAnchor === null || selectedScreen === null || inspectorPort === null) {
      return null;
    }
    return computeInspectorTetherRoute(
      selectedScreen,
      selectedAnchor.half,
      inspectorPort,
      plateRects,
      stageWidth,
      stageHeight,
      inspectorPortEdge,
    );
  }, [
    inspectorPortEdge,
    inspectorPort,
    plateRects,
    stageHeight,
    stageWidth,
    selectedAnchor,
    selectedScreen,
  ]);

  const systemByThread = useMemo(
    () => new Map(scene.systems.map((sys) => [sys.threadId, sys])),
    [scene.systems],
  );
  const blueprintGridId = `${idPrefix}-blueprint-grid`;
  const collisionHatchId = `${idPrefix}-collision-hatch`;

  return (
    <svg
      className="syn-star-svg"
      data-slot="constellation-svg-fallback"
      viewBox={`0 0 ${stageWidth} ${stageHeight}`}
      aria-hidden="true"
    >
      <defs>
        <pattern
          id={blueprintGridId}
          width={48}
          height={48}
          patternUnits="userSpaceOnUse"
          data-slot="constellation-svg-blueprint-pattern"
        >
          <path d="M 48 0 L 0 0 0 48" className="syn-star-svg-grid-line" />
          <path d="M -3 0 H 3 M 0 -3 V 3" className="syn-star-svg-grid-cross" />
        </pattern>
        <pattern
          id={collisionHatchId}
          width={6}
          height={6}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
          data-slot="constellation-svg-collision-hatch"
        >
          <rect width={6} height={6} className="syn-star-svg-hatch-bg" />
          <line x1={0} y1={0} x2={0} y2={6} className="syn-star-svg-hatch-line" />
          <line x1={3} y1={0} x2={3} y2={6} className="syn-star-svg-hatch-accent" />
        </pattern>
      </defs>
      <rect
        x={0}
        y={0}
        width={stageWidth}
        height={stageHeight}
        fill={`url(#${blueprintGridId})`}
        className="syn-star-svg-blueprint-bg"
      />
      <g transform={`translate(${camera.panX} ${camera.panY}) scale(${camera.zoom})`}>
        {scene.repoLinks.map((link) => {
          const fromSys = systemByThread.get(link.fromThreadId);
          const toSys = systemByThread.get(link.toThreadId);
          if (fromSys === undefined || toSys === undefined) return null;
          const arc = computeRepoSightlineArc(link, fromSys.coreRadius, toSys.coreRadius);
          if (arc === null) return null;
          return (
            <g key={link.id} className="syn-star-svg-repo-group">
              <path d={arc.arcPath} className="syn-star-svg-repo-link" />
              <path d={arc.chevronPath} className="syn-star-svg-repo-chevron" />
            </g>
          );
        })}
        {commandSightlines(scene, camera, plateRects).map(({ link, arcs, arrow }) => {
          const vector = commandVector(link, selectedThread, hoveredThreadId);
          const start = arcs[0]!.start;
          const path = `M ${start.x} ${start.y} ${arcs.map(({ control, end }) => `Q ${control.x} ${control.y} ${end.x} ${end.y}`).join(" ")}`;
          const points = arrow?.map((p) => `${p.x},${p.y}`).join(" ");
          return (
            <g
              key={link.id}
              className="syn-star-svg-command"
              data-kind={link.kind}
              data-active-watch={link.activeWatch}
              data-dimmed={vector.dimmed ? "true" : undefined}
              strokeWidth={vector.width}
              opacity={vector.alpha}
            >
              {link.activeWatch ? (
                <g
                  className="syn-star-svg-watch-halo"
                  strokeWidth={vector.haloWidth}
                  opacity={vector.haloAlpha}
                >
                  <path d={path} />
                  <polyline points={points} />
                </g>
              ) : null}
              <path d={path} strokeDasharray={vector.dash.join(" ") || undefined} />
              {points !== undefined ? <polyline points={points} /> : null}
            </g>
          );
        })}
        {frame.systems.map((liveSys, sysIndex) => {
          const sys = liveSys.mark;
          const bezel = sys.chiefOfStaffScope === null ? null : commandBezel(sys);
          const isSelected = selectedThread === sys.threadId;
          const dimmed = selectedThread !== null && !isSelected;
          const portraitUrl =
            sys.chiefOfStaffScope !== null ? portraitUrlsByThreadId?.get(sys.threadId) : undefined;
          const logoUrl = logoUrlsByProjectId.get(sys.projectId);
          const clipR = Math.max(4, sys.coreRadius - STAR_LOGO_CLIP_INSET);
          const logoBox = clipR * STAR_LOGO_BOX_RATIO;
          const logoClipId = `${idPrefix}-star-logo-${sysIndex}`;
          return (
            <g
              key={sys.id}
              className="syn-star-svg-system"
              data-severity={sys.severity}
              data-dimmed={dimmed ? "true" : undefined}
            >
              {sys.shellRadii.length === 0 && bezel === null ? (
                <circle
                  cx={sys.center.x}
                  cy={sys.center.y}
                  r={sys.coronaRadius}
                  className="syn-star-svg-corona"
                />
              ) : (
                sys.shellRadii.map((r, shellIndex) => (
                  <circle
                    key={r}
                    cx={sys.center.x}
                    cy={sys.center.y}
                    r={r}
                    className="syn-star-svg-orbit"
                    data-ring-tier={shellIndex === 0 ? "inner" : "outer"}
                  />
                ))
              )}
              {bezel === null ? (
                <path
                  d={svgCoreCrosshairPath(sys.center, sys.coreRadius)}
                  className="syn-star-svg-crosshair"
                />
              ) : (
                <g className="syn-star-svg-bezel" data-scope={sys.chiefOfStaffScope}>
                  <circle
                    cx={sys.center.x}
                    cy={sys.center.y}
                    r={bezel.radius}
                    strokeDasharray={bezel.dash.join(" ")}
                    strokeDashoffset={bezel.offset}
                  />
                  {bezel.inner !== null ? (
                    <circle
                      cx={sys.center.x}
                      cy={sys.center.y}
                      r={bezel.inner}
                      className="syn-star-svg-apex"
                    />
                  ) : null}
                  {bezel.ticks.map((tick) => (
                    <polyline
                      key={`${tick[1].x}:${tick[1].y}`}
                      points={tick.map((p) => `${p.x},${p.y}`).join(" ")}
                    />
                  ))}
                </g>
              )}
              <circle
                cx={sys.center.x}
                cy={sys.center.y}
                r={sys.coreRadius}
                className="syn-star-svg-core"
                data-selected={isSelected ? "true" : undefined}
              />
              {portraitUrl !== undefined ? (
                <>
                  <clipPath id={logoClipId}>
                    <circle cx={sys.center.x} cy={sys.center.y} r={clipR} />
                  </clipPath>
                  <image
                    href={portraitUrl}
                    x={sys.center.x - clipR}
                    y={sys.center.y - clipR}
                    width={clipR * 2}
                    height={clipR * 2}
                    preserveAspectRatio="xMidYMid slice"
                    clipPath={`url(#${logoClipId})`}
                    className="syn-star-svg-portrait"
                    data-slot="constellation-svg-portrait"
                    onError={() => onPortraitError?.(sys.threadId, portraitUrl)}
                  />
                </>
              ) : logoUrl !== undefined ? (
                <>
                  <clipPath id={logoClipId}>
                    <circle cx={sys.center.x} cy={sys.center.y} r={clipR} />
                  </clipPath>
                  <image
                    href={logoUrl}
                    x={sys.center.x - logoBox / 2}
                    y={sys.center.y - logoBox / 2}
                    width={logoBox}
                    height={logoBox}
                    preserveAspectRatio="xMidYMid meet"
                    clipPath={`url(#${logoClipId})`}
                    data-slot="constellation-svg-logo"
                  />
                </>
              ) : (
                <polygon
                  points={starPolygonPoints(
                    sys.center.x,
                    sys.center.y,
                    sys.coreRadius * 0.62,
                    sys.coreRadius * 0.21,
                  )}
                  className="syn-star-svg-emblem"
                />
              )}
              {liveSys.collisions.map((chord) => (
                <g key={chord.mark.id} className="syn-star-svg-collision-group">
                  {chord.segments.map((seg) => {
                    const segD = `M ${seg.from.x} ${seg.from.y} Q ${seg.control.x} ${seg.control.y} ${seg.to.x} ${seg.to.y}`;
                    return (
                      <g key={`${seg.from.x}:${seg.from.y}:${seg.to.x}:${seg.to.y}`}>
                        <path d={segD} className="syn-star-svg-collision-outer" />
                        <path d={segD} className="syn-star-svg-collision" />
                      </g>
                    );
                  })}
                </g>
              ))}
              {liveSys.satellites.map((liveSat) => {
                const denseSwarm = isDenseSwarmSystem(sys.satellites.length);
                const isAttention =
                  liveSat.mark.state === "needs_you" || liveSat.mark.state === "paused";
                const isFailed = liveSat.mark.state === "failed";
                const { x, y } = liveSat.point;
                const r =
                  liveSat.mark.parentSeatId !== null
                    ? denseSwarm
                      ? 3.5
                      : 4.5
                    : denseSwarm
                      ? 4.5
                      : 6;
                const xR = denseSwarm ? 2.2 : 3;
                return (
                  <g
                    key={liveSat.mark.id}
                    className="syn-star-svg-sat"
                    data-state={liveSat.mark.state}
                  >
                    {liveSat.mark.parentSeatId !== null ? (
                      <circle
                        cx={liveSat.center.x}
                        cy={liveSat.center.y}
                        r={liveSat.mark.orbitRadius}
                        className="syn-star-svg-moon-orbit"
                      />
                    ) : null}
                    {isAttention ? (
                      <polygon
                        points={diamondPolygonPoints(x, y, denseSwarm ? 5.5 : 7)}
                        className="syn-star-svg-beacon"
                      />
                    ) : isFailed ? (
                      <>
                        <circle
                          cx={x}
                          cy={y}
                          r={r + (denseSwarm ? 2 : 2.5)}
                          className="syn-star-svg-failed-ring"
                        />
                        <circle cx={x} cy={y} r={r} className="syn-star-svg-failed-dot" />
                        <path
                          d={`M ${x - xR} ${y - xR} L ${x + xR} ${y + xR} M ${x + xR} ${y - xR} L ${x - xR} ${y + xR}`}
                          className="syn-star-svg-failed-x"
                        />
                      </>
                    ) : (
                      <circle cx={x} cy={y} r={r} style={{ fill: liveSat.mark.providerColorVar }} />
                    )}
                  </g>
                );
              })}
              {sys.overflowCollision !== null ? (
                <g
                  className="syn-star-svg-overflow-collision"
                  data-slot="constellation-svg-overflow-collision"
                  data-collision-count={sys.overflowCollision.collisionCount}
                >
                  <polygon
                    points={chamferedPolygonAttr(
                      sys.overflowCollision.point.x - 13,
                      sys.overflowCollision.point.y - 9,
                      26,
                      18,
                      4,
                    )}
                    fill={`url(#${collisionHatchId})`}
                    className="syn-star-svg-overflow-collision-pill"
                  />
                  <text
                    x={sys.overflowCollision.point.x}
                    y={sys.overflowCollision.point.y + 3.5}
                    textAnchor="middle"
                    className="syn-star-svg-overflow-collision-text"
                  >
                    !{sys.overflowCollision.collisionCount}
                  </text>
                </g>
              ) : null}
              {sys.overflow !== null ? (
                <g
                  className="syn-star-svg-overflow"
                  data-slot="constellation-svg-overflow"
                  data-has-collision={sys.overflowCollision !== null ? "true" : undefined}
                >
                  <rect
                    x={sys.overflow.point.x - 18}
                    y={sys.overflow.point.y - 10}
                    width={36}
                    height={20}
                    rx={5}
                    className="syn-star-svg-overflow-pill"
                  />
                  <text
                    x={sys.overflow.point.x}
                    y={sys.overflow.point.y + 3.5}
                    textAnchor="middle"
                    className="syn-star-svg-overflow-text"
                  >
                    +{sys.overflow.count}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })}
      </g>
      {collisionPills.map((pill) => {
        const cx = pill.rect.x + pill.rect.w / 2;
        const cy = pill.rect.y + pill.rect.h / 2;
        const shifted = Math.hypot(cx - pill.midScreen.x, cy - pill.midScreen.y) > 8;
        return (
          <g
            key={pill.id}
            className="syn-star-svg-collision-pill-group"
            data-dimmed={pill.dimmed ? "true" : undefined}
            data-selected={pill.selected ? "true" : undefined}
          >
            {shifted ? (
              <line
                x1={pill.midScreen.x}
                y1={pill.midScreen.y}
                x2={cx}
                y2={cy}
                className="syn-star-svg-collision-leader"
              />
            ) : null}
            <polygon
              points={chamferedPolygonAttr(pill.rect.x, pill.rect.y, pill.rect.w, pill.rect.h, 5)}
              fill={`url(#${collisionHatchId})`}
              className="syn-star-svg-collision-pill"
              data-slot="constellation-svg-collision-pill"
            />
            <text
              x={cx}
              y={pill.rect.y + 10}
              textAnchor="middle"
              className="syn-star-svg-collision-label"
            >
              {labels.sharedEdit}
            </text>
            <text
              x={cx}
              y={pill.rect.y + 21}
              textAnchor="middle"
              className="syn-star-svg-collision-path"
            >
              {pill.pathText}
            </text>
          </g>
        );
      })}
      {satelliteCallouts.map((callout) => (
        <g
          key={callout.id}
          className="syn-star-svg-sat-label"
          data-slot="constellation-svg-sat-label"
          data-sat-id={callout.id}
          data-tone={
            callout.isFailed
              ? "failed"
              : callout.isAttention
                ? "attention"
                : callout.isInteractive
                  ? "interactive"
                  : "default"
          }
          data-dimmed={callout.dimmed ? "true" : undefined}
        >
          <rect
            x={callout.rect.x}
            y={callout.rect.y}
            width={callout.rect.w}
            height={callout.rect.h}
            rx={4}
            className="syn-star-svg-sat-label-pill"
          />
          <text
            x={callout.rect.x + callout.padX}
            y={callout.rect.y + callout.rect.h / 2 + 3.5}
            className="syn-star-svg-sat-label-text"
            data-moon={callout.isMoon ? "true" : undefined}
          >
            {callout.text}
          </text>
        </g>
      ))}
      {urgentBadges.map((badge) => (
        <g
          key={badge.id}
          className="syn-star-svg-sat-label"
          data-slot="constellation-svg-urgent-overflow"
          data-thread-id={badge.threadId}
          data-hidden-urgent-count={badge.count}
          data-tone={badge.hasFailed ? "failed" : "attention"}
          data-dimmed={badge.dimmed ? "true" : undefined}
        >
          <rect
            x={badge.rect.x}
            y={badge.rect.y}
            width={badge.rect.w}
            height={badge.rect.h}
            rx={4}
            className="syn-star-svg-sat-label-pill"
          />
          <text
            x={badge.rect.x + badge.padX}
            y={badge.rect.y + badge.rect.h / 2 + 3.5}
            className="syn-star-svg-sat-label-text"
            data-moon="true"
          >
            {badge.text}
          </text>
        </g>
      ))}
      {selectedAnchor !== null && selectedScreen !== null ? (
        <g className="syn-star-svg-target" data-slot="constellation-svg-target">
          <path
            d={svgBracketPath(selectedScreen, selectedAnchor.half)}
            className="syn-star-svg-bracket"
            data-slot="constellation-svg-bracket"
          />
          <path
            d={svgTargetCrosshairPath(selectedScreen, selectedAnchor.half)}
            className="syn-star-svg-target-crosshair"
            data-slot="constellation-svg-target-crosshair"
          />
        </g>
      ) : null}
      {tetherRoute !== null ? (
        <g
          className="syn-star-svg-tether-group"
          data-slot="constellation-svg-tether"
          data-anchor-edge={tetherRoute.anchorEdge}
        >
          <path d={tetherRoute.svgPath} className="syn-star-svg-tether-halo" />
          <path d={tetherRoute.svgPath} className="syn-star-svg-tether" />
          <circle
            cx={tetherRoute.port.x}
            cy={tetherRoute.port.y}
            r={3.2}
            className="syn-star-svg-tether-port"
          />
        </g>
      ) : null}
    </svg>
  );
}
