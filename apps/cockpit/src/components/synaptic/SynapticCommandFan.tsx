import { useT } from "../../i18n/index.ts";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

import "../../styles/synaptic-fan.css";
import { triggerHudImpulse } from "../../state/hudImpulse.ts";
import { FAN_ANGLES, type FanItemId } from "./synapticFan.ts";

export interface SynapticCommandFanItem {
  readonly id: FanItemId;
  readonly label: string;
  readonly hint: string;
  readonly current: boolean;
  readonly pressed?: boolean;
  readonly disabled: boolean;
  readonly badge: string | null;
}

export interface SynapticCommandFanProps {
  readonly id: string;
  readonly items: ReadonlyArray<SynapticCommandFanItem>;
  readonly highlighted: FanItemId | null;
  readonly autoFocusFirst: boolean;
  readonly returnFocusRef: RefObject<HTMLElement | null>;
  readonly onActivate: (id: FanItemId) => void;
  readonly onDismiss: () => void;
}

// Fan box is 360 x 340 with the crest center at its lower-left origin.
const ORIGIN_X = 24;
const ORIGIN_Y = 340;
const ARM_LENGTHS = [296, 268, 244, 224, 208, 198] as const;
const LABEL_POSITIONS = [
  [18, 36],
  [82, 86],
  [134, 138],
  [176, 192],
  [202, 248],
  [212, 304],
] as const;
const LENS_ITEMS = new Set<FanItemId>(["constellation", "council", "grid", "triage"]);

const polar = (radius: number, deg: number) => {
  const rad = (deg * Math.PI) / 180;
  return [ORIGIN_X + Math.sin(rad) * radius, ORIGIN_Y - Math.cos(rad) * radius] as const;
};
const fmt = ([x, y]: readonly [number, number]) => `${x.toFixed(1)} ${y.toFixed(1)}`;

const RINGS = Array.from({ length: 20 }, (_, index) => 50 + index * 10);

const TICKS = Array.from({ length: 91 }, (_, deg) => {
  const outer = deg % 5 === 0 ? 130 : 122;
  return `M${fmt(polar(117, deg))}L${fmt(polar(outer, deg))}`;
}).join("");

const ARMS = FAN_ANGLES.map((angle, index) => {
  const length = ARM_LENGTHS[index] ?? 200;
  const wedgeStart = Math.max(0, angle - 7.5);
  const wedgeEnd = Math.min(90, angle + 7.5);
  const wedgeRadius = 212;
  const wA = polar(wedgeRadius, wedgeStart);
  const wB = polar(wedgeRadius, wedgeEnd);
  return {
    angle,
    d: `M${fmt(polar(22, angle))}Q${fmt(polar(length * 0.5, angle - 5))} ${fmt(polar(length, angle))}`,
    tendon: `M${fmt(polar(28, angle))}Q${fmt(polar(length * 0.52, angle - 7.5))} ${fmt(polar(length - 2, angle))}`,
    snapTick: `M${fmt(polar(112, angle))}L${fmt(polar(136, angle))}`,
    wedge: `M${ORIGIN_X} ${ORIGIN_Y}L${fmt(wA)}A${wedgeRadius} ${wedgeRadius} 0 0 1 ${fmt(wB)}Z`,
    node: polar(162, angle),
    tip: polar(length, angle),
  };
});

export function SynapticCommandFan({
  id,
  items,
  highlighted,
  autoFocusFirst,
  returnFocusRef,
  onActivate,
  onDismiss,
}: SynapticCommandFanProps) {
  const t = useT("shell");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [hoveredItem, setHoveredItem] = useState<FanItemId | null>(null);
  const activeArmId = highlighted ?? hoveredItem;
  const activeArmIndex =
    activeArmId === null ? -1 : items.findIndex((item) => item.id === activeArmId);
  const activeArm = activeArmIndex >= 0 ? ARMS[activeArmIndex] : undefined;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- fires finite Overdrive WAAPI target-lock impulse when the highlighted fan arm changes
  useEffect(() => {
    if (activeArmId !== null) {
      triggerHudImpulse(rootRef.current, "cyan", "lock");
    }
  }, [activeArmId]);

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- focus handoff into the fan and back to the trigger on unmount
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (autoFocusFirst) {
      root?.querySelector<HTMLButtonElement>("[data-fan-item]:not(:disabled)")?.focus({
        preventScroll: true,
      });
    }
    return () => {
      if (root?.contains(document.activeElement)) {
        returnFocusRef.current?.focus({ preventScroll: true });
      }
    };
  }, [autoFocusFirst, returnFocusRef]);

  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t("Dismiss commands")}
        data-fan-backdrop="true"
        className="syn-fan-backdrop"
        onClick={onDismiss}
      />
      <div
        ref={rootRef}
        id={id}
        role="group"
        aria-label={t("Commands")}
        data-highlighted={activeArmId ?? undefined}
        className="syn-fan"
      >
        <svg className="syn-fan-disc" aria-hidden="true" viewBox="0 0 360 340" fill="none">
          {RINGS.map((radius) => (
            <circle
              key={radius}
              cx={ORIGIN_X}
              cy={ORIGIN_Y}
              r={radius}
              className={radius % 40 === 0 ? "syn-fan-ring-major" : "syn-fan-ring"}
            />
          ))}
          <path d={TICKS} className="syn-fan-ticks" />
          {activeArm ? <path d={activeArm.wedge} className="syn-fan-wedge" /> : null}
          {activeArm ? (
            <text x={32} y={24} className="syn-fan-az">
              {`AZ ${String(Math.round(activeArm.angle)).padStart(3, "0")}° // LOCK`}
            </text>
          ) : null}
          {ARMS.map((arm, index) => {
            const itemId = items[index]?.id;
            const lit = itemId !== undefined && itemId === activeArmId;
            return (
              <g key={itemId ?? index} className="syn-fan-arm" data-lit={lit ? "true" : undefined}>
                <path d={arm.d} className="syn-fan-arm-glow" />
                <path d={arm.d} className="syn-fan-arm-core" />
                <path d={arm.tendon} data-fan-tendon={itemId} className="syn-fan-tendon-trail" />
                <path d={arm.snapTick} data-fan-snap-tick={itemId} className="syn-fan-snap-tick" />
                <circle cx={arm.node[0]} cy={arm.node[1]} r={3} className="syn-fan-node" />
                <circle
                  cx={arm.tip[0]}
                  cy={arm.tip[1]}
                  r={3.5}
                  data-fan-tip={itemId}
                  className="syn-fan-tip"
                />
              </g>
            );
          })}
          <circle cx={ORIGIN_X} cy={ORIGIN_Y} r={24} className="syn-fan-cancel" />
        </svg>
        {items.map((item, index) => {
          const [left, top] = LABEL_POSITIONS[index] ?? [0, 0];
          const position = { "--fan-x": `${left}px`, "--fan-y": `${top}px` } as CSSProperties;
          return (
            <button
              key={item.id}
              type="button"
              data-fan-item={item.id}
              data-lens-button={LENS_ITEMS.has(item.id) ? item.id : undefined}
              data-highlighted={item.id === highlighted ? "true" : undefined}
              aria-current={item.current ? "page" : undefined}
              aria-pressed={item.pressed}
              title={item.hint ? `${item.label} (${item.hint})` : item.label}
              disabled={item.disabled}
              className="syn-fan-item"
              style={position}
              onPointerEnter={() => setHoveredItem(item.id)}
              onPointerLeave={() =>
                setHoveredItem((current) => (current === item.id ? null : current))
              }
              onFocus={() => setHoveredItem(item.id)}
              onBlur={() => setHoveredItem((current) => (current === item.id ? null : current))}
              onClick={() => onActivate(item.id)}
            >
              <span className="syn-fan-item-label">{item.label}</span>
              {item.badge !== null ? (
                <span
                  className="syn-fan-item-badge"
                  aria-label={t("{count} pending", { count: item.badge })}
                >
                  {item.badge}
                </span>
              ) : null}
              {item.hint ? (
                <kbd className="syn-fan-item-hint" aria-hidden="true">
                  {item.hint}
                </kbd>
              ) : null}
            </button>
          );
        })}
      </div>
    </>
  );
}
