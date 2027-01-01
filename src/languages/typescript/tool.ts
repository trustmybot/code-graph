// Type-based resolution for TypeScript and JavaScript (trustmybot/tmb#311): the TypeScript compiler makes the edges
// of the graph's calls. It asks the compiler; it does not imitate it. For each call the built-in
// parser found, the compiler's checker names what the callee is: one symbol, or, for a member of a
// union or an intersection type, one symbol per member type, each of which the call can go to
// (trustmybot/tmb#344). Each symbol's declarations give it:
// - a node, when they are exactly one node of the graph: a declaration of a value in the repo that
//   is a node by "Node labels", in the same file, of the same name, its lines overlapping the
//   node's. An overload set and a merged declaration are one symbol, whose one node is the
//   declaration that runs, or, for a method that has only declarations, each of them, as a method
//   of an interface declared twice (trustmybot/tmb#373);
// - external, when every declaration is outside the repo: the compiler's lib, or an installed
//   package;
// - nothing known, otherwise: a declaration that is no node (a parameter, a local value, an
//   overload signature), or more than one node, as a function declared twice in one scope,
//   where only one of them runs.
// The call resolves to each symbol's node when at least one has one; else it is external when
// every symbol is; else unresolved, as is a call with no answer. No answer is ever replaced by a
// guess.
//
// The compiler can throw while it answers, as when a question runs out of stack. That costs the place
// asked about, which stays unresolved with the reason `tool-error`, and the checker: it writes its state
// and the syntax trees' flow graph as it goes and restores neither when it throws, so an answer it
// gives after may be wrong. Every program is then made anew, its files parsed again, and the next
// question asked of it, a bounded number of times in a run. A file the compiler fails at is set aside
// until every other file has its answers, and one it keeps failing on is asked no more; a file it
// cannot read is left out (failures.ts), and one note says what was lost. The tool fails as a whole
// when no program can be made, or when the bound is reached with files it never failed at unanswered:
// the repo is then resolved by name, never left mostly unresolved. The reasons and the may edges, which
// only add to an answer, come after every call and member read, so an error there never costs an answer.
//
// A call whose callee is no name is answered from the compiler's facts too: `super(...)` as a
// construction of the class's base, through the `extends` expression's name, and unresolved when
// that is no name, such as a mixin call; a dynamic `import(...)` is external, a call of the
// language's module loader; any other, as `f()()` or `a[k]()`, is external only on proof that code
// outside the repo runs: the call's resolved signature is declared outside by a function, a
// method, a constructor, a class or an accessor, not by a type alone; else unresolved
// (unnamedAnswer). Two calls of one file that share a key are both unresolved (callsOf).
//
// code-graph uses only its pinned TypeScript compiler (CODE_GRAPH.md, "Name-based and type-based resolution"), installed
// on ask into its tools folder, never the repo's own or one on the PATH, so one code-graph gives one
// answer. The compiler's code and its default library are loaded from that copy (load.ts) only
// when type-based resolution builds a graph; a repo's own `typescript` package is never loaded. The repo's files are read from the commit; its installed
// packages, which git does not hold, from its `node_modules` folder when there is one, and without
// them a call of a package is unresolved. A layer it built records the compiler's version and the
// packages installed in each `node_modules` folder the compiler looked in; a read that finds either
// changed rebuilds it (trustmybot/tmb#325).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type TS from "typescript5";
import { COMPILER_HOLDS, loadCompiler } from "./load.ts";
import { type AccessName, fieldsAt, fieldsByName, isAccessName } from "./accesses.ts";
import type { AccessAnswer, BuiltWith, FoundCopy, LanguageTool, ToolAnswer, ToolCall, ToolInput, ToolNode, ToolRelease, UnresolvedReason } from "../contract.ts";
import { clip, oneLine } from "../kit.ts";
import { npmRelease } from "../npm.ts";
import { calleeOf, type CommitFiles, isBodilessMethod, isCallNode, originalNames, type TypeScriptModule } from "./compiler.ts";
import { errorText, Failures, type LostPlace } from "./failures.ts";
import { missingDependencyNotes } from "./missing.ts";
import { outsideProduced } from "./produced.ts";
import { projectsOf } from "./projects.ts";
import { CALLEE_TEXT_MAX, unwrapCallee } from "./rules.ts";
import { type Answered, type CallSite, type MayCandidate, type MayEdgeRule, callerAround, mayEdgeRules, namedSymbolAround, ownNode, type RuleContext, unwrapped as passedOn } from "./rules/registry.ts";

// Every unresolved answer of this tool says why (UnresolvedReason, README.md, "Why a call is
// unresolved"): the type holds no answer without a reason.
type NotLinked = { state: "external" } | { state: "unresolved"; reason: UnresolvedReason };
const EXTERNAL: NotLinked = { state: "external" };
/** An unresolved answer that says why. */
const unresolvedFor = (reason: UnresolvedReason): NotLinked => ({ state: "unresolved", reason });
/**
 * The answer for a call the compiler gives no answer for: none found at the graph's place and name,
 * or one of two calls that share a key, so which answer is the call's cannot be told.
 */
const NOT_ANSWERED: NotLinked = unresolvedFor("tool-error");
const OWN: ToolAnswer = { call: "own" };
/** The answer for a member read as a value that is proven to hold no function. */
const HOLDS_NO_FUNCTION: ToolAnswer = { call: false };
/** The types of the compiler's library that any function has. */
const FUNCTION_TYPES = new Set(["Function", "CallableFunction", "NewableFunction", "Object"]);
const isExternal = (answer: ToolAnswer): boolean => "state" in answer && answer.state === "external";

/**
 * The compiler code-graph uses, and the only one: version 5.9.3 of the `typescript` package, from the npm
 * registry, checked against the sha512 the registry publishes for it.
 */
export const TYPESCRIPT_PIN: ToolRelease = npmRelease("typescript", "5.9.3", "jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==");

/** A copy of the compiler, with its default library, loaded on first use: type-based resolution alone needs it. */
type Compiler = { ts: TypeScriptModule; library: ReadonlyMap<string, string> };
/** Each copy loaded, by its folder. */
const loaded = new Map<string, Compiler>();

/** The copy of the compiler in a folder, or why it cannot be loaded. */
function compilerAt(folder: string): Compiler | { unavailable: string } {
  const known = loaded.get(folder);
  if (known !== undefined) return known;
  try {
    const copy = loadCompiler(folder);
    loaded.set(folder, copy);
    return copy;
  } catch (error) {
    return { unavailable: `the compiler at ${folder} did not load (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** A function or a class written as a value. */
const isFunctionValue = (ts: TypeScriptModule, e: TS.Expression | undefined): boolean =>
  e !== undefined && (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e));

/**
 * Whether a variable, or a name a destructuring binds, is one the whole file can see, exported or
 * not: declared by a statement of the file itself, or a `var` no function holds, in whatever block
 * or loop it is written. A `let` or `const` bound by a loop or a block, a catch's name, and any
 * name bound in a function is a local.
 */
function fileLevel(ts: TypeScriptModule, d: TS.VariableDeclaration | TS.BindingElement): boolean {
  let n: TS.Node = d;
  while (ts.isBindingElement(n) || ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) n = n.parent;
  if (!ts.isVariableDeclaration(n)) return false;
  // A `var` is scoped to the function, static block or namespace around it, else to the file,
  // whatever block or loop it is written in; a `let` or `const` to its own block or loop, and a
  // catch's name to its catch.
  if (ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.BlockScoped) === 0) {
    let scope: TS.Node = n.parent;
    while (!ts.isSourceFile(scope) && !ts.isFunctionLike(scope) && !ts.isClassStaticBlockDeclaration(scope) && !ts.isModuleBlock(scope)) scope = scope.parent;
    return ts.isSourceFile(scope);
  }
  const statement = n.parent.parent;
  return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent);
}

/**
 * Whether a declaration of a called value is a node of the graph by "Node labels": a callable
 * with a body (a function written as a variable's, a field's or a property's value included), a
 * method that has only a declaration (compiler.ts, isBodilessMethod), a type that makes objects,
 * or a global variable, a name a statement of the file declares, each name a destructuring binds
 * included (trustmybot/tmb#322), and a `var` no function holds (trustmybot/tmb#341). A local is no
 * node: a parameter, or a variable whose value is no function written there, bound inside a
 * callable, or by a `let` or `const` of a loop or a block, or a catch, at the top of the file; nor
 * is any other signature with no body, such as an overload beside its body.
 */
function isNodeDeclaration(ts: TypeScriptModule, d: TS.Declaration): boolean {
  if (ts.isFunctionLike(d)) return ("body" in d && d.body !== undefined) || isBodilessMethod(ts, d);
  if (ts.isClassLike(d)) return true;
  if (ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) return isFunctionValue(ts, d.initializer);
  if (ts.isVariableDeclaration(d)) return isFunctionValue(ts, d.initializer) || fileLevel(ts, d);
  if (ts.isBindingElement(d)) return fileLevel(ts, d);
  return false;
}

/** The name a declaration declares, when it is written as one. */
function declaredName(ts: TypeScriptModule, d: TS.Declaration): string | null {
  const name = ts.getNameOfDeclaration(d);
  if (name === undefined) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

const lineOf = (sf: TS.SourceFile, pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

/** A call's place in its file: its position (ToolCall) and the name it calls. */
const placeKey = (pos: number, name: string): string => `${pos}\u0000${name}`;

/** A question to the checker about one call, for the keys no call before it took. */
type Question = { keys: string[]; ask: (checker: TS.TypeChecker) => ToolAnswer };
/**
 * What a file asks of the checker of its program: a question per call, in the order they are
 * written; its call sites by the same keys, the calls the may edge rules read (rules/), none for a
 * shared key; its members read by name, `r.x` or `r["x"]`, by the same keys, which are no sites
 * of a call; and, by the same keys, the names its accesses of a field are asked at.
 */
type FileCalls = {
  checker: TS.TypeChecker;
  questions: Question[];
  shared: Set<string>;
  sites: Map<string, CallSite["node"]>;
  members: Map<string, TS.Identifier | TS.PrivateIdentifier | TS.StringLiteralLike>;
  names: Map<string, AccessName>;
};

/** The compiler's answers for the graph's calls and members read as a value, one each, in order. */
function answerCalls({ ts, library }: Compiler, repoDir: string, input: ToolInput, note: (text: string) => void, readFrom: (places: readonly string[]) => void, accessed?: (answers: readonly AccessAnswer[]) => void): ToolAnswer[] {
  const root = path.resolve(repoDir);
  // The programs read the source files and the settings files of the commit, the default library of
  // code-graph's copy, and the installed packages of the working tree. Each file with calls is answered
  // in the program of the project that owns it (projects.ts).
  const texts = new Map<string, string>([...input.configs, ...input.files]);
  const files: CommitFiles = { texts, installed: true, library, read: input.read, lookedIn: (dir) => readFrom([dir]) };
  const called = new Set(input.calls.map((call) => call.path));
  const owned = new Set([...called, ...(input.accesses ?? []).map((access) => access.path)]);
  const failures = new Failures();
  const accessKeys = new Map<string, Set<string>>();
  for (const { path: file, pos, name } of input.accesses ?? []) accessKeys.set(file, (accessKeys.get(file) ?? new Set()).add(placeKey(pos, name)));
  const projects = projectsOf(ts, root, files, owned, failures);
  // What is read of the programs there are now, and forgotten with them (startOver).
  const read = new Map<string, FileCalls | null>();
  let ruleContext: RuleContext | null = null;
  let repoFiles: { file: TS.SourceFile; checker: TS.TypeChecker }[] | null = null;
  // The site of each call that has an answer the may edge rules can read, once every call has its answer.
  let sites: (Site | null)[] = [];
  /**
   * Forgets every program, which is made anew when next asked for. For after the compiler threw:
   * what its checker answers next may be wrong. It counts as a fresh start of the run when there was a program to forget.
   */
  const startOver = (error: unknown): void => {
    if (projects.startOver()) failures.startedOver(error);
    read.clear();
    ruleContext = null;
    repoFiles = null;
    for (const site of sites) site?.forget();
  };
  /** The file being answered, told on once per change of it (ToolInput.answering). */
  let current: string | null = null;
  const answering = (file: string | null): void => {
    if (file !== current) input.answering?.(file);
    current = file;
  };
  const rel = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const inRepo = (sf: TS.SourceFile) => input.files.has(rel(sf.fileName));

  const nodesByFile = new Map<string, { index: number; node: ToolNode }[]>();
  input.nodes.forEach((node, index) => {
    const here = nodesByFile.get(node.path) ?? [];
    here.push({ index, node });
    nodesByFile.set(node.path, here);
  });

  /**
   * The node a declaration in the repo is: of its name, in its file, its lines overlapping the
   * declaration's. A function of the same name written inside it (`const f = () => function f() {}`)
   * overlaps it too: of several, the node is the one that starts where the declaration, its name or
   * its value starts, when only one does.
   */
  const nodesOf = (d: TS.Declaration): number[] => {
    const name = declaredName(ts, d);
    if (name === null || !isNodeDeclaration(ts, d)) return [];
    const sf = d.getSourceFile();
    const start = lineOf(sf, d.getStart(sf));
    const end = lineOf(sf, d.getEnd());
    const overlapping = (nodesByFile.get(rel(sf.fileName)) ?? []).filter(({ node }) => node.name === name && node.start <= end && node.end >= start);
    if (overlapping.length <= 1) return overlapping.map(({ index }) => index);
    const named = ts.getNameOfDeclaration(d);
    const value = "initializer" in d ? (d.initializer as TS.Expression | undefined) : undefined;
    const starts = new Set([start, ...[named, value].filter((n) => n !== undefined).map((n) => lineOf(sf, n.getStart(sf)))]);
    const starting = overlapping.filter(({ node }) => starts.has(node.start));
    return (starting.length === 1 ? starting : overlapping).map(({ index }) => index);
  };

  /** Whether the compiler has no type for a value: `any`, `unknown`, or the type it gives code it could not read. */
  const untyped = (type: TS.Type): boolean => (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;

  /** The value a member name is read from, `r` of `r.f` or `r["f"]`; undefined for a name that is no member. */
  const receiverOf = (name: TS.Node): TS.Expression | undefined => {
    const parent = name.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === name) return parent.expression;
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === name) return parent.expression;
    return undefined;
  };

  /**
   * Why a callee the compiler gives no symbol for is unresolved: a member of a value it has no type
   * for; a member read through an index signature, a value held in a map; else no declaration.
   */
  const noSymbolReason = (checker: TS.TypeChecker, callee: TS.Node): UnresolvedReason => {
    const receiver = receiverOf(callee);
    if (receiver === undefined) return "no-declaration";
    const type = checker.getTypeAtLocation(receiver);
    if (untyped(type)) return "untyped-receiver";
    return checker.getIndexInfosOfType(type).length > 0 ? "indirect" : "no-declaration";
  };

  /**
   * Whether a type takes a member every function has from the library's `Function`: it is that type,
   * extends it, or is an intersection with it. The compiler gives such a type no call signature.
   */
  const hasFunctionMembers = (checker: TS.TypeChecker, type: TS.Type): boolean =>
    ["apply", "call", "bind"].some((name) =>
      checker.getPropertyOfType(type, name)?.declarations?.some((d) => ts.isInterfaceDeclaration(d.parent) && FUNCTION_TYPES.has(d.parent.name.text) && !inRepo(d.getSourceFile())),
    );

  /**
   * Whether a value of a type may be a function. A type that says nothing of its values, as `any`, a
   * type parameter with no bound, `object` or `{}`, may hold one.
   */
  const mayHoldFunction = (checker: TS.TypeChecker, type: TS.Type): boolean => {
    if (untyped(type) || (type.flags & ts.TypeFlags.NonPrimitive) !== 0) return true;
    if (type.isUnion()) return type.types.some((t) => mayHoldFunction(checker, t));
    if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0 || checker.getSignaturesOfType(type, ts.SignatureKind.Construct).length > 0) return true;
    if (hasFunctionMembers(checker, type)) return true;
    // A value of an intersection is of each of its types: one that no function is settles it. Beside a
    // type parameter that may be a function, an object type only names members the function has.
    if (type.isIntersection()) {
      const open = type.types.some((t) => (t.flags & ts.TypeFlags.Instantiable) !== 0 && mayHoldFunction(checker, t));
      return type.types.every((t) => mayHoldFunction(checker, t) || (open && ((checker.getBaseConstraintOfType(t) ?? t).flags & ts.TypeFlags.Object) !== 0));
    }
    if ((type.flags & ts.TypeFlags.Instantiable) !== 0) {
      const bound = checker.getBaseConstraintOfType(type);
      return bound === undefined || bound === type || mayHoldFunction(checker, bound);
    }
    if ((type.flags & ts.TypeFlags.Object) === 0) return false;
    if (FUNCTION_TYPES.has(type.symbol?.name) && (type.symbol.declarations ?? []).every((d) => !inRepo(d.getSourceFile()))) return true;
    return checker.getPropertiesOfType(type).length === 0 && checker.getIndexInfosOfType(type).length === 0;
  };

  /**
   * Whether a member read as a value is proven to hold no function: by the type its declaration
   * gives it, or, for a key of a map, by the type of the map's values. A member the compiler finds
   * no declaration of, on a receiver of any other type, is not proven.
   */
  const holdsNoFunction = (checker: TS.TypeChecker, member: TS.Identifier | TS.PrivateIdentifier | TS.StringLiteralLike): boolean => {
    const sym = checker.getSymbolAtLocation(member);
    if (sym !== undefined) return !mayHoldFunction(checker, checker.getTypeOfSymbolAtLocation(sym, member));
    const receiver = receiverOf(member);
    if (receiver === undefined) return false;
    // An array's index signature says nothing of a key that is no number.
    const values = checker.getIndexInfosOfType(checker.getTypeAtLocation(receiver)).filter((info) => (info.keyType.flags & ts.TypeFlags.Number) === 0 || /^\d+$/.test(member.text));
    return values.length > 0 && values.every((info) => !mayHoldFunction(checker, info.type));
  };

  /**
   * The answer for a member read as a value: a call's of that name, but an accessor's getter for one
   * that has a setter too, and, where a call would be unresolved, that the member holds no function
   * when its type proves it.
   */
  const readAnswer = (checker: TS.TypeChecker, member: TS.Identifier | TS.PrivateIdentifier | TS.StringLiteralLike): ToolAnswer => {
    const answer = answerOf(checker, member, getterAnswer);
    if (!("state" in answer) || answer.state !== "unresolved") return answer;
    return holdsNoFunction(checker, member) ? HOLDS_NO_FUNCTION : answer;
  };

  const answerOf = (
    checker: TS.TypeChecker,
    callee: TS.Identifier | TS.PrivateIdentifier | TS.StringLiteralLike,
    answerOfSymbol: (sym: TS.Symbol) => { nodes: number[] } | NotLinked = (sym) => symbolAnswer(sym),
  ): ToolAnswer => {
    let sym = checker.getSymbolAtLocation(callee);
    if (sym === undefined) return unresolvedFor(noSymbolReason(checker, callee));
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    // A member of a union or an intersection type is each member type's own member: the compiler
    // gives one symbol for each, its root symbols, and the call can go to any of them.
    const targets = new Set<number>();
    let external = 0;
    const reasons = new Set<UnresolvedReason>();
    const roots = checker.getRootSymbols(sym);
    for (const root of roots) {
      const answer = answerOfSymbol(root);
      if ("nodes" in answer) for (const node of answer.nodes) targets.add(node);
      else if (answer.state === "external") external++;
      else reasons.add(answer.reason);
    }
    const [first, ...more] = [...targets];
    if (first !== undefined) return { nodes: [first, ...more] };
    if (external === roots.length && roots.length > 0) return EXTERNAL;
    // The roots left unresolved say why when they agree, and when every root left is unresolved;
    // roots that differ, or some external and some not, are the members of the receiver's type,
    // and the value it holds at run time decides which one runs.
    if (roots.length === 0) return unresolvedFor("no-declaration");
    const [only] = reasons;
    return unresolvedFor(reasons.size === 1 && only !== undefined ? only : "indirect");
  };

  /**
   * One symbol's answer: its nodes, external when every declaration is, else unresolved. A symbol
   * whose code runs in one place is that one node; a method that has only declarations, as one
   * of an interface declared twice (trustmybot/tmb#373), is each of them.
   */
  const symbolAnswer = (sym: TS.Symbol): { nodes: number[] } | NotLinked => {
    const decls = sym.declarations ?? [];
    if (decls.length === 0) return unresolvedFor("no-declaration");
    const own = decls.filter((d) => inRepo(d.getSourceFile()));
    if (own.length === 0) return EXTERNAL;
    // A method declared in one place and defined in another, as an interface merged with a class,
    // is the definition, the code that runs; its declarations are its nodes only when it has none.
    const defined = own.filter((d) => !isBodilessMethod(ts, d));
    const definedNodes = new Set(defined.flatMap(nodesOf));
    if (definedNodes.size > 0) return definedNodes.size === 1 ? { nodes: [...definedNodes] } : unresolvedFor("ambiguous");
    // None runs: a call of it goes to each of its declarations that is a node.
    const declared = new Set(own.flatMap(nodesOf));
    if (declared.size > 0) return { nodes: [...declared] };
    // No declaration of the repo is a node: when each holds a value, the call is of that value;
    // else they are signatures with no body, as a `declare function`, which declare no code of the repo.
    return unresolvedFor(own.every(holdsValue) ? "indirect" : "no-declaration");
  };

  /**
   * One symbol's answer for a read: of an accessor with a getter and a setter, the getter's node
   * alone. Two halves on one line overlap each other's nodes, which come in the order written.
   */
  const getterAnswer = (sym: TS.Symbol): { nodes: number[] } | NotLinked => {
    const halves = (sym.declarations ?? []).filter((d) => ts.isAccessor(d));
    const getters = halves.filter((d) => ts.isGetAccessor(d));
    const getter = getters[0];
    if (getter === undefined || getters.length > 1 || halves.length === 1 || !inRepo(getter.getSourceFile())) return symbolAnswer(sym);
    const nodes = nodesOf(getter);
    const here = halves.filter((d) => d.getSourceFile() === getter.getSourceFile() && nodesOf(d).some((node) => nodes.includes(node))).sort((a, b) => a.pos - b.pos);
    const own = nodes.length === 1 ? nodes[0] : nodes.length === here.length ? [...nodes].sort((a, b) => a - b)[here.indexOf(getter)] : undefined;
    return own === undefined ? symbolAnswer(sym) : { nodes: [own] };
  };

  /**
   * Whether a declaration with no node binds a value, so a call of its name calls whatever function
   * the value holds: a parameter, a variable or a name a destructuring binds, a field or a property,
   * a property of a type, or a method signature of a type with no name, which declares a member that
   * holds whatever function is stored in it.
   */
  const holdsValue = (d: TS.Declaration): boolean =>
    ts.isParameter(d) ||
    ts.isVariableDeclaration(d) ||
    ts.isBindingElement(d) ||
    ts.isPropertyDeclaration(d) ||
    ts.isPropertyAssignment(d) ||
    ts.isShorthandPropertyAssignment(d) ||
    ts.isPropertySignature(d) ||
    (ts.isMethodSignature(d) && !isBodilessMethod(ts, d));

  /** An expression without the parentheses around it. */
  const unwrapped = (e: TS.Expression): TS.Expression => (ts.isParenthesizedExpression(e) ? unwrapped(e.expression) : e);

  /** What a node wraps when the rules read a callee through it (rules.ts, unwrapCallee): parentheses or a prefix operator, never `++` or `--`. */
  const compilerWrapped = (n: TS.Expression): TS.Expression | undefined => {
    if (ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n) || ts.isTypeOfExpression(n) || ts.isVoidExpression(n) || ts.isDeleteExpression(n)) return n.expression;
    if (ts.isPrefixUnaryExpression(n) && n.operator !== ts.SyntaxKind.PlusPlusToken && n.operator !== ts.SyntaxKind.MinusMinusToken) return n.operand;
    return undefined;
  };

  /**
   * Whether a signature's declaration is code that runs outside the repo, or stands for such code:
   * a function, a method, a constructor, a class, an accessor, a function expression or an arrow
   * function, each declared in the compiler's library or an installed package, as `declare
   * function fetch` in a declaration file. A signature that is only a type, a function type or a
   * call signature of an interface or a type literal, says nothing of which function runs.
   */
  const runsOutside = (d: TS.Declaration | undefined): boolean =>
    d !== undefined &&
    !inRepo(d.getSourceFile()) &&
    (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ts.isConstructorDeclaration(d) || ts.isClassLike(d) || ts.isAccessor(d) || ts.isFunctionExpression(d) || ts.isArrowFunction(d));

  /**
   * The key of an element access `r["x"]` written as a string, which names the member `r.x` names:
   * the compiler gives the member's symbol at the key as at the name.
   */
  const stringKeyOf = (e: TS.Expression): TS.StringLiteralLike | null => (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression : null);

  /** The values a callee can have: each branch of `a ?? b`, `a || b` and a conditional, else itself. */
  const valuesOf = (e: TS.Expression): TS.Expression[] => {
    const v = unwrapped(e);
    if (ts.isBinaryExpression(v) && (v.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || v.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return [...valuesOf(v.left), ...valuesOf(v.right)];
    if (ts.isConditionalExpression(v)) return [...valuesOf(v.whenTrue), ...valuesOf(v.whenFalse)];
    return [v];
  };

  /**
   * The answer for a call whose callee is no name:
   * - `super(...)` is a construction of the class's base: the `extends` expression's name goes
   *   the way a `new Base(...)` callee does; a base that is no name, such as a mixin call, has no
   *   symbol to follow, so the call is unresolved;
   * - a dynamic `import(...)` calls the language's module loader, no definition of the repo;
   * - an element access whose key is a string, `r["x"]`, names the member `r.x` names, and is
   *   answered as that name is (answerOf): resolved, external or unresolved alike;
   * - any other: external only on proof that code outside the repo runs, else unresolved. The
   *   proof is the call's resolved signature, declared by code that runs outside (runsOutside); a
   *   function type says nothing of which function runs, wherever it is declared. A callee with
   *   several values (`a ?? b`, `a || b`, a conditional) is external only when each value is: a
   *   name by the standard a named callee is held to (answerOf), any other value by each signature
   *   its type has.
   */
  const unnamedAnswer = (checker: TS.TypeChecker, call: TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression, callee: TS.Expression): ToolAnswer => {
    if (callee.kind === ts.SyntaxKind.SuperKeyword) {
      const extended = ts.findAncestor(call.parent, ts.isClassLike)?.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      const base = extended === undefined ? undefined : unwrapped(extended);
      if (base !== undefined && ts.isIdentifier(base)) return answerOf(checker, base);
      if (base !== undefined && ts.isPropertyAccessExpression(base)) return answerOf(checker, base.name);
      // A base that is no name, such as a mixin call, is a value made at run time; a class with no
      // base, or a `super(...)` outside a class, declares nothing to construct.
      return unresolvedFor(base === undefined ? "no-declaration" : "indirect");
    }
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return EXTERNAL;
    const values = valuesOf(callee);
    const key = values.length === 1 ? stringKeyOf(values[0]!) : null;
    if (key !== null) return answerOf(checker, key);
    if (values.length === 1) {
      const declaration = checker.getResolvedSignature(call)?.declaration;
      return runsOutside(declaration) ? EXTERNAL : unresolvedFor(oneValueReason(checker, values[0]!, declaration));
    }
    const kind = ts.isNewExpression(call) ? ts.SignatureKind.Construct : ts.SignatureKind.Call;
    const proven = (v: TS.Expression): boolean => {
      if (ts.isIdentifier(v)) return isExternal(answerOf(checker, v));
      if (ts.isPropertyAccessExpression(v)) return isExternal(answerOf(checker, v.name));
      const key = stringKeyOf(v);
      if (key !== null) return isExternal(answerOf(checker, key));
      const signatures = checker.getSignaturesOfType(checker.getTypeAtLocation(v), kind);
      return signatures.length > 0 && signatures.every((s) => runsOutside(s.declaration));
    };
    // One of several values, picked at run time.
    return values.every(proven) ? EXTERNAL : unresolvedFor("indirect");
  };

  /**
   * Why a call of one value that is no name is unresolved: an element of a value the compiler has no
   * type for; a signature declared outside the repo by a type alone, which says nothing of whose
   * code runs; else the value is what is called, such as the result of a call or an element.
   */
  const oneValueReason = (checker: TS.TypeChecker, callee: TS.Expression, declaration: TS.Declaration | undefined): UnresolvedReason => {
    if (ts.isElementAccessExpression(callee) && untyped(checker.getTypeAtLocation(callee.expression))) return "untyped-receiver";
    if (declaration !== undefined && !inRepo(declaration.getSourceFile())) return "outside-type-only";
    return "indirect";
  };

  // Each file's calls, by their position, where the name each calls is written, and that name: the
  // callee's, or the name an import under a new name declares; for a callee that is no name, where
  // the call starts and the callee's text, cut to CALLEE_TEXT_MAX. Two calls can share that key, as
  // the middle and the outer call of `a(LONG)(b)()` once their texts pass the cut: a key two calls
  // share is answered for neither (NOT_ANSWERED), since which call the graph's edge is cannot be told.
  const readCalls = (file: string): FileCalls | null => {
    const program = programOf(file);
    const sf = program?.getSourceFile(path.join(root, file));
    if (program === undefined || sf === undefined) return null;
    const original = originalNames(ts, sf);
    const out: FileCalls = { checker: program.getTypeChecker(), questions: [], shared: new Set(), sites: new Map(), members: new Map(), names: new Map() };
    const asked = accessKeys.get(file);
    const take = (keys: ReadonlySet<string>, node: CallSite["node"], ask: Question["ask"]): void => {
      const fresh = [...keys].filter((key) => !out.sites.has(key));
      for (const key of keys) if (out.sites.has(key)) out.shared.add(key);
      for (const key of fresh) out.sites.set(key, node);
      if (fresh.length > 0)
        out.questions.push({
          keys: fresh,
          ask: (checker) => {
            const answer = ask(checker);
            return "state" in answer && answer.state === "unresolved" ? (calledOnTheSpot(node) ?? answer) : answer;
          },
        });
    };
    // A node before its children, the children in order; a list and no recursion, so a file nested
    // however deep is read, and each question is asked with the stack empty.
    const left: TS.Node[] = [sf];
    for (let node = left.pop(); node !== undefined; node = left.pop()) {
      if (isCallNode(ts, node)) {
        const call = node;
        const callee = calleeOf(ts, call);
        if (callee !== null) {
          const pos = callee.getStart(sf);
          take(new Set([callee.text, original.get(callee.text) ?? callee.text].map((name) => placeKey(pos, name))), call, (checker) => answerOf(checker, callee));
        } else {
          // A callee that is no name: the graph names the call by the callee's text read through
          // its wrappers as the rules read it (rules.ts, unwrapCallee), `super` and `import`
          // included, and places it where the call starts.
          const expr = ts.isTaggedTemplateExpression(call) ? call.tag : call.expression;
          const named = unwrapCallee(expr, compilerWrapped) ?? expr;
          take(new Set([placeKey(call.getStart(sf), clip(oneLine(named.getText(sf)), CALLEE_TEXT_MAX))]), call, (checker) => unnamedAnswer(checker, call, unwrapped(expr)));
        }
      }
      const member = ts.isPropertyAccessExpression(node) ? node.name : ts.isElementAccessExpression(node) ? stringKeyOf(node) : null;
      if (member !== null) out.members.set(placeKey(member.getStart(sf), member.text), member);
      if (asked !== undefined && isAccessName(ts, node)) {
        const key = placeKey(node.getStart(sf), node.text);
        if (asked.has(key)) out.names.set(key, node);
      }
      const children: TS.Node[] = [];
      ts.forEachChild(node, (child) => {
        children.push(child);
      });
      while (children.length > 0) left.push(children.pop()!);
    }
    for (const key of out.shared) out.sites.delete(key);
    return out;
  };
  const callsIn = (file: string): FileCalls | null => {
    let known = read.get(file);
    if (known === undefined) {
      try {
        known = readCalls(file);
      } catch (error) {
        failures.files.set(file, errorText(error));
        known = null;
      }
      read.set(file, known);
    }
    return known;
  };
  /** The program of a file, or undefined; a project whose program could not be made leaves the others to be made anew. */
  const programOf = (file: string): TS.Program | undefined => {
    const before = failures.projects.size;
    const program = projects.programOf(file);
    if (failures.projects.size > before) startOver(failures.last);
    return program;
  };

  /**
   * What a file asks, to answer its calls and member reads; null when the compiler cannot read it. A
   * file it never failed at ends the tool once the run may make no program for it again. No file is
   * named as being answered then, or the process would be run again without that one (rust/tools/src/typescript.rs).
   */
  const toAnswer = (file: string): FileCalls | null => {
    const calls = callsIn(file);
    if (calls === null && failures.stopped && failures.errorAt(file, projects.configOf(file)) === undefined && programOf(file) === undefined) {
      answering(null);
      throw new Error(failures.gaveUp(file));
    }
    return calls;
  };
  /** The answer for a place, asked of its file's checker; NOT_ANSWERED where the compiler throws, or failed too often around it. */
  const askedAt = (file: string, key: string, ask: (calls: FileCalls) => ToolAnswer): ToolAnswer => {
    answering(file);
    if (failures.errorAt(file, projects.configOf(file), key) !== undefined) return NOT_ANSWERED;
    const calls = toAnswer(file);
    if (calls === null) return NOT_ANSWERED;
    try {
      return ask(calls);
    } catch (error) {
      failures.placeFailed(file, key, error);
      startOver(error);
      return NOT_ANSWERED;
    }
  };
  /** Each file's answers by its calls' keys, and how many of its questions were asked. */
  const callAnswers = new Map<string, { answers: Map<string, ToolAnswer>; asked: number }>();
  /** Asks a file's questions that were not asked yet, up to the place that sets it aside when none did before. */
  const askCalls = (file: string): void => {
    const here = callAnswers.get(file) ?? { answers: new Map<string, ToolAnswer>(), asked: 0 };
    callAnswers.set(file, here);
    answering(file);
    const before = failures.setAside(file);
    while (failures.setAside(file) === before && failures.errorAt(file, projects.configOf(file)) === undefined) {
      // Read again when the question before made the programs anew: the same ones, in the same order.
      const calls = toAnswer(file);
      const question = calls?.questions[here.asked];
      if (calls === null || question === undefined) return;
      here.asked++;
      const given = askedAt(file, question.keys[0]!, ({ checker }) => question.ask(checker));
      for (const key of question.keys) here.answers.set(key, calls.shared.has(key) ? NOT_ANSWERED : given);
    }
  };

  /** A declaration whose node a call of its name runs: a callable with a body, not an accessor, a method with only declarations, a class, or a function or class written as a value. */
  const isCallableDeclaration = (d: TS.Declaration): boolean => {
    if (ts.isAccessor(d)) return false;
    if (ts.isFunctionLike(d)) return ("body" in d && d.body !== undefined) || isBodilessMethod(ts, d);
    if (ts.isClassLike(d)) return true;
    if (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) return isFunctionValue(ts, d.initializer);
    return false;
  };
  const contextOfRules = (): RuleContext => ({
    ts,
    input,
    callableAt: (checker, name) => {
      // The name of a shorthand property `{ f }` reads the value `f`, not the property it declares.
      let sym = ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name);
      if (sym === undefined) return null;
      if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      const roots = checker.getRootSymbols(sym);
      const root = roots[0];
      if (roots.length !== 1 || root === undefined) return null;
      const answer = symbolAnswer(root);
      if (!("nodes" in answer) || answer.nodes.length !== 1) return null;
      const node = answer.nodes[0]!;
      const declaring = (root.declarations ?? []).filter((d) => inRepo(d.getSourceFile()) && nodesOf(d).includes(node));
      return declaring.length > 0 && declaring.every(isCallableDeclaration) ? node : null;
    },
    nodeNamed: (name, anchor) => {
      const sf = anchor.getSourceFile();
      const start = lineOf(sf, anchor.getStart(sf));
      const end = lineOf(sf, anchor.getEnd());
      const overlapping = (nodesByFile.get(rel(sf.fileName)) ?? []).filter(({ node }) => node.name === name && node.start <= end && node.end >= start);
      const one = overlapping.length === 1 ? overlapping : overlapping.filter(({ node }) => node.start === start);
      return one.length === 1 ? one[0]!.index : null;
    },
    inRepo,
    repoFiles: () => {
      if (repoFiles !== null) return repoFiles;
      const seen = new Set<string>();
      const found: { file: TS.SourceFile; checker: TS.TypeChecker }[] = [];
      const take = (file: TS.SourceFile | undefined, checker: TS.TypeChecker): void => {
        if (file === undefined || seen.has(file.fileName) || !inRepo(file)) return;
        seen.add(file.fileName);
        found.push({ file, checker });
      };
      for (const file of called) {
        const program = programOf(file);
        if (program !== undefined) take(program.getSourceFile(path.join(root, file)), program.getTypeChecker());
      }
      for (const program of projects.programs()) for (const file of program.getSourceFiles()) take(file, program.getTypeChecker());
      repoFiles = found;
      return found;
    },
    failedAt: (place) => failures.leavesOut(() => placeOfNode(place)),
    failed: (place, error) => {
      const sf = place.getSourceFile();
      failures.rulePlaceFailed(placeOfNode(place), ts.isSourceFile(place) ? rel(sf.fileName) : `${rel(sf.fileName)}:${lineOf(sf, place.getStart(sf))}`, error);
    },
  });
  /** A node's place, the same in every program. */
  const placeOfNode = (node: TS.Node): string => `${rel(node.getSourceFile().fileName)} ${node.kind} ${node.pos} ${node.end}`;
  /** A call's line, from its position. */
  const lineAt = (call: ToolCall): number => (input.files.get(call.path) ?? "").slice(0, call.pos).split("\n").length;
  const placeOfCall = (index: number): [key: string, shown: string] => {
    const call = input.calls[index]!;
    return [`call ${index}`, `${call.path}:${lineAt(call)}`];
  };
  const context = (): RuleContext => (ruleContext ??= contextOfRules());
  const keyOf = (call: ToolCall): string => placeKey(call.pos, call.name);
  /**
   * The answer for an immediately invoked function expression, `(() => {…})()` or `(function () {…})()`
   * with only wrappers that pass the function on unchanged between it and the call (rules/value.ts,
   * unwrapped), or null to keep the answer it had. A function the graph names, as `(function inner()
   * {…})()`, is a node of its own: the call runs it, so it resolves to that node by a must edge. One the
   * graph names by its use has no node and runs code of the named symbol around it, so it is answered
   * `{ call: 'own' }` (CODE_GRAPH.md, "A call proven to run code of its own named symbol is resolved,
   * with no edge"). A generator's call runs none of its body, and one whose node cannot be told, or
   * that is outside every named symbol, or in a decorator or an `extends` list, keeps its answer.
   */
  const calledOnTheSpot = (call: CallSite["node"]): ToolAnswer | null => {
    if (!ts.isCallExpression(call)) return null;
    const fn = passedOn(ts, call.expression);
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return null;
    if (ts.isFunctionExpression(fn) && fn.asteriskToken !== undefined) return null;
    const own = ownNode(context(), fn);
    if (typeof own === "number") return { nodes: [own] };
    if (own === null) return null;
    return namedSymbolAround(context(), fn) !== null ? OWN : null;
  };

  // The reads are answered after the calls: what the compiler infers can depend on what it was asked
  // before, and a read must change no call's answer. Only the files set aside, whose programs were
  // made anew, are asked their calls after the other files' reads, and then their own reads.
  const readAnswers = new Map<ToolCall, ToolAnswer>();
  const askRead = (call: ToolCall): void => {
    const key = keyOf(call);
    const given = askedAt(call.path, key, ({ checker, members }) => {
      const member = members.get(key);
      return member === undefined ? NOT_ANSWERED : readAnswer(checker, member);
    });
    readAnswers.set(call, given);
  };
  const filesWithCalls = new Set(input.calls.filter((call) => call.read !== true).map((call) => call.path));
  const reads = input.calls.filter((call) => call.read === true);
  for (const file of filesWithCalls) askCalls(file);
  for (const call of reads) if (!failures.setAside(call.path)) askRead(call);
  for (const file of filesWithCalls) if (failures.setAside(file)) askCalls(file);
  for (const call of reads) if (!readAnswers.has(call)) askRead(call);
  // A call is answered by the compiler's call at its position, of its name; a call the compiler
  // has none at, as one whose file or position it does not find, has no answer.
  const answers = input.calls.map((call): ToolAnswer => (call.read === true ? readAnswers.get(call) : callAnswers.get(call.path)?.answers.get(keyOf(call))) ?? NOT_ANSWERED);
  if (called.size > 0 && !projects.madeAny()) throw new Error(`the compiler could make no program of the repo's files, ${failures.last}`);
  // Every answer is given. What failed so far is what they lack; what comes next only adds to them.
  const lost: LostPlace[] = [];
  answers.forEach((answer, index) => {
    const call = input.calls[index]!;
    // One the compiler finds no call or member at has no answer, and no error.
    const error = answer === NOT_ANSWERED ? failures.errorAt(call.path, projects.configOf(call.path), keyOf(call)) : undefined;
    if (error !== undefined) lost.push({ call, error });
  });

  const unanswered = new Set(lost.map(({ call }) => call));
  sites = input.calls.map((call: ToolCall) => {
    const key = keyOf(call);
    if (call.read === true || unanswered.has(call) || callsIn(call.path)?.sites.has(key) !== true) return null;
    return new Site(() => {
      const calls = callsIn(call.path);
      const node = calls?.sites.get(key);
      if (calls == null || node === undefined) throw new Error(`${call.path} could not be read again`);
      return { node, checker: calls.checker };
    });
  });
  /**
   * The answers, an unresolved one with the reason `outside-produced` when the call calls a value
   * outside code produced (produced.ts); a call the compiler failed at keeps `tool-error`. Only the
   * reason changes: no state, no edge. One the compiler fails at while it is read for this keeps the reason it had.
   */
  const reasoned = answers.map((answer, index): ToolAnswer => {
    const call = input.calls[index]!;
    if (call.read === true || !("state" in answer) || answer.state !== "unresolved" || answer.reason === "tool-error") return answer;
    if (!failures.asksReason(call.path)) return answer;
    const site = sites[index];
    if (site === null || site === undefined) return answer;
    answering(call.path);
    try {
      return outsideProduced(context(), site) ? { ...answer, reason: "outside-produced" } : answer;
    } catch (error) {
      const [, shown] = placeOfCall(index);
      failures.reasonFailed(call.path, `\`${call.name}\` at ${shown}`, error);
      startOver(error);
      return answer;
    }
  });
  const rules: RuleQuestions = {
    context,
    asking: (index) => {
      answering(input.calls[index]!.path);
      return failures.asksRules();
    },
    failed: (index, error) => {
      const again = failures.ruleQuestionFailed(...placeOfCall(index), error);
      startOver(error);
      return again;
    },
  };
  const answered = withMayEdgeRules(mayEdgeRules(), rules, reasoned, sites);
  // The accesses of a field come last, so that none changes a call's answer. One the compiler fails at reaches no field.
  const fields = fieldsByName(input.fields ?? []);
  accessed?.(
    (input.accesses ?? []).map((access): AccessAnswer => {
      const key = keyOf(access);
      const none = { fields: [], accessors: [] };
      if (!failures.asksAccesses(access.path) || failures.errorAt(access.path, projects.configOf(access.path)) !== undefined) return none;
      answering(access.path);
      const calls = callsIn(access.path);
      const name = calls?.names.get(key);
      if (calls === null || name === undefined) return none;
      try {
        return { ...none, fields: fieldsAt(ts, calls.checker, name, access.read === true, fields, (sf) => rel(sf.fileName)) };
      } catch (error) {
        failures.accessFailed(access.path, `\`${access.name}\` at ${access.path}:${lineAt(access)}`, error);
        startOver(error);
        return none;
      }
    }),
  );
  answering(null);
  const failed = failures.note(lost, lineAt);
  if (failed !== null) note(failed);
  // The installed packages the programs could not find, read after every answer, which they leave as they are.
  try {
    for (const text of missingDependencyNotes(ts, root, texts, projects.everMade())) note(text);
  } catch {
    // A compiler that fails while this is read names nothing: no note is written that it cannot back.
  }
  return answered;
}

/** A call's place among the programs there are now: read when first asked for, and again once forgotten. */
class Site implements CallSite {
  private held: CallSite | null = null;
  private readonly find: () => CallSite;
  constructor(find: () => CallSite) {
    this.find = find;
  }
  get node(): CallSite["node"] {
    return (this.held ??= this.find()).node;
  }
  get checker(): CallSite["checker"] {
    return (this.held ??= this.find()).checker;
  }
  forget(): void {
    this.held = null;
  }
}

/** How the may edge rules are asked: with the context there is now, and what to do when the compiler throws. */
type RuleQuestions = {
  context(): RuleContext;
  /** Told the call, by its index, a rule is asked about next; false when no more are asked, the compiler having failed too often. */
  asking(index: number): boolean;
  /** The compiler threw while a rule read a call: true when the question is to be asked again. */
  failed(index: number, error: unknown): boolean;
};

/**
 * How many rounds the "every call" pass runs at most (rules/contract.ts, MayEdgeRule). A round may
 * make a call a caller through a may edge the round before named, so a chain of such callers N long
 * takes N rounds, and one more that adds nothing ends the pass. Each round only adds may edges its
 * rules license, so the cap bounds the work, not correctness.
 */
const MAX_EVERY_CALL_ROUNDS = 8;
/** What the "each call" rules are given: no call's answer. */
const NONE_ANSWERED: readonly Answered[] = [];

/** An answer with a may edge rule's candidates added to its may edges, in the group labelled with the rule's name; none leaves it as it was. */
const withMayEdges = (answer: ToolAnswer, rule: MayEdgeRule, candidates: readonly MayCandidate[]): ToolAnswer => {
  if (candidates.length === 0 || "call" in answer) return answer;
  const groups = answer.may ?? [];
  const own = groups.find((g) => g.rule === rule.name);
  const [first, ...more] = [...new Set([...(own?.nodes ?? []), ...candidates.map((c) => c.node)])] as [number, ...number[]];
  const group = { rule: rule.name, nodes: [first, ...more] as const };
  return { ...answer, may: own === undefined ? [...groups, group] : groups.map((g) => (g === own ? group : g)) };
};

/** How many may edges an answer has, each rule's counted apart. */
const mayEdgeCount = (answer: ToolAnswer): number => ("may" in answer ? (answer.may ?? []).reduce((n, g) => n + g.nodes.length, 0) : 0);

/**
 * The answers with the may edges of every rule of the registry (rules/registry.ts): the "each call"
 * rules on each call's answer, then the "every call" rules in rounds to their least fixed point, each
 * round reading only what the round before left, so the order of the calls does not change it. A
 * call with no site, as one whose key two calls share, is asked nothing and read by no rule. A rule
 * the compiler fails under at a call names nothing for it. The fixed point is the Python tool's own,
 * kept here apart: its loop reads Python's call sites, and sharing it would change that code.
 */
function withMayEdgeRules(rules: readonly MayEdgeRule[], questions: RuleQuestions, must: readonly ToolAnswer[], sites: readonly (CallSite | null)[]): ToolAnswer[] {
  // The node each call is written in, its caller in the graph, read once per call.
  const owners = new Map<CallSite, number | null>();
  const ownerOf = (site: CallSite): number | null => {
    if (!owners.has(site)) owners.set(site, callerAround(questions.context(), site.node));
    return owners.get(site)!;
  };
  // A candidate that names the call's own caller only because a function with no node is written in
  // it (`runs` false: the named symbol around that function) is that symbol calling its own code,
  // which adds no edge (CODE_GRAPH.md, "Granularity", edge case 1): it is dropped, and counts in no
  // "1 of N". The caller named by a real reference, as recursion through a parameter, runs: it stays.
  // The rules keep what they read of the answers by the list of them, syntax trees included: with a
  // new context, whose programs are new, they are given a new list.
  let given: { of: readonly Answered[]; ctx: RuleContext; list: readonly Answered[] } | null = null;
  const listOf = (answered: readonly Answered[], ctx: RuleContext): readonly Answered[] => {
    if (given === null || given.of !== answered || given.ctx !== ctx) given = { of: answered, ctx, list: [...answered] };
    return given.list;
  };
  const failedQuestions = new Map<MayEdgeRule, Set<number>>();
  const asked = (rule: MayEdgeRule, index: number, site: CallSite, soFar: ToolAnswer, answered: readonly Answered[]): readonly MayCandidate[] => {
    while (questions.asking(index) && failedQuestions.get(rule)?.has(index) !== true) {
      const ctx = questions.context();
      try {
        return rule.candidates(site, soFar, ctx, listOf(answered, ctx)).filter((c) => c.runs || c.node !== ownerOf(site));
      } catch (error) {
        if (!questions.failed(index, error)) failedQuestions.set(rule, (failedQuestions.get(rule) ?? new Set()).add(index));
      }
    }
    return [];
  };
  const beforePass = must.map((answer, index) => {
    const site = sites[index];
    if (site === null || site === undefined) return answer;
    let soFar = answer;
    for (const rule of rules) if (rule.pass === "each call") soFar = withMayEdges(soFar, rule, asked(rule, index, site, soFar, NONE_ANSWERED));
    return soFar;
  });
  const everyCall = rules.filter((rule) => rule.pass === "every call");
  let answers = beforePass;
  let called: (readonly MayCandidate[])[] = answers.map(() => []);
  for (let round = 0; round < MAX_EVERY_CALL_ROUNDS && everyCall.length > 0; round++) {
    const answered: Answered[] = [];
    answers.forEach((answer, index) => {
      const site = sites[index];
      if (site !== null && site !== undefined) answered.push({ call: site, answer, called: called[index]! });
    });
    let added = false;
    const nextCalled = called.map((c) => [...c]);
    answers = answers.map((answer, index) => {
      const site = sites[index];
      if (site === null || site === undefined) return answer;
      let soFar = beforePass[index]!;
      let grown = answer;
      for (const rule of everyCall) {
        const candidates = asked(rule, index, site, soFar, answered);
        soFar = withMayEdges(soFar, rule, candidates);
        const more = withMayEdges(grown, rule, candidates);
        if (mayEdgeCount(more) > mayEdgeCount(grown)) added = true;
        grown = more;
        const runs = nextCalled[index]!;
        for (const candidate of candidates) {
          if (!candidate.runs || runs.some((c) => c.node === candidate.node)) continue;
          runs.push(candidate);
          added = true;
        }
      }
      return grown;
    });
    called = nextCalled;
    if (!added) break;
  }
  return answers;
}

/** A folder's entries, or none when it cannot be read. */
function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/**
 * The packages installed in one installed packages' folder, each as its name and the version its
 * own `package.json` gives: a folder of the package's name, a scoped package's under its `@scope`
 * folder, and nothing whose name starts with a dot, which holds the package manager's own files
 * (npm's "Folders": node_modules, scoped packages, .bin). A folder that is not there holds none.
 */
function installedIn(folder: string): string {
  const names = entriesOf(folder)
    .filter((name) => !name.startsWith("."))
    .flatMap((name) => (name.startsWith("@") ? entriesOf(path.join(folder, name)).map((inner) => `${name}/${inner}`) : [name]));
  const each = names.map((name) => {
    let version = "?";
    try {
      version = String((JSON.parse(readFileSync(path.join(folder, ...name.split("/"), "package.json"), "utf8")) as { version?: unknown }).version ?? "?");
    } catch {
      // A folder with no readable package.json is a package of no version.
    }
    return `${name}@${version}`;
  });
  return `${folder}: ${each.length === 0 ? "none" : each.join(" ")}`;
}

/** The TypeScript compiler, the type-based tool for TypeScript, TSX and JavaScript. */
export const typescriptCompiler: LanguageTool = {
  name: "the TypeScript compiler",
  // code-graph's pinned copy, in its tools folder, installed on ask; never the user's.
  copy: { library: "typescript", what: "the TypeScript compiler", holds: COMPILER_HOLDS, release: TYPESCRIPT_PIN },
  open(repoDir: string, found: FoundCopy) {
    const compiler = compilerAt(found.path);
    if ("unavailable" in compiler) return compiler;
    return { answer: (input: ToolInput, note: (text: string) => void, readFrom: (places: readonly string[]) => void, _made?: unknown, accessed?: (answers: readonly AccessAnswer[]) => void) => answerCalls(compiler, repoDir, input, note, readFrom, accessed) };
  },
  // The find order gives the compiler's copy and its version; the installed packages are
  // those of each installed packages' folder the compiler looked in.
  builtWith(_repoDir: string, places: readonly string[]): BuiltWith {
    return { packages: places.map(installedIn).join("\n") };
  },
};
