/**
 * The parametrize rule, a may edge rule: a call `p(…)` of a test's parameter `p` that a
 * `pytest.mark.parametrize` mark fills may run each def or class of the repo written as a value of
 * `p` in the mark's list. pytest, not a call site of the repo, passes the value, so the parameter
 * rule sees no caller; each test case runs one value, so each is a may edge, and the call stays
 * unresolved.
 *
 * Example: `@pytest.mark.parametrize("FieldClass", [fields.Int, fields.Str])` over
 * `def test_x(FieldClass): FieldClass(allow_none=True)`: the call has may edges to `Int` and `Str`.
 *
 * Rule: python/README.md, "A parametrized parameter". What it relies on of pytest
 * (https://docs.pytest.org/en/stable/how-to/parametrize.html and the reference of
 * `pytest.mark.parametrize(argnames, argvalues, indirect=False, ids=None, scope=None)`):
 * - argnames is "a comma-separated string denoting one or more argument names, or a list/tuple of
 *   argument strings"; argvalues is a list of values, and "if N argnames were specified, argvalues
 *   must be a list of N-tuples, where each tuple-element specifies a value for its respective
 *   argname"; with one argname each entry is the value itself.
 * - `pytest.param(*values, marks=…, id=…)` is an entry whose positional arguments are its values.
 * - indirect: "If True or a list of argnames, the argnames are passed to the fixture via
 *   `request.param`", so such a name's value never reaches the parameter.
 * - Marks stack: several parametrize decorators each apply. A class's marks apply to each of its
 *   test methods, and to a subclass's since pytest 7.2; `pytestmark` at class or module level, a
 *   mark or a list of marks, applies to every test there ("Marking whole classes or modules"),
 *   which the fixture module reads (fixtures.ts, ParametrizedTests).
 * The pytest module (index.ts) gives the rule each collected test's marks, which it holds.
 */
import { calledFixtureKey, type ParametrizedTests } from "./fixtures.ts";
import type { Uri } from "../../facts.ts";
import { FIXTURE_NODE, NODE, type ParseNode, SIMPLE_ARGUMENT, scopeOf } from "../../syntax.ts";
import type { MayCandidate, MayEdgeRule, RuleContext } from "../../rules/contract.ts";
import { parameterOf, valueCandidates } from "../../rules/shared.ts";

/** The name the parametrize rule's may edges carry. */
export const PARAMETRIZE_RULE = "parametrize";
const PARAMETRIZE = "pytest.mark.parametrize";
const PARAM = "pytest.param";
/** How many imports a value list's name is followed through to the assignment that binds it. */
const MAX_IMPORT_STEPS = 4;

/**
 * The dotted name an expression names through an import of the module `pytest`: a name, or an
 * attribute chain rooted at one, whose one binding Python's lookup reaches (onlyBinding) is
 * `import pytest`, `import pytest as pt`, or `from pytest import mark` with or without `as`, an
 * absolute import pyright's own resolution leads to no file of the repo (importResolvesOutside), so
 * a repo's own `pytest.py` is not it, while pytest installed or not is. Null for anything else,
 * such as a name assigned `pytest.mark.parametrize`.
 */
const pytestName = (ctx: RuleContext, uri: Uri, expr: ParseNode): string | null => {
  const rest: string[] = [];
  let root = expr;
  while (root.nodeType === NODE.MemberAccess) {
    rest.unshift(root.d.member.d.value as string);
    root = root.d.leftExpr as ParseNode;
  }
  if (root.nodeType !== NODE.Name) return null;
  const binding = ctx.facts.onlyBinding(root);
  let module: ParseNode | undefined;
  let named: string[];
  if (binding?.nodeType === FIXTURE_NODE.ImportAs) {
    module = binding.d.module as ParseNode;
    const parts = (module.d.nameParts as ParseNode[]).map((n) => n.d.value as string);
    // `import a.b` binds `a`; `import a.b as c` binds `c` to `a.b`.
    named = binding.d.alias === undefined ? parts.slice(0, 1) : parts;
  } else if (binding?.nodeType === FIXTURE_NODE.ImportFromAs && binding.parent?.nodeType === FIXTURE_NODE.ImportFrom) {
    module = binding.parent.d.module as ParseNode;
    named = [...(module.d.nameParts as ParseNode[]).map((n) => n.d.value as string), binding.d.name.d.value as string];
  } else return null;
  if (module.d.leadingDots !== 0 || named[0] !== "pytest" || !ctx.facts.importResolvesOutside(uri, module)) return null;
  return [...named, ...rest].join(".");
};

/** A string literal's value, its parts joined; null for anything else, an f-string included. */
const stringValue = (e: ParseNode | undefined): string | null => {
  if (e?.nodeType !== FIXTURE_NODE.StringList) return null;
  const parts = e.d.strings as ParseNode[];
  return parts.every((s) => s.nodeType === FIXTURE_NODE.String) ? parts.map((s) => s.d.value as string).join("") : null;
};

/** The argument names a mark's argnames give, as pytest splits them: one string split by commas, each name stripped, or a list or tuple of strings; null for anything else. */
const argNames = (e: ParseNode | undefined): string[] | null => {
  const one = stringValue(e);
  if (one !== null) return one.split(",").map((n) => n.trim()).filter((n) => n !== "");
  if (e?.nodeType !== FIXTURE_NODE.List && e?.nodeType !== FIXTURE_NODE.Tuple) return null;
  const names = (e.d.items as ParseNode[]).map(stringValue);
  return names.every((n) => n !== null) ? (names as string[]) : null;
};

/** Whether an expression is the constant written `False`. */
const isFalse = (ctx: RuleContext, uri: Uri, e: ParseNode): boolean => e.nodeType === NODE.Constant && ctx.facts.text(uri)?.slice(e.start, e.start + e.length) === "False";

/** The items of a list or tuple literal; null for anything else. */
const literalItems = (e: ParseNode): ParseNode[] | null => (e.nodeType === FIXTURE_NODE.List || e.nodeType === FIXTURE_NODE.Tuple ? (e.d.items as ParseNode[]) : null);

/**
 * The items of the list or tuple literal a name holds when it is bound exactly once, at a module's
 * top, by a plain assignment of that literal, with the file they are written in: the name's one
 * binding where it is looked up (onlyBinding), or an import that is its one binding, followed by
 * pyright's definition to such a name in another module, at most MAX_IMPORT_STEPS imports. Null
 * for anything else: a name bound twice or under `global`, a value built by a call, a comprehension
 * or a concatenation.
 */
const listNamed = (ctx: RuleContext, uri: Uri, name: ParseNode, steps: number): { uri: Uri; items: ParseNode[] } | null => {
  const { facts } = ctx;
  const binding = facts.onlyBinding(name);
  if (binding?.nodeType === FIXTURE_NODE.Assignment) {
    const target = binding.d.leftExpr as ParseNode;
    const written = target.nodeType === FIXTURE_NODE.TypeAnnotation ? (target.d.valueExpr as ParseNode) : target;
    if (written.nodeType !== NODE.Name || written.d.value !== name.d.value || scopeOf(binding)?.nodeType !== NODE.Module) return null;
    const items = literalItems(binding.d.rightExpr as ParseNode);
    return items === null ? null : { uri, items };
  }
  if (binding?.nodeType !== FIXTURE_NODE.ImportFromAs || steps === 0) return null;
  const decls = facts.definitionsAt(uri, facts.positionAt(uri, name.start));
  if (decls.length !== 1 || !facts.inRepo(decls[0]!.uri)) return null;
  const declared = facts.nameAt(decls[0]!.uri, decls[0]!.range);
  return declared === null ? null : listNamed(ctx, decls[0]!.uri, declared, steps - 1);
};

/**
 * The values a `pytest.mark.parametrize(...)` call writes for the argument name `p`: each entry of
 * its argvalues, a list or tuple literal or a name listNamed reads, at `p`'s position among its
 * argnames; an entry `pytest.param(...)` gives its positional values. With one argname the entry is
 * the value; with N, an entry is read only when it holds exactly N values. Each value comes with the
 * file it is written in. None when the mark sends
 * `p` to a fixture (`indirect=True`, `p` in `indirect=[...]`, or an `indirect` not read), when an
 * argument is unpacked, or when argnames or argvalues are of another shape. A starred entry is skipped.
 */
const markValues = (ctx: RuleContext, uri: Uri, mark: ParseNode, p: string): { uri: Uri; value: ParseNode }[] => {
  const args = mark.d.args as ParseNode[];
  if (args.some((a) => a.d.argCategory !== SIMPLE_ARGUMENT)) return [];
  const positional = args.filter((a) => a.d.name === undefined).map((a) => a.d.valueExpr as ParseNode);
  const keyword = (k: string): ParseNode | undefined => args.find((a) => a.d.name?.d.value === k)?.d.valueExpr as ParseNode | undefined;
  const names = argNames(keyword("argnames") ?? positional[0]);
  const at = names?.indexOf(p) ?? -1;
  if (names === null || at === -1) return [];
  const indirect = keyword("indirect");
  if (indirect !== undefined && !isFalse(ctx, uri, indirect)) {
    const sent = argNames(literalItems(indirect) === null ? undefined : indirect);
    if (sent === null || sent.includes(p)) return [];
  }
  const listed = keyword("argvalues") ?? positional[keyword("argnames") === undefined ? 1 : 0];
  if (listed === undefined) return [];
  const literal = literalItems(listed);
  const list = literal !== null ? { uri, items: literal } : listed.nodeType === NODE.Name ? listNamed(ctx, uri, listed, MAX_IMPORT_STEPS) : null;
  if (list === null) return [];
  const values: { uri: Uri; value: ParseNode }[] = [];
  for (const entry of list.items) {
    if (entry.nodeType === FIXTURE_NODE.Unpack) continue;
    let held: ParseNode[] | null;
    if (entry.nodeType === FIXTURE_NODE.Call && pytestName(ctx, list.uri, entry.d.leftExpr as ParseNode) === PARAM) {
      const given = entry.d.args as ParseNode[];
      held = given.some((a) => a.d.argCategory !== SIMPLE_ARGUMENT) ? null : given.filter((a) => a.d.name === undefined).map((a) => a.d.valueExpr as ParseNode);
    } else held = names.length === 1 ? [entry] : literalItems(entry);
    const value = held !== null && held.length === names.length ? held[at] : undefined;
    if (value !== undefined && value.nodeType !== FIXTURE_NODE.Unpack) values.push({ uri: list.uri, value });
  }
  return values;
};

/** The call of a mark at an offset of a file pyright reads: the innermost call that starts there. */
const markAt = (ctx: RuleContext, file: string, offset: number): ParseNode | null => {
  const tree = ctx.facts.tree(file);
  for (let n = tree === undefined ? undefined : ctx.facts.nodeAt(tree, offset); n !== undefined && n.start === offset; n = n.parent) {
    if (n.nodeType === NODE.Call) return n;
  }
  return null;
};

/**
 * The parametrize rule over each collected test's `parametrize` marks, as the fixture module read
 * them for one program (python/README.md, "A parametrized parameter"). A call is its own when it is
 * a written call of a bare name `p`, unresolved, in the own body of a test function, not in a def,
 * lambda, class or comprehension nested in it, and `p` is a parameter of that function as the
 * parameter rule reads one (parameterOf): not `*args`, `**kwargs` or the receiver, not named by
 * `global` or `nonlocal`, not bound again before the call. Each value a mark that is
 * `pytest.mark.parametrize` writes for `p` (markValues) is read as the parameter rule reads an
 * argument (valueCandidates), with the value written in the mark as what the call runs it by, so
 * the call is a caller of that def for the parameter rule. It runs on the "every call" pass: the called-value rule, which
 * answers a call of a parameter, ends the walk of an "each call" pass first.
 */
export const parametrizeRule = (parametrized: ParametrizedTests): MayEdgeRule => ({
  name: PARAMETRIZE_RULE,
  pass: "every call",
  candidates: (call, soFar, ctx) => {
    if (call.kind !== "named" || call.site?.nodeType !== NODE.Call || call.callee !== call.name || !("state" in soFar) || soFar.state !== "unresolved") return [];
    const fn = scopeOf(call.name);
    if (fn?.nodeType !== NODE.Function) return [];
    const marks = parametrized.get(calledFixtureKey(call.file, (fn.d.name as ParseNode).start));
    if (marks === undefined) return [];
    const p = parameterOf(ctx, call.uri, call.name, call.site);
    if (p === null || p.fn !== fn) return [];
    const found: MayCandidate[] = [];
    for (const { file, offset } of marks) {
      const uri = ctx.facts.uriOf(file);
      const mark = markAt(ctx, file, offset);
      if (mark === null || pytestName(ctx, uri, mark.d.leftExpr as ParseNode) !== PARAMETRIZE) continue;
      for (const written of markValues(ctx, uri, mark, p.name)) {
        // Each comes with the value written in the mark, which the test's call of `p` runs it by.
        found.push(...valueCandidates(ctx, ctx.facts.fileOf(written.uri), written.uri, written.value, () => null));
      }
    }
    return found;
  },
});
