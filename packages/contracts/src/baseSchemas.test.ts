import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  CanonicalIsoDateTime,
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  ForwardCompatibleUnion,
  ForwardCompatibleUnionArray,
  hasUnknownUnionTag,
  HttpUrl,
  isUnknownUnionMember,
  OmittedWhenNull,
  TrimmedNonEmptyString,
  UnknownUnionMember,
} from "./baseSchemas.ts";

const at = "2026-10-05T00:00:00.000Z";
const Shape = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("circle"), radius: Schema.Number, at: Schema.DateTimeUtc }),
  Schema.Struct({ kind: Schema.Literal("square"), side: Schema.Number }),
]);
const members = Shape.members;
const fromWire = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownSync(Schema.toCodecJson(schema) as never) as (value: unknown) => S["Type"];

describe("ForwardCompatibleArray", () => {
  it("decodes elements through their own codec and drops ones it cannot read", () => {
    const shapes = ForwardCompatibleArray(Shape);
    const exit = Schema.toCodecJson(Schema.Exit(shapes, Schema.Never, Schema.Never));
    const wire = [
      { kind: "circle", radius: 1, at },
      { kind: "triangle" },
      { kind: "square", side: "wide" },
    ];
    const decoded = fromWire(shapes)(wire);
    expect(decoded).toHaveLength(1);
    expect(DateTime.isDateTime((decoded[0] as { at: unknown }).at)).toBe(true);
    expect(Schema.decodeSync(exit)({ _tag: "Success", value: wire })).toEqual(
      Exit.succeed(decoded),
    );
    expect(Schema.encodeSync(exit)(Exit.succeed(decoded))).toEqual({
      _tag: "Success",
      value: [wire[0]],
    });
  });

  const Named = ForwardCompatibleArray(Schema.Struct({ name: TrimmedNonEmptyString }));

  it("drops an element it cannot encode instead of failing the array", () => {
    const encodeNamed = Schema.encodeUnknownSync(Schema.toCodecJson(Named));

    const wire = JSON.parse(
      JSON.stringify(encodeNamed([{ name: "a" }, { name: " " }, { name: "b" }])),
    );
    expect(wire).toEqual([{ name: "a" }, { name: "b" }]);
    expect(fromWire(Named)(wire)).toEqual([{ name: "a" }, { name: "b" }]);
  });

  it("still drops the null holes a server on an earlier build sends", () => {
    expect(fromWire(Named)([{ name: "a" }, null, { name: "b" }])).toEqual([
      { name: "a" },
      { name: "b" },
    ]);
  });
});

describe("ForwardCompatibleOptional", () => {
  const Settings = Schema.Struct({ mode: ForwardCompatibleOptional(Schema.Literals(["a", "b"])) });
  const encodeSettings = Schema.encodeUnknownSync(Schema.toCodecJson(Settings));

  it("encodes back to JSON after dropping a value it cannot read", () => {
    expect(encodeSettings(fromWire(Settings)({ mode: "future" }))).toEqual({});
  });
});

describe("ForwardCompatibleUnion", () => {
  const decode = fromWire(ForwardCompatibleUnion(members, "kind"));

  it("decodes a member from a newer server as unknown", () => {
    const decoded = decode({ kind: "triangle", corners: 3 });
    expect(isUnknownUnionMember(decoded)).toBe(true);
    expect(decoded).toEqual(new UnknownUnionMember("kind", "triangle"));
  });

  it("decodes known members in full, transformations included", () => {
    const decoded = decode({ kind: "circle", radius: 1, at });
    expect(isUnknownUnionMember(decoded)).toBe(false);
    expect(DateTime.isDateTime((decoded as { at: unknown }).at)).toBe(true);
  });

  it("still fails a known member whose payload is broken", () => {
    expect(() => decode({ kind: "square", side: "wide" })).toThrow();
  });
});

describe("ForwardCompatibleUnionArray", () => {
  it("keeps a known member however its fields are named", () => {
    const Flagged = Schema.Struct({
      kind: Schema.Literal("flag"),
      _unknown: Schema.Literal(true),
      tag: Schema.String,
      value: Schema.String,
    });
    const flag = { kind: "flag", _unknown: true, tag: "kind", value: "x" };
    expect(fromWire(ForwardCompatibleUnionArray([Flagged], "kind"))([flag])).toEqual([flag]);
  });

  const decode = fromWire(ForwardCompatibleUnionArray(members, "kind"));

  it("drops members a newer server added and keeps the rest", () => {
    const decoded = decode([
      { kind: "triangle" },
      { kind: "circle", radius: 1, at },
      { kind: "square", side: 2 },
    ]);
    expect(decoded.map((shape) => shape.kind)).toEqual(["circle", "square"]);
  });

  it("fails when a known member is broken, so real bugs stay visible", () => {
    expect(() => decode([{ kind: "square", side: "wide" }])).toThrow();
  });
});

describe("forward-compatible fields holding transformed values", () => {
  const Fields = Schema.Struct({
    optional: ForwardCompatibleOptional(Schema.DateTimeUtc),
    nullable: ForwardCompatibleNullable(Schema.DateTimeUtc),
    omitted: OmittedWhenNull(Schema.DateTimeUtc),
    optionalMs: ForwardCompatibleOptional(Schema.DurationFromMillis),
    nullableMs: ForwardCompatibleNullable(Schema.DurationFromMillis),
    omittedMs: OmittedWhenNull(Schema.DurationFromMillis),
  });
  const instant = DateTime.makeUnsafe(at);
  const value = {
    optional: instant,
    nullable: instant,
    omitted: instant,
    optionalMs: Duration.millis(1500),
    nullableMs: Duration.millis(1500),
    omittedMs: Duration.millis(1500),
  };
  const wire = {
    optional: at,
    nullable: at,
    omitted: at,
    optionalMs: 1500,
    nullableMs: 1500,
    omittedMs: 1500,
  };
  const codec = Schema.toCodecJson(Fields);
  // RPC responses travel in this envelope.
  const exit = Schema.toCodecJson(Schema.Exit(Fields, Schema.Never, Schema.Never));

  it("round-trip through JSON", () => {
    expect(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value)))).toEqual(wire);
    expect(Schema.decodeSync(codec)(wire)).toEqual(value);
    expect(Schema.decodeSync(exit)({ _tag: "Success", value: wire })).toEqual(Exit.succeed(value));
    expect(Schema.encodeSync(exit)(Exit.succeed(value))).toEqual({ _tag: "Success", value: wire });
  });

  it("degrade unreadable and missing values, and encode back to JSON", () => {
    const empty = { nullable: null, omitted: null, nullableMs: null, omittedMs: null };
    const unreadable = Object.fromEntries(Object.keys(wire).map((key) => [key, "someday"]));
    expect(Schema.decodeSync(codec)(unreadable)).toEqual(empty);
    expect(Schema.decodeSync(exit)({ _tag: "Success", value: unreadable })).toEqual(
      Exit.succeed(empty),
    );
    expect(Schema.decodeSync(codec)({ nullable: null, nullableMs: null })).toEqual(empty);
    expect(Schema.encodeSync(codec)(empty)).toEqual({ nullable: null, nullableMs: null });
  });

  it("still fail to encode a value the server got wrong", () => {
    const Mode = Schema.Struct({ mode: OmittedWhenNull(Schema.Literals(["a", "b"])) });
    expect(() => Schema.encodeUnknownSync(Schema.toCodecJson(Mode))({ mode: "c" })).toThrow();
  });
});

describe("hasUnknownUnionTag", () => {
  const isUnknown = hasUnknownUnionTag(members, "kind");

  it("only reports own string tags, so a malformed tag still fails its decode", () => {
    expect(isUnknown({ kind: "triangle" })).toBe(true);
    expect(isUnknown({ kind: "circle" })).toBe(false);
    for (const malformed of [{ kind: null }, { kind: 1 }, { kind: undefined }, {}, null, "kind"]) {
      expect(isUnknown(malformed)).toBe(false);
    }
    expect(isUnknown(Object.create({ kind: "triangle" }))).toBe(false);
  });
});

describe("CanonicalIsoDateTime", () => {
  const decode = Schema.decodeUnknownSync(CanonicalIsoDateTime);
  const encode = Schema.encodeSync(CanonicalIsoDateTime);

  it("spells one instant one way", () => {
    for (const spelling of [
      "2026-10-05T00:00:00Z",
      "2026-10-05T00:00:00.000Z",
      "2026-10-05T02:00:00+02:00",
      "2026-10-04T19:00:00.000-05:00",
    ]) {
      expect(decode(spelling)).toBe(at);
      expect(encode(spelling)).toBe(at);
    }
  });

  it("rejects text that is not a date", () => {
    for (const text of ["", "yesterday", "2026-13-45T00:00:00Z", "zzzz"]) {
      expect(() => decode(text)).toThrow();
    }
  });
});

describe("HttpUrl", () => {
  const accepts = Schema.is(HttpUrl);

  it("accepts web pages", () => {
    for (const url of [
      "https://example.com",
      "HTTPS://example.com/login?a=1&b=%20#top",
      "http://127.0.0.1:3000/cb",
    ]) {
      expect(accepts(url)).toBe(true);
    }
  });

  it("refuses other schemes, empty hosts, and text a URL parser would silently repair", () => {
    for (const url of [
      "https://",
      "https:example.com",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "/login",
      "http://example.com\r\nX-Injected: 1",
      "https://exam\tple.com",
      "https://example.com/a b",
      "https://example.com/\u0000",
      "https://example.com/\u0085",
    ]) {
      expect(accepts(url)).toBe(false);
    }
  });
});
