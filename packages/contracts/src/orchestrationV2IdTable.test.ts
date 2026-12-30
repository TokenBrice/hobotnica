import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { withRecordIdTable } from "./orchestrationV2IdTable.ts";

const Page = withRecordIdTable(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        count: Schema.Number,
        parentIds: Schema.Array(Schema.String),
        mergedId: Schema.optional(Schema.String),
        item: Schema.Struct({ ownerId: Schema.NullOr(Schema.String), legacyId: Schema.Number }),
      }),
    ),
    idTable: Schema.optionalKey(Schema.Literal(true)),
  }),
  () => null,
);
const encode = Schema.encodeSync(Schema.toCodecJson(Page));
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(Page));

describe("record ID table", () => {
  it("interns record ID slots and restores them exactly, numbers included", () => {
    const value = {
      rows: [
        { id: "row:a", count: 7, parentIds: ["row:b"], item: { ownerId: "row:b", legacyId: 3 } },
        { id: "row:b", count: 3, parentIds: [], item: { ownerId: null, legacyId: 0 } },
      ],
    };
    const wire = JSON.parse(JSON.stringify(encode({ ...value, idTable: true })));

    expect(wire).toEqual({
      rows: [
        { id: 0, count: 7, parentIds: [1], item: { ownerId: 1, legacyId: 2 } },
        { id: 1, count: 3, parentIds: [], item: { ownerId: null, legacyId: 3 } },
      ],
      ids: ["row:a", "row:b", 3, 0],
    });
    expect(decode(wire)).toEqual(value);
    // The table is consumed, so a second decode of the same object cannot remap numbers.
    expect(decode(wire)).toEqual(value);
  });

  it("rejects an index outside the table, even in an optional slot", () => {
    const wire = {
      rows: [{ id: 0, count: 1, parentIds: [], mergedId: 5, item: { ownerId: null, legacyId: 0 } }],
      ids: ["row:a"],
    };

    expect(() => decode(wire)).toThrow(/mergedId/);
  });

  it.each([
    ["a null table entry", { ids: ["row:a", null] }, /ids table/],
    ["an object table entry", { ids: ["row:a", {}] }, /ids table/],
    ["a negative index", { mergedId: -1 }, /mergedId/],
    ["a fractional index", { mergedId: 0.5 }, /mergedId/],
    ["an index past the table in a list", { parentIds: [0, 9] }, /parentIds/],
    ["an index past the table in an item", { item: { ownerId: 9, legacyId: 0 } }, /ownerId/],
  ])("rejects %s without touching the payload", (_label, change, message) => {
    const { ids = ["row:a", 3], ...record } = change as { ids?: Array<unknown> };
    const make = () => ({
      rows: [
        { id: 0, count: 1, parentIds: [0], item: { ownerId: null, legacyId: 1 } },
        { id: 0, count: 1, parentIds: [0], item: { ownerId: 0, legacyId: 1 }, ...record },
      ],
      ids,
    });
    const wire = make();

    expect(() => decode(wire)).toThrow(message);
    expect(wire).toEqual(make());
  });

  it("ignores inherited keys", () => {
    const record = Object.assign(Object.create({ parentId: 99 }), {
      id: 0,
      count: 1,
      parentIds: [],
      item: { ownerId: null, legacyId: 1 },
    });

    expect(decode({ rows: [record], ids: ["row:a", 3] }).rows[0]?.id).toBe("row:a");
    expect(Object.hasOwn(record, "parentId")).toBe(false);
  });

  it("sends and reads the plain form without the marker", () => {
    const value = {
      rows: [{ id: "row:a", count: 1, parentIds: [], item: { ownerId: null, legacyId: 1 } }],
    };

    expect(encode(value)).toEqual(value);
    expect(decode(value)).toEqual(value);
  });
});
