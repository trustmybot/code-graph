// Which fields of the graph an access reads or writes, by the TypeScript compiler (CODE_GRAPH.md,
// "A read or a write of a field links to the field"): the property it names at the access, `x.f`,
// `x["f"]`, a name a pattern takes, a name an object literal of a known type gives a value, or a
// namespace's variable. A property of a union is each member type's own. One the compiler gives no
// symbol for, as of an `any`, or whose declaration is no field of the graph, reaches none.
import type TS from "typescript5";
import type { ToolField } from "../contract.ts";
import type { TypeScriptModule } from "./compiler.ts";

/** A name an access can be written as. */
export type AccessName = TS.Identifier | TS.PrivateIdentifier | TS.StringLiteralLike | TS.NumericLiteral;

/** The fields by the file and the name of each, with its place in ToolInput.fields. */
export type FieldsByName = ReadonlyMap<string, readonly { index: number; field: ToolField }[]>;

const fieldKey = (path: string, name: string): string => `${path}\u0000${name}`;

/** Fields looked up by their file and name. */
export function fieldsByName(fields: readonly ToolField[]): FieldsByName {
  const held = new Map<string, { index: number; field: ToolField }[]>();
  fields.forEach((field, index) => {
    const key = fieldKey(field.path, field.name);
    const here = held.get(key) ?? [];
    here.push({ index, field });
    held.set(key, here);
  });
  return held;
}

/** Whether a node is a name an access can be written as. */
export const isAccessName = (ts: TypeScriptModule, node: TS.Node): node is AccessName => ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node);

/** Whether an object literal is the target of an assignment, `({ a } = b)`, and not a value. */
function isPattern(ts: TypeScriptModule, literal: TS.Node): boolean {
  let at = literal;
  for (let up = at.parent; up !== undefined; at = up, up = up.parent) {
    if (ts.isBinaryExpression(up)) return up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.left === at;
    if (ts.isForOfStatement(up) || ts.isForInStatement(up)) return up.initializer === at;
    const within = ts.isPropertyAssignment(up) ? up.initializer === at : ts.isObjectLiteralExpression(up) || ts.isArrayLiteralExpression(up) || ts.isSpreadElement(up) || ts.isSpreadAssignment(up) || ts.isParenthesizedExpression(up);
    if (!within) return false;
  }
  return false;
}

/**
 * Whether a type is a mapped one that gives its properties another type than those it is made from,
 * `{ [K in keyof Options]: string }`. The compiler names the property of `Options`, but a value of the
 * type is no `Options`. `Partial`, `Pick` and any other whose value type is `T[K]` keep it.
 */
function remaps(ts: TypeScriptModule, type: TS.Type): boolean {
  if (type.isUnionOrIntersection()) return type.types.some((t) => remaps(ts, t));
  if ((type.flags & ts.TypeFlags.Object) === 0 || ((type as TS.ObjectType).objectFlags & ts.ObjectFlags.Mapped) === 0) return false;
  const node = type.symbol?.declarations?.find((d) => ts.isMappedTypeNode(d));
  const value = node?.type;
  return value === undefined || !ts.isIndexedAccessTypeNode(value) || value.indexType.getText() !== node!.typeParameter.name.text;
}

/** The property of that name of a value of a type; none of a type that remaps another's. */
const propertyOf = (ts: TypeScriptModule, checker: TS.TypeChecker, type: TS.Type, name: string): TS.Symbol | undefined => (remaps(ts, type) ? undefined : checker.getPropertyOfType(type, name));

/**
 * The property an object literal's key gives a value: that of the type its place expects. Of a union,
 * the one member type the literal's own type fits; of several, which is written cannot be told.
 */
function writtenProperty(ts: TypeScriptModule, checker: TS.TypeChecker, literal: TS.ObjectLiteralExpression, name: string): TS.Symbol | undefined {
  const expected = checker.getContextualType(literal);
  if (expected === undefined) return undefined;
  const type = checker.getNonNullableType(expected);
  if (!type.isUnion()) return propertyOf(ts, checker, type, name);
  const own = checker.getTypeAtLocation(literal);
  const fitting = type.types.filter((t) => (t.flags & ts.TypeFlags.Object) !== 0 && checker.isTypeAssignableTo(own, t));
  return fitting.length === 1 ? propertyOf(ts, checker, fitting[0]!, name) : undefined;
}

/** The symbol an access names, before an alias or a union is followed. */
function accessed(ts: TypeScriptModule, checker: TS.TypeChecker, name: AccessName, read: boolean): TS.Symbol | undefined {
  const parent = name.parent;
  if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && (parent.propertyName ?? parent.name) === name) {
    return propertyOf(ts, checker, checker.getTypeAtLocation(parent.parent), name.text);
  }
  if (ts.isObjectLiteralElementLike(parent) && parent.name === name) {
    const literal = parent.parent;
    if (!ts.isObjectLiteralExpression(literal)) return undefined;
    const pattern = isPattern(ts, literal);
    // `{ a }` names the variable `a` and the property `a`: a value reads the one and writes the
    // other, a pattern the other way round.
    if (read !== pattern) return ts.isShorthandPropertyAssignment(parent) ? (pattern || read ? checker.getShorthandAssignmentValueSymbol(parent) : undefined) : undefined;
    if (!pattern) return writtenProperty(ts, checker, literal, name.text);
    return ts.isIdentifier(name) ? checker.getPropertySymbolOfDestructuringAssignment(name) : undefined;
  }
  const receiver = ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ? parent.expression : undefined;
  if (receiver !== undefined && receiver !== name && remaps(ts, checker.getApparentType(checker.getTypeAtLocation(receiver)))) return undefined;
  return checker.getSymbolAtLocation(name);
}

/** The name of the type that holds a field's declaration: null for a class with none, undefined when what it declares is no field of the graph. */
function holderOf(ts: TypeScriptModule, d: TS.Declaration): string | null | undefined {
  if (ts.isPropertyDeclaration(d)) return d.parent.name?.text ?? null;
  if (ts.isParameter(d)) return ts.isParameterPropertyDeclaration(d, d.parent) ? (d.parent.parent.name?.text ?? null) : undefined;
  if (ts.isPropertySignature(d)) {
    if (ts.isInterfaceDeclaration(d.parent)) return d.parent.name.text;
    let type: TS.Node = d.parent;
    while (ts.isParenthesizedTypeNode(type.parent)) type = type.parent;
    return ts.isTypeAliasDeclaration(type.parent) ? type.parent.name.text : undefined;
  }
  if (!ts.isVariableDeclaration(d) && !ts.isBindingElement(d)) return undefined;
  const around = ts.findAncestor(d, (n) => ts.isFunctionLike(n) || ts.isClassStaticBlockDeclaration(n) || ts.isModuleBlock(n) || ts.isSourceFile(n));
  return around !== undefined && ts.isModuleBlock(around) && ts.isIdentifier(around.parent.name) ? around.parent.name.text : undefined;
}

/** The fields of the graph an access reaches, by their places in ToolInput.fields. */
export function fieldsAt(ts: TypeScriptModule, checker: TS.TypeChecker, name: AccessName, read: boolean, fields: FieldsByName, pathOf: (file: TS.SourceFile) => string): number[] {
  let sym = accessed(ts, checker, name, read);
  if (sym === undefined) return [];
  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const found = new Set<number>();
  for (const root of checker.getRootSymbols(sym)) {
    for (const d of root.declarations ?? []) {
      const holder = holderOf(ts, d);
      if (holder === undefined) continue;
      const sf = d.getSourceFile();
      const start = sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1;
      const end = sf.getLineAndCharacterOfPosition(d.getEnd()).line + 1;
      const around = new Set<string>();
      for (let up: TS.Node | undefined = d.parent.parent; holder === null && up !== undefined; up = up.parent) if (ts.isClassLike(up) && up.name !== undefined) around.add(up.name.text);
      const here = (fields.get(fieldKey(pathOf(sf), name.text)) ?? []).filter(({ field }) => {
        const own = field.holder.slice(field.holder.lastIndexOf(".") + 1);
        return field.start <= end && field.end >= start && (holder === null ? !around.has(own) : own === holder);
      });
      if (here.length === 1) found.add(here[0]!.index);
    }
  }
  return [...found];
}
