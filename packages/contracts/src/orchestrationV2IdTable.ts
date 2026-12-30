import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";

/**
 * Opt-in wire form: on each record (top-level array element, top-level object, or `item`), values
 * under `id`, `*Id`, and `*Ids` index the response's `ids` table. Both peers must apply this exact
 * rule; changing it needs a new opt-in (`compactIds=2`, or a new `accept*` key over WS).
 */
type JsonObject = { [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isIdKey = (key: string) => key === "id" || key.endsWith("Id");
const isIdListKey = (key: string) => key.endsWith("Ids");

function internRecordIds(container: JsonObject, ids: Array<string | number>): JsonObject {
  const index = new Map<string | number, number>();
  const ref = (value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return value;
    let position = index.get(value);
    if (position === undefined) {
      position = ids.length;
      ids.push(value);
      index.set(value, position);
    }
    return position;
  };
  // Copies each record: unknown members can pass through encoding by reference.
  const internRecord = (record: JsonObject): JsonObject => {
    const out: JsonObject = {};
    for (const key in record) {
      const value = record[key];
      out[key] = isIdKey(key)
        ? ref(value)
        : isIdListKey(key) && Array.isArray(value)
          ? value.map(ref)
          : key === "item" && isObject(value)
            ? internRecord(value)
            : value;
    }
    return out;
  };
  const out: JsonObject = {};
  for (const key in container) {
    const value = container[key];
    out[key] = Array.isArray(value)
      ? value.map((record) => (isObject(record) ? internRecord(record) : record))
      : isObject(value)
        ? internRecord(value)
        : value;
  }
  return out;
}

type IdSlots = JsonObject | Array<unknown>;

/** Calls `visit` for each number in an ID slot, which is always an index into the table. */
function visitRecordIds(
  container: JsonObject,
  visit: (slots: IdSlots, slot: string | number, index: number, key: string) => void,
): void {
  const visitRecord = (record: JsonObject) => {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const value = record[key];
      if (typeof value === "number") {
        if (isIdKey(key)) visit(record, key, value, key);
      } else if (Array.isArray(value)) {
        if (isIdListKey(key)) {
          for (let i = 0; i < value.length; i++) {
            const entry: unknown = value[i];
            if (typeof entry === "number") visit(value, i, entry, key);
          }
        }
      } else if (key === "item" && isObject(value)) {
        visitRecord(value);
      }
    }
  };
  for (const key in container) {
    if (!Object.hasOwn(container, key)) continue;
    const value = container[key];
    if (Array.isArray(value)) {
      for (const record of value) if (isObject(record)) visitRecord(record);
    } else if (isObject(value)) {
      visitRecord(value);
    }
  }
}

/** Why the table cannot be expanded, checked before anything is changed. */
function invalidIdTable(container: JsonObject | undefined, ids: ReadonlyArray<unknown>) {
  if (!ids.every((id) => typeof id === "string" || typeof id === "number")) {
    return "The ids table may only hold strings and numbers.";
  }
  let reason: string | undefined;
  if (container !== undefined) {
    visitRecordIds(container, (_slots, _slot, index, key) => {
      if (!Number.isInteger(index) || index < 0 || index >= ids.length) {
        reason ??= `${key} points at ${index}, outside the ids table.`;
      }
    });
  }
  return reason;
}

// `toCodecJson` turns `Schema.Unknown` into a recursive JSON check of the whole
// tree. The input is parsed JSON and the inner codec validates it anyway.
const ParsedJson = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

/**
 * Adds the optional ID table to a snapshot-shaped schema. `container` returns the
 * key whose value holds the records, `null` when records sit at the top level, or
 * `undefined` when the value has no records (other stream item kinds).
 */
export const withRecordIdTable = <S extends Schema.Top>(
  schema: S,
  container: (value: JsonObject) => string | null | undefined,
) => {
  const codec = Schema.toCodecJson(schema);
  type Encoded = typeof codec.Encoded;
  return ParsedJson.pipe(
    Schema.decodeTo(codec, {
      decode: SchemaGetter.transformEffect((raw: unknown, options) => {
        if (!isObject(raw) || !Array.isArray(raw.ids)) return Effect.succeed(raw as Encoded);
        const ids: ReadonlyArray<unknown> = raw.ids;
        const key = container(raw);
        const target = key === null ? raw : key === undefined ? undefined : raw[key];
        const records = isObject(target) ? target : undefined;
        const reason = invalidIdTable(records, ids);
        if (reason !== undefined) {
          return Effect.fail(new SchemaIssue.InvalidValue({ message: reason }, raw, options));
        }
        // Mutates freshly parsed JSON in place; the client owns it and this avoids a copy. The
        // table is consumed too, so decoding the object again is a no-op.
        delete raw.ids;
        if (records !== undefined) {
          visitRecordIds(records, (slots, slot, index) => {
            (slots as JsonObject)[slot] = ids[index];
          });
        }
        return Effect.succeed(raw as Encoded);
      }),
      encode: SchemaGetter.transform((encoded: Encoded): unknown => {
        if (!isObject(encoded) || encoded.idTable !== true) return encoded;
        const { idTable: _idTable, ...rest } = encoded;
        const key = container(rest);
        const ids: Array<string | number> = [];
        if (key === null) return { ...internRecordIds(rest, ids), ids };
        const target = key === undefined ? undefined : rest[key];
        if (key === undefined || !isObject(target)) return rest;
        return { ...rest, [key]: internRecordIds(target, ids), ids };
      }),
    }),
  );
};
