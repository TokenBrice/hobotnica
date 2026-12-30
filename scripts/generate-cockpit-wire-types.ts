#!/usr/bin/env node
// Expands each `Wire*` alias in `packages/contracts/scripts/cockpitWireTypes.source.ts` with the
// TypeScript compiler API into a plain declaration in `cockpitWireTypes.gen.ts`, so the cockpit
// gets exact JSON wire shapes without importing or type-evaluating Effect. `--check` fails
// instead of writing when the generated file is stale.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
// The compiler API is only exported by the legacy JavaScript compiler.
import ts from "typescript-legacy";
import { format } from "vite-plus/fmt";

export const sourceFile = "packages/contracts/scripts/cockpitWireTypes.source.ts";
export const generatedFile = "packages/contracts/src/cockpitWireTypes.gen.ts";

export class CockpitWireTypesError extends Schema.TaggedError<CockpitWireTypesError>()(
  "CockpitWireTypesError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const isCockpitWireTypesError = Schema.is(CockpitWireTypesError);

const fail = (reason: string): never => {
  throw new CockpitWireTypesError({ reason });
};

// A structural wire type. Equal shapes share one node, so a shape that a named alias also
// produces can be printed as that name wherever it appears.
type Shape =
  | { readonly kind: "keyword"; readonly id: number; readonly text: string }
  | { readonly kind: "literal"; readonly id: number; readonly text: string }
  | { readonly kind: "ref"; readonly id: number; readonly name: string }
  | { readonly kind: "union"; readonly id: number; readonly members: ReadonlyArray<Shape> }
  | {
      readonly kind: "array";
      readonly id: number;
      readonly readonly: boolean;
      readonly element: Shape;
    }
  | {
      readonly kind: "tuple";
      readonly id: number;
      readonly readonly: boolean;
      readonly elements: ReadonlyArray<{ readonly shape: Shape; readonly flag: TupleFlag }>;
    }
  | {
      readonly kind: "object";
      readonly id: number;
      readonly properties: ReadonlyArray<Property>;
      readonly index: { readonly shape: Shape; readonly readonly: boolean } | undefined;
    };
type TupleFlag = "required" | "optional" | "rest";
interface Property {
  readonly name: string;
  readonly optional: boolean;
  readonly shape: Shape;
}
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

interface Alias {
  readonly name: string;
  readonly doc: string | undefined;
  readonly type: ts.Type;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

class ShapeTable {
  private readonly byKey = new Map<string, Shape>();

  intern(key: string, make: (id: number) => Shape): Shape {
    const existing = this.byKey.get(key);
    if (existing) return existing;
    const shape = make(this.byKey.size);
    this.byKey.set(key, shape);
    return shape;
  }

  keyword(text: string) {
    return this.intern(`k:${text}`, (id) => ({ kind: "keyword", id, text }));
  }

  literal(text: string) {
    return this.intern(`l:${text}`, (id) => ({ kind: "literal", id, text }));
  }

  ref(name: string) {
    return this.intern(`r:${name}`, (id) => ({ kind: "ref", id, name }));
  }

  union(members: ReadonlyArray<Shape>): Shape {
    const flat = new Map<number, Shape>();
    for (const member of members) {
      for (const inner of member.kind === "union" ? member.members : [member]) {
        flat.set(inner.id, inner);
      }
    }
    const trueShape = this.literal("true");
    const falseShape = this.literal("false");
    if (flat.has(trueShape.id) && flat.has(falseShape.id)) {
      flat.delete(trueShape.id);
      flat.delete(falseShape.id);
      const boolean = this.keyword("boolean");
      flat.set(boolean.id, boolean);
    }
    const sorted = [...flat.values()].sort((a, b) => a.id - b.id);
    if (sorted.length === 0) return this.keyword("never");
    if (sorted.length === 1) return sorted[0]!;
    return this.intern(`u:${sorted.map((shape) => shape.id).join(",")}`, (id) => ({
      kind: "union",
      id,
      members: sorted,
    }));
  }

  // Rebuilds the children of `shape`, replacing every nested shape found in `replacements`,
  // including shapes that only match one once their own children are replaced.
  rewriteChildren(
    shape: Shape,
    replacements: ReadonlyMap<number, Shape>,
    memo = new Map<number, Shape>(),
  ): Shape {
    const rewrite = (inner: Shape): Shape => {
      const direct = replacements.get(inner.id);
      if (direct) return direct;
      const cached = memo.get(inner.id);
      if (cached) return cached;
      const rebuilt = this.rewriteChildren(inner, replacements, memo);
      const result = replacements.get(rebuilt.id) ?? rebuilt;
      memo.set(inner.id, result);
      return result;
    };
    switch (shape.kind) {
      case "union":
        return this.union(shape.members.map(rewrite));
      case "array":
        return this.make({
          kind: "array",
          readonly: shape.readonly,
          element: rewrite(shape.element),
        });
      case "tuple":
        return this.make({
          kind: "tuple",
          readonly: shape.readonly,
          elements: shape.elements.map(({ shape: element, flag }) => ({
            shape: rewrite(element),
            flag,
          })),
        });
      case "object":
        return this.make({
          kind: "object",
          properties: shape.properties.map((property) => ({
            ...property,
            shape: rewrite(property.shape),
          })),
          index: shape.index && { ...shape.index, shape: rewrite(shape.index.shape) },
        });
      default:
        return shape;
    }
  }

  make(shape: DistributiveOmit<Shape, "id">): Shape {
    switch (shape.kind) {
      case "array":
        return this.intern(`a:${shape.readonly}:${shape.element.id}`, (id) => ({ ...shape, id }));
      case "tuple":
        return this.intern(
          `t:${shape.readonly}:${shape.elements.map((e) => `${e.flag}${e.shape.id}`).join(",")}`,
          (id) => ({ ...shape, id }),
        );
      case "object":
        // Key order does not change the type; the first shape interned keeps its order.
        return this.intern(
          `o:${shape.properties
            .map((p) => `${JSON.stringify(p.name)}${p.optional ? "?" : ""}${p.shape.id}`)
            .sort()
            .join(",")}|${shape.index ? `${shape.index.readonly}${shape.index.shape.id}` : ""}`,
          (id) => ({ ...shape, id }),
        );
      default:
        return fail(`Unexpected shape kind ${shape.kind}`);
    }
  }
}

// Instantiations of one normalized object with different decoded types still recurse
// through the same encoded type, so recursion is tracked by the encoded type.
const typeIds = new Map<ts.Type, number>();
const typeId = (type: ts.Type) => {
  let id = typeIds.get(type);
  if (id === undefined) typeIds.set(type, (id = typeIds.size));
  return id;
};
const recursionKey = (type: ts.Type): string => {
  const encoded = type.aliasSymbol?.name === "NormalizeObject" && type.aliasTypeArguments?.[0];
  if (encoded) return `e${typeId(encoded)}`;
  if (type.isUnion()) return `u${type.types.map(recursionKey).sort().join(",")}`;
  return `t${typeId(type)}`;
};

// Converts checker types to shapes. Recursive types must be named aliases; their inner
// references print as the alias name.
class ShapeReader {
  private readonly memo = new Map<ts.Type, Shape>();
  private readonly active = new Map<string, ts.Type>();
  private readonly recursive = new Map<string, string>();
  private readonly path: Array<string> = [];
  private readonly checker: ts.TypeChecker;
  private readonly table: ShapeTable;
  private readonly rootNames: ReadonlyMap<string, string>;
  private readonly roots: ReadonlyArray<Alias>;

  constructor(checker: ts.TypeChecker, table: ShapeTable, roots: ReadonlyArray<Alias>) {
    this.checker = checker;
    this.table = table;
    this.roots = roots;
    const rootNames = new Map<string, string>();
    for (const root of roots) {
      const key = recursionKey(root.type);
      if (!rootNames.has(key)) rootNames.set(key, root.name);
    }
    this.rootNames = rootNames;
  }

  read(type: ts.Type, at: string): Shape {
    const cached = this.memo.get(type);
    if (cached) return cached;
    const key = recursionKey(type);
    if (this.active.has(key)) {
      const name = this.rootNames.get(key) ?? this.recursiveRoot(type);
      if (name) {
        this.recursive.set(key, name);
        return this.table.ref(name);
      }
      return fail(
        `Recursive type at ${[...this.path, at].join(".")} needs its own Wire* alias in ${sourceFile}: ${this.checker.typeToString(type)}`,
      );
    }
    this.active.set(key, type);
    this.path.push(at);
    try {
      const recursiveName = this.recursive.get(key);
      const shape =
        recursiveName && this.rootNames.get(key) !== recursiveName
          ? this.table.ref(recursiveName)
          : this.convert(type);
      const resolvedName = this.recursive.get(key);
      const result =
        resolvedName && this.rootNames.get(key) !== resolvedName
          ? this.table.ref(resolvedName)
          : shape;
      this.memo.set(type, result);
      return result;
    } finally {
      this.path.pop();
      this.active.delete(key);
    }
  }

  // A recursive schema whose nested references decode through another type (such as a
  // `Schema.suspend` codec typed by its decoded type, or a mapped helper) recurses into an
  // alias with the same wire shape.
  private recursiveRoot(type: ts.Type) {
    const checker = this.checker;
    const same = (other: ts.Type) =>
      checker.isTypeAssignableTo(type, other) && checker.isTypeAssignableTo(other, type);
    for (const [key, enclosing] of this.active) {
      const name = this.rootNames.get(key);
      if (name && same(enclosing)) return name;
    }
    return this.roots.find((root) => same(root.type))?.name;
  }

  private unsupported(type: ts.Type): never {
    return fail(
      `Unsupported type at ${this.path.join(".")}: ${this.checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation)}`,
    );
  }

  private convert(type: ts.Type): Shape {
    const { flags } = type;
    const table = this.table;
    if (flags & ts.TypeFlags.Any) return this.unsupported(type);
    if (flags & ts.TypeFlags.Unknown) return table.keyword("unknown");
    if (flags & ts.TypeFlags.Never) return table.keyword("never");
    if (flags & ts.TypeFlags.Void) return table.keyword("void");
    if (flags & ts.TypeFlags.Undefined) return table.keyword("undefined");
    if (flags & ts.TypeFlags.Null) return table.keyword("null");
    if (flags & ts.TypeFlags.String) return table.keyword("string");
    if (flags & ts.TypeFlags.Number) return table.keyword("number");
    if (flags & ts.TypeFlags.BigInt) return table.keyword("bigint");
    if (flags & ts.TypeFlags.BooleanLiteral) {
      return table.literal(this.checker.typeToString(type));
    }
    if (type.isStringLiteral()) return table.literal(JSON.stringify(type.value));
    if (type.isNumberLiteral()) return table.literal(String(type.value));
    if (flags & ts.TypeFlags.TemplateLiteral) {
      return table.keyword(this.checker.typeToString(type));
    }
    if (type.isUnion()) {
      return table.union(type.types.map((member) => this.read(member, "|")));
    }
    if (type.isIntersection()) {
      if (type.types.every((member) => member.flags & ts.TypeFlags.Object)) {
        return this.object(type);
      }
      return this.unsupported(type);
    }
    if (flags & ts.TypeFlags.Object) {
      const checker = this.checker;
      if (checker.isTupleType(type)) {
        const reference = type as ts.TupleTypeReference;
        const target = reference.target;
        const elements = checker
          .getTypeArguments(reference)
          .slice(0, target.elementFlags.length)
          .map((element, index) => {
            const elementFlags = target.elementFlags[index]!;
            const flag: TupleFlag =
              elementFlags & ts.ElementFlags.Optional
                ? "optional"
                : elementFlags & ts.ElementFlags.Variable
                  ? "rest"
                  : "required";
            // Like optional keys, optional elements are absent rather than undefined.
            const shape =
              flag === "optional"
                ? this.defined(element, `[${index}]`)
                : this.read(element, `[${index}]`);
            return { shape, flag };
          });
        return table.make({ kind: "tuple", readonly: target.readonly, elements });
      }
      if (checker.isArrayType(type) || checker.isArrayLikeType(type)) {
        const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
        if (!element) return this.unsupported(type);
        return table.make({
          kind: "array",
          readonly: type.getProperty("push") === undefined,
          element: this.read(element, "[]"),
        });
      }
      return this.object(type);
    }
    return this.unsupported(type);
  }

  // Normalized objects list required keys first; print keys in their schema's order instead.
  private ordered(type: ts.Type) {
    const properties = this.checker.getPropertiesOfType(type);
    const encoded = type.aliasSymbol?.name === "NormalizeObject" && type.aliasTypeArguments?.[0];
    if (!encoded) return properties;
    const order = new Map(
      this.checker.getPropertiesOfType(encoded).map((symbol, index) => [symbol.getName(), index]),
    );
    const rank = (symbol: ts.Symbol) => order.get(symbol.getName()) ?? order.size;
    return properties.toSorted((a, b) => rank(a) - rank(b));
  }

  private defined(type: ts.Type, at: string): Shape {
    if (type.isUnion()) {
      const defined = type.types.filter((member) => (member.flags & ts.TypeFlags.Undefined) === 0);
      if (defined.length !== type.types.length) {
        return this.table.union(defined.map((member) => this.read(member, at)));
      }
    } else if (type.flags & ts.TypeFlags.Undefined) {
      return this.table.keyword("never");
    }
    return this.read(type, at);
  }

  private object(type: ts.Type): Shape {
    const checker = this.checker;
    if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) {
      return this.unsupported(type);
    }
    const properties = this.ordered(type).map((symbol): Property => {
      const name = symbol.getName();
      if (name.startsWith("__@")) return this.unsupported(type);
      const optional = (symbol.flags & ts.SymbolFlags.Optional) !== 0;
      const propertyType = checker.getTypeOfSymbol(symbol);
      // Optional wire keys are absent rather than undefined.
      const shape = optional ? this.defined(propertyType, name) : this.read(propertyType, name);
      return { name, optional, shape };
    });
    let index: { shape: Shape; readonly: boolean } | undefined;
    for (const info of checker.getIndexInfosOfType(type)) {
      if ((info.keyType.flags & ts.TypeFlags.String) === 0 || index) {
        return this.unsupported(type);
      }
      index = { shape: this.read(info.type, "[key]"), readonly: info.isReadonly };
    }
    return this.table.make({ kind: "object", properties, index });
  }
}

// `{ cancelled: boolean }` or `{ projectId: string }` recurs across unrelated RPCs, where the
// first alias of that shape would name the wrong domain.
const isWrapper = (shape: Extract<Shape, { kind: "object" }>) =>
  shape.index === undefined &&
  shape.properties.length === 1 &&
  shape.properties[0]!.shape.kind === "keyword";

// Names stand in for shapes that carry meaning on their own: objects with keys, unions of
// literals, and unions of objects. Records, arrays, and nullable or primitive unions print
// structurally, so `X | null` never reads as some unrelated alias of the same shape.
const nameable = (shape: Shape) =>
  shape.kind === "object"
    ? shape.properties.length > 0 && !isWrapper(shape)
    : shape.kind === "union" &&
      shape.members.every((member) => member.kind !== "keyword") &&
      shape.members.some((member) => member.kind !== "ref");
const isLiteralUnion = (shape: Shape) =>
  shape.kind === "union" && shape.members.every((member) => member.kind === "literal");

// Prints shapes, referring to named aliases wherever an equal shape occurs.
class Printer {
  private readonly names = new Map<number, string>();
  private readonly literalUnions: Array<{ readonly name: string; readonly ids: Set<number> }> = [];

  constructor(roots: ReadonlyArray<readonly [string, Shape]>) {
    for (const [name, shape] of roots) {
      if (!nameable(shape) || this.names.has(shape.id)) continue;
      this.names.set(shape.id, name);
      if (shape.kind === "union" && isLiteralUnion(shape)) {
        this.literalUnions.push({ name, ids: new Set(shape.members.map((member) => member.id)) });
      }
    }
    // Factor the widest named literal union out of a wider union first.
    this.literalUnions.sort((a, b) => b.ids.size - a.ids.size || compare(a.name, b.name));
  }

  declaration(name: string, shape: Shape, doc: string | undefined) {
    const comment = doc ? `${doc}\n` : "";
    const owner = this.names.get(shape.id);
    if (owner && owner !== name) return `${comment}export type ${name} = ${owner};`;
    if (shape.kind === "object" && !(shape.properties.length === 0 && shape.index)) {
      return `${comment}export interface ${name} ${this.object(shape)}`;
    }
    return `${comment}export type ${name} = ${this.print(shape, name)};`;
  }

  private print(shape: Shape, self?: string): string {
    const name = this.names.get(shape.id);
    if (name && name !== self) return name;
    switch (shape.kind) {
      case "keyword":
      case "literal":
        return shape.text;
      case "ref":
        return shape.name;
      case "array": {
        const element = this.print(shape.element);
        return shape.readonly ? `ReadonlyArray<${element}>` : `Array<${element}>`;
      }
      case "tuple": {
        const elements = shape.elements.map(({ shape: element, flag }) => {
          const text = this.print(element);
          if (flag === "rest") return `...Array<${text}>`;
          if (flag === "required") return text;
          // `?` binds tighter than `|` and `&`, so a union needs parentheses.
          return element.kind === "union" && text.includes("|") ? `(${text})?` : `${text}?`;
        });
        return `${shape.readonly ? "readonly " : ""}[${elements.join(", ")}]`;
      }
      case "object":
        return this.object(shape);
      case "union":
        return this.union(shape, self);
    }
  }

  // Members print sorted by text, with null and undefined last, so the output does not depend
  // on the order in which the checker created the member types.
  private union(shape: Extract<Shape, { kind: "union" }>, self: string | undefined) {
    let remaining = new Set(shape.members.map((member) => member.id));
    const parts: Array<string> = [];
    for (const { name, ids } of this.literalUnions) {
      if (name === self || ids.size >= remaining.size) continue;
      if ([...ids].every((id) => remaining.has(id))) {
        parts.push(name);
        remaining = new Set([...remaining].filter((id) => !ids.has(id)));
      }
    }
    for (const member of shape.members) {
      if (remaining.has(member.id)) parts.push(this.print(member));
    }
    const rank = (text: string) => (text === "null" ? 1 : text === "undefined" ? 2 : 0);
    return parts.sort((a, b) => rank(a) - rank(b) || compare(a, b)).join(" | ");
  }

  private object(shape: Extract<Shape, { kind: "object" }>) {
    const lines = shape.properties.map((property) => {
      const key = IDENTIFIER.test(property.name) ? property.name : JSON.stringify(property.name);
      return `readonly ${key}${property.optional ? "?" : ""}: ${this.print(property.shape)};`;
    });
    if (shape.index) {
      const modifier = shape.index.readonly ? "readonly " : "";
      lines.push(`${modifier}[key: string]: ${this.print(shape.index.shape)};`);
    }
    return lines.length === 0 ? "{}" : `{\n${lines.join("\n")}\n}`;
  }
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const OVERRIDES = "CockpitWireOverrides";

function readAliases(
  root: string,
  sourceText: string | undefined,
): {
  readonly checker: ts.TypeChecker;
  readonly aliases: ReadonlyArray<Alias>;
  readonly overrides: ReadonlyArray<readonly [string, ts.Type]>;
} {
  const sourcePath = ts.sys.resolvePath(`${root}/${sourceFile}`);
  const configPath = `${root}/packages/contracts/tsconfig.json`;
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) =>
        fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
    },
  );
  if (!config) return fail(`Cannot read ${configPath}`);
  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  if (sourceText !== undefined) {
    const { getSourceFile, readFile } = host;
    host.getSourceFile = (fileName, languageVersion, ...rest) =>
      ts.sys.resolvePath(fileName) === sourcePath
        ? ts.createSourceFile(fileName, sourceText, languageVersion)
        : getSourceFile(fileName, languageVersion, ...rest);
    host.readFile = (fileName) =>
      ts.sys.resolvePath(fileName) === sourcePath ? sourceText : readFile(fileName);
  }
  const program = ts.createProgram([sourcePath], options, host);
  const source = program.getSourceFile(sourcePath);
  if (!source) return fail(`Cannot read ${sourceFile}`);
  const diagnostics = ts.getPreEmitDiagnostics(program, source);
  if (diagnostics.length > 0) {
    return fail(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => root,
        getNewLine: () => "\n",
      }),
    );
  }
  const checker = program.getTypeChecker();
  const aliases: Array<Alias> = [];
  let overrides: ReadonlyArray<readonly [string, ts.Type]> = [];
  for (const statement of source.statements) {
    if (!ts.isTypeAliasDeclaration(statement)) continue;
    const name = statement.name.text;
    if (name === OVERRIDES) {
      overrides = checker
        .getPropertiesOfType(checker.getTypeAtLocation(statement.name))
        .map((symbol) => [symbol.getName(), checker.getTypeOfSymbol(symbol)] as const);
      continue;
    }
    const exported = statement.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (!exported || !name.startsWith("Wire")) continue;
    if (statement.typeParameters) {
      return fail(`${name} has type parameters; declare generic wire types by hand.`);
    }
    const docs = ts
      .getJSDocCommentsAndTags(statement)
      .filter(ts.isJSDoc)
      .map((doc) => source.text.slice(doc.pos, doc.end).trim());
    aliases.push({
      name,
      doc: docs.length > 0 ? docs.join("\n") : undefined,
      type: checker.getTypeAtLocation(statement.name),
    });
  }
  const names = new Set(aliases.map((alias) => alias.name));
  for (const [name] of overrides) {
    if (!names.has(name)) fail(`${OVERRIDES}.${name} does not name a Wire* alias.`);
  }
  return { checker, aliases, overrides };
}

const HEADER = `// Generated by scripts/generate-cockpit-wire-types.ts from
// packages/contracts/scripts/cockpitWireTypes.source.ts. Do not edit by hand:
// run \`vp run generate:cockpit-wire-types\` after changing a wire schema.
// Zero imports and zero runtime code: \`apps/cockpit\` loads these types as-is.
`;

// Returns the unformatted generated module for the repository at `root`. `sourceText` stands in
// for the source file's contents, so tests can render fixtures.
export function renderCockpitWireTypes(root: string, sourceText?: string): string {
  const { checker, aliases, overrides } = readAliases(root, sourceText);
  const table = new ShapeTable();
  const reader = new ShapeReader(checker, table, aliases);
  const read = aliases.map((alias) => [alias.name, reader.read(alias.type, alias.name)] as const);
  // Each override prints its alias wherever the schema shape it loosens occurs.
  const overridden = new Map<number, Shape>();
  for (const [name, base] of overrides) {
    const shape = reader.read(base, `${OVERRIDES}.${name}`);
    if (read.some(([other, readShape]) => other === name && readShape.id === shape.id)) {
      fail(`${OVERRIDES}.${name} matches its alias; drop the override.`);
    }
    overridden.set(shape.id, table.ref(name));
  }
  // Replace nested shapes that equal a named alias with a reference to it until nothing
  // changes: a parent can only match an alias once its own children print as names.
  let roots: ReadonlyArray<readonly [string, Shape]> = read;
  for (let pass = 0; ; pass++) {
    const replacements = new Map(overridden);
    for (const [name, shape] of roots) {
      if (nameable(shape) && !replacements.has(shape.id))
        replacements.set(shape.id, table.ref(name));
    }
    const memo = new Map<number, Shape>();
    const next = roots.map(
      ([name, shape]) => [name, table.rewriteChildren(shape, replacements, memo)] as const,
    );
    if (next.every(([, shape], index) => shape.id === roots[index]![1].id)) break;
    if (pass > 100) fail("Naming wire shapes did not converge.");
    roots = next;
  }
  const printer = new Printer(roots);
  const declarations = aliases.map((alias, index) =>
    printer.declaration(alias.name, roots[index]![1], alias.doc),
  );
  return `${HEADER}\n${declarations.join("\n\n")}\n`;
}

export const formatCockpitWireTypes = (code: string) =>
  Effect.tryPromise({
    try: () => format(generatedFile, code, {}),
    catch: (cause) => new CockpitWireTypesError({ reason: `oxfmt failed: ${String(cause)}` }),
  }).pipe(
    Effect.flatMap((result) =>
      result.errors.length > 0
        ? Effect.fail(
            new CockpitWireTypesError({
              reason: `oxfmt failed:\n${result.errors.map((error) => error.message).join("\n")}`,
            }),
          )
        : Effect.succeed(result.code),
    ),
  );

export const generateCockpitWireTypes = Effect.fn("generateCockpitWireTypes")(function* (
  root: string,
) {
  const code = yield* Effect.try({
    try: () => renderCockpitWireTypes(root),
    catch: (cause) =>
      isCockpitWireTypesError(cause) ? cause : new CockpitWireTypesError({ reason: String(cause) }),
  });
  return yield* formatCockpitWireTypes(code);
});

const DIFF_CONTEXT = 3;
// Beyond this many line pairs a full LCS costs more than it explains; show the region replaced.
const DIFF_LCS_LIMIT = 4_000_000;

const lineOps = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const ops: Array<string> = [];
  if (before.length * after.length > DIFF_LCS_LIMIT) {
    return [...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
  }
  const width = after.length + 1;
  const lcs = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        before[i] === after[j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      ops.push(` ${before[i++]}`);
      j++;
    } else if (
      j >= after.length ||
      (i < before.length && lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)
    ) {
      ops.push(`-${before[i++]}`);
    } else {
      ops.push(`+${after[j++]}`);
    }
  }
  return ops;
};

// One unified hunk around the changed lines, capped at `maxLines` so CI logs stay readable.
export const staleDiff = (before: string, after: string, label: string, maxLines = 60) => {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const from = Math.max(0, start - DIFF_CONTEXT);
  const toA = Math.min(a.length, endA + DIFF_CONTEXT);
  const toB = Math.min(b.length, endB + DIFF_CONTEXT);
  const body = [
    ...a.slice(from, start).map((line) => ` ${line}`),
    ...lineOps(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA, toA).map((line) => ` ${line}`),
  ];
  const lines = [
    `--- ${label} (committed)`,
    `+++ ${label} (generated)`,
    `@@ -${from + 1},${toA - from} +${from + 1},${toB - from} @@`,
    ...body.slice(0, maxLines),
  ];
  if (body.length > maxLines) lines.push(`... ${body.length - maxLines} more diff lines`);
  return lines.join("\n");
};

export const cockpitWireTypesCommand = Command.make(
  "generate-cockpit-wire-types",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Fail instead of writing when the generated file is stale."),
      Flag.withDefault(false),
    ),
  },
  ({ check }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, "..");
      const target = path.join(root, generatedFile);
      const code = yield* generateCockpitWireTypes(root);
      const current = yield* fs.readFileString(target).pipe(Effect.orElseSucceed(() => ""));
      if (current === code) {
        yield* Console.log(`${generatedFile} is up to date.`);
        return;
      }
      if (check) {
        return yield* new CockpitWireTypesError({
          reason: `${generatedFile} is stale. Run \`vp run generate:cockpit-wire-types\`.\n${staleDiff(current, code, generatedFile)}`,
        });
      }
      yield* fs.writeFileString(target, code);
      yield* Console.log(`Wrote ${generatedFile}.`);
    }),
).pipe(Command.withDescription("Generate the cockpit's zero-import JSON wire types."));

if (import.meta.main) {
  Command.run(cockpitWireTypesCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
