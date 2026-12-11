import type {
  WireOrchestrationV2CompactedThreadHistoryPage,
  WireOrchestrationV2CompactedThreadSnapshotStreamItem,
  WireOrchestrationV2RawThreadSnapshotStreamItem,
  WireOrchestrationV2ThreadBoundedSnapshot,
  WireOrchestrationV2ThreadHistoryPage,
} from "@hobotnica/contracts/cockpitWireTypes";

type CompactSnapshot = WireOrchestrationV2CompactedThreadSnapshotStreamItem;
type CompactPage = WireOrchestrationV2CompactedThreadHistoryPage;
export type CompactBoundedSnapshot = Omit<WireOrchestrationV2ThreadBoundedSnapshot, "projection"> &
  Pick<CompactSnapshot, "ids" | "projection">;

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const INVALID_THREAD_IDS = "Protocol error: invalid thread ID table.";

// Match orchestrationV2IdTable exactly. Only immediate records and their item wrappers
// are interned. Nested attachment, lineage and tool payload IDs are already literal.
export function expandThreadIds(
  raw: CompactSnapshot,
): WireOrchestrationV2RawThreadSnapshotStreamItem;
export function expandThreadIds(
  raw: CompactBoundedSnapshot,
): WireOrchestrationV2ThreadBoundedSnapshot;
export function expandThreadIds(raw: CompactPage): WireOrchestrationV2ThreadHistoryPage;
export function expandThreadIds(
  raw: CompactSnapshot | CompactBoundedSnapshot | CompactPage,
): unknown {
  const { ids, ...rest } = raw;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" || typeof id === "number")) {
    throw new Error(INVALID_THREAD_IDS);
  }
  const lookup = (index: unknown) => {
    if (typeof index !== "number") return index;
    if (!Number.isInteger(index) || index < 0 || index >= ids.length)
      throw new Error(INVALID_THREAD_IDS);
    return ids[index];
  };
  const expand = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const copy = { ...value };
    for (const [key, field] of Object.entries(value)) {
      if (key === "id" || key.endsWith("Id")) copy[key] = lookup(field);
      else if (key.endsWith("Ids") && Array.isArray(field)) copy[key] = field.map(lookup);
      else if (key === "item") copy[key] = expand(field);
    }
    return copy;
  };
  const output: JsonRecord = "projection" in rest ? { ...rest.projection } : rest;
  for (const [key, value] of Object.entries(output)) {
    output[key] = Array.isArray(value) ? value.map(expand) : expand(value);
  }
  return "projection" in rest ? { ...rest, projection: output } : output;
}
