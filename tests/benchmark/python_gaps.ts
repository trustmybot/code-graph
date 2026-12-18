// Each tool's gaps (docs/RUST_MIGRATION.md, "Step 7: each tool's gaps"): one runtime key scored on
// the Rust graph, type-based, as Step 5 scores it, with every runtime call the graph misses written
// out for its classifier, CLASSIFIER below, to classify by cause. The tool and its modules are those the environment
// chooses: CODE_GRAPH_PYTHON_TOOL and CODE_GRAPH_PYTHON_MODULES (rust/tools/src/python_types.rs).
//
// bun tests/benchmark/python_gaps.ts <repo folder> <commit> <runtime key> <misses file>
// Prints the score as one JSON line: recall, must precision as judged, and the build's time. Writes
// one JSON line per missed call to the misses file: the caller, the line, the callees, the line's
// text, and what the graph links, leaves unresolved or links by a may edge there.
//
// bun tests/benchmark/python_gaps.ts classify <repos folder> causes|only|removed|sample ...
// Classifies the misses by cause with Python's own parser: CLASSIFIER, run by `python3 -I -c`. It
// is kept here, not in a .py file, because every tracked .py file of this repo is held to a frozen
// extraction answer (tests/unit/native/python.test.ts).
import { writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { languageTexts, withGraph } from "./graph.ts";
import { graphCallSiteLinks, graphMayLinks, namedAround, runtimeCalls, runtimeNodes, scoreRuntime } from "./python.ts";
import { readRuntime } from "./python_runtime.ts";

/** The classifier: Python's source, run as `python3 -I -c CLASSIFIER <repos folder> <command> ...`. */
export const CLASSIFIER = `"""Each tool's gaps (docs/RUST_MIGRATION.md, "Step 7: each tool's gaps"): every runtime call a graph
misses, classified by cause from the call's line, read with Python's own parser.

The misses come from python_gaps.ts, one file per repo, misses-<repo>.jsonl, in one folder per
setup: a tool and the modules it ran with. A call counts once, under the first cause of CAUSES that
holds for it. The causes are Step 5's, third part, with the ones each tool alone showed first.

  bun python_gaps.ts classify <repos folder> causes <setup folder>...
      the misses of each setup by cause, per repo and pooled.
  bun python_gaps.ts classify <repos folder> only <setup A> <setup B>
      the calls A misses that B finds, by cause.
  bun python_gaps.ts classify <repos folder> removed <setup without> <setup with>
      the misses the second setup removes from the first's, by cause, classified as the first's.
  bun python_gaps.ts classify <repos folder> sample <setup folder> <cause> <n>
      n calls of the cause, a fixed sample, with their line's text.

It only parses the repos' files; it never runs them.
"""
import ast
import collections
import functools
import json
import os
import random
import sys

REPOS = ["flask", "datasette", "requests", "rich", "httpx", "attrs", "click", "marshmallow", "pluggy", "sanic", "starlette"]

REBOUND = "a class whose name its module binds again: \`Attribute = _add_hash(...)\`"
ALIAS = "a name imported under an alias: \`from .markup import render as render_markup\`"
SUBMODULE = "a submodule reached as an attribute, with no import of its own: \`requests.cookies.RequestsCookieJar()\`"
AFTER_ASSERT = "code after \`assert obj.flag\`, which ty types \`Never\` when the flag defaults to \`False\`"
CONTEXT = "a value an unannotated \`@contextmanager\` yields, bound by \`with\` or given by a fixture"
CONSTRUCTION = "a construction, or the \`__init__\` it runs"
OVERRIDE = "an override in a subclass: the must edge goes to the base's method"
DECORATOR = "a decorator's wrapper, or another def a call returns"
PARAMETRIZE = "a value \`parametrize\` gives"
HELD = "a callable held in a parameter, a variable, an attribute or a dict"
PLAIN = "a plain name"
SUPER = "\`super()\`"
SELF_ATTR = "a method on an attribute of \`self\`"
TEST_PARAM = "a method on an untyped parameter of a test or a fixture"
PARAM = "a method on any other untyped parameter"
UNKNOWN = "a method on a variable or a call's result whose type is unknown"
GETATTR = "\`getattr\` with a computed name"
NO_CALL = "a special method or a property, no call written"

CAUSES = [REBOUND, ALIAS, SUBMODULE, AFTER_ASSERT, CONTEXT, CONSTRUCTION, OVERRIDE, DECORATOR, PARAMETRIZE, HELD, PLAIN, SUPER, SELF_ATTR, TEST_PARAM, PARAM, UNKNOWN, GETATTR, NO_CALL]


@functools.lru_cache(None)
def tree(path):
    try:
        with open(path, encoding="utf8") as f:
            return ast.parse(f.read())
    except (OSError, SyntaxError, ValueError):
        return ast.Module(body=[], type_ignores=[])


@functools.lru_cache(None)
def nodes_of(path):
    """The file's calls, defs and lambdas, decorators and asserts, read once."""
    t = tree(path)
    walked = list(ast.walk(t))
    calls = [n for n in walked if isinstance(n, ast.Call)]
    scopes = [n for n in walked if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))]
    decorators = [e for n in walked if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) for e in n.decorator_list]
    return calls, scopes, decorators, file_imports(t)


@functools.lru_cache(None)
def py_files(repo_dir):
    out = []
    for root, dirs, files in os.walk(repo_dir):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "venv", ".venv")]
        out += [os.path.join(root, f) for f in files if f.endswith(".py")]
    return out


def callee_name(func):
    return getattr(func, "attr", getattr(func, "id", None))


def root(e):
    while True:
        if isinstance(e, ast.Attribute):
            e = e.value
        elif isinstance(e, ast.Call):
            e = e.func
        elif isinstance(e, (ast.Subscript, ast.Await)):
            e = e.value
        else:
            return e


def decorator_names(d):
    return {callee_name(d.func if isinstance(d, ast.Call) else d)}


@functools.lru_cache(None)
def repo_facts(repo_dir):
    """Across the repo: the classes a module binds again, the unannotated \`@contextmanager\` defs, and
    the fixtures that give what one yields."""
    rebound, managers, fixtures = set(), set(), set()
    trees = [tree(f) for f in py_files(repo_dir)]
    for t in trees:
        classes = {n.name for n in t.body if isinstance(n, ast.ClassDef)}
        for n in t.body:
            if isinstance(n, ast.Assign):
                rebound |= {x.id for x in n.targets if isinstance(x, ast.Name) and x.id in classes}
        for n in ast.walk(t):
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.returns is None:
                if any(decorator_names(d) & {"contextmanager", "asynccontextmanager"} for d in n.decorator_list):
                    managers.add(n.name)
    for t in trees:
        for n in ast.walk(t):
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(decorator_names(d) & {"fixture"} for d in n.decorator_list):
                bound = {v.id for v, c in with_bindings(n) if callee_name(c.func) in managers}
                given = {y.value.id for y in ast.walk(n) if isinstance(y, (ast.Yield, ast.Return)) and isinstance(y.value, ast.Name)}
                if bound & given:
                    fixtures.add(n.name)
    return frozenset(rebound), frozenset(managers), frozenset(fixtures)


def with_bindings(scope):
    for n in ast.walk(scope):
        if isinstance(n, (ast.With, ast.AsyncWith)):
            for item in n.items:
                if isinstance(item.optional_vars, ast.Name) and isinstance(item.context_expr, ast.Call):
                    yield item.optional_vars, item.context_expr


def file_imports(t):
    """The file's aliases, each to the name it imports, its \`import pkg\` names, and the modules it imports by a dotted name."""
    aliases, plain, dotted = {}, set(), set()
    for n in ast.walk(t):
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.asname and a.asname != a.name.split(".")[-1]:
                    aliases[a.asname] = a.name.split(".")[-1]
                else:
                    plain.add(a.name.split(".")[0])
                    dotted.add(a.name)
        elif isinstance(n, ast.ImportFrom):
            for a in n.names:
                if a.asname and a.asname != a.name:
                    aliases[a.asname] = a.name
                if n.module:
                    dotted.add(f"{n.module}.{a.name}")
    return aliases, plain, dotted


def dotted(e):
    parts = []
    while isinstance(e, ast.Attribute):
        parts.append(e.attr)
        e = e.value
    if isinstance(e, ast.Name):
        return [e.id, *reversed(parts)]
    return None


def is_module(repo_dir, parts):
    for base in ("", "src"):
        p = os.path.join(repo_dir, base, *parts)
        if os.path.isfile(p + ".py") or os.path.isfile(os.path.join(p, "__init__.py")):
            return True
    return False


def asserted_flag_before(scope, line):
    """Whether the def asserts an attribute, \`assert obj.flag\` or \`assert not obj.flag\`, before the line."""
    for n in ast.walk(scope):
        if isinstance(n, ast.Assert) and n.lineno < line:
            test = n.test.operand if isinstance(n.test, ast.UnaryOp) and isinstance(n.test.op, ast.Not) else n.test
            if isinstance(test, ast.Attribute):
                return True
    return False


def cause(d, repos_dir):
    repo_dir = os.path.join(repos_dir, d["repo"])
    rel = d["caller"].split(":")[0]
    all_calls, all_scopes, decorators, (aliases, plain, imported) = nodes_of(os.path.join(repo_dir, rel))
    L = d["line"]
    names = {c["q"].split(".")[-1] for c in d["callees"]}
    classes = {c["q"].split(".")[-2] if c["q"].endswith(".__init__") and "." in c["q"] else c["q"].split(".")[-1] for c in d["callees"]}
    nested = any(c["nested"] for c in d["callees"])
    g = [x.split(":")[-1] for x in d["graph"]]
    calls = [n for n in all_calls if n.lineno <= L <= (n.end_lineno or L)]
    calls = [c for c in calls if c.lineno == L or c.end_lineno == L or getattr(c.func, "end_lineno", 0) == L] or calls
    scopes = [n for n in all_scopes if n.lineno <= L <= n.end_lineno]
    defs = [s for s in scopes if not isinstance(s, ast.Lambda)]
    named = [c for c in calls if callee_name(c.func) in names | classes]
    rebound, managers, cm_fixtures = repo_facts(repo_dir)

    if any(callee_name(c.func) in rebound for c in named):
        return REBOUND
    # The alias, or the module imported under one, that the called name is reached through.
    for c in calls:
        r = root(c.func)
        if isinstance(r, ast.Name) and r.id in aliases and (aliases[r.id] in names | classes or callee_name(c.func) in names | classes and r is not c.func):
            return ALIAS
    for c in named:
        parts = dotted(c.func)
        if parts and parts[0] in plain and len(parts) > 2:
            for k in range(2, len(parts)):
                mod = parts[:k]
                if ".".join(mod) not in imported and is_module(repo_dir, mod):
                    return SUBMODULE
    if defs and asserted_flag_before(defs[-1], L):
        return AFTER_ASSERT
    params = set()
    for n in scopes:
        a = n.args
        params |= {x.arg for x in a.posonlyargs + a.args + a.kwonlyargs} | {x.arg for x in (a.vararg, a.kwarg) if x}
    held_by_with = {v.id for s in defs for v, c in with_bindings(s) if callee_name(c.func) in managers}
    for c in named:
        r = root(c.func.value) if isinstance(c.func, ast.Attribute) else None
        if isinstance(r, ast.Name) and (r.id in held_by_with or r.id in params and r.id in cm_fixtures):
            return CONTEXT

    dec = [e for e in decorators if e.lineno <= L <= e.end_lineno]
    if any(c["kind"] == "class" or c["q"].endswith("__init__") for c in d["callees"]):
        if any(callee_name(c.func) in classes | {"super"} or g for c in calls):
            return CONSTRUCTION
    if any(x.split(".")[-1] in names and "." in x for x in g) and not nested:
        return OVERRIDE
    nm = [c for c in calls if callee_name(c.func) in names]
    if dec and not nm:
        return DECORATOR
    for n in defs:
        for e in n.decorator_list:
            if isinstance(e, ast.Call) and callee_name(e.func) == "parametrize" and e.args and isinstance(e.args[0], ast.Constant):
                ps = {x.strip() for x in str(e.args[0].value).split(",")}
                if any(isinstance(root(c.func), ast.Name) and root(c.func).id in ps for c in calls):
                    return PARAMETRIZE
    test = "test" in rel
    if nm:
        fn = nm[0].func
        if isinstance(fn, ast.Name):
            return HELD if fn.id in params else (DECORATOR if nested else PLAIN)
        r = root(fn.value)
        if isinstance(r, ast.Name):
            if r.id == "super":
                return SUPER
            if r.id in ("self", "cls") and isinstance(fn.value, ast.Name) and not any("." in c["q"] and not c["nested"] for c in d["callees"]):
                return HELD
            if r.id in ("self", "cls"):
                return SELF_ATTR
            if r.id in params:
                return TEST_PARAM if test else PARAM
        return UNKNOWN
    if any(isinstance(c.func, ast.Name) and c.func.id == "getattr" or isinstance(c.func, ast.Call) and callee_name(c.func.func) == "getattr" for c in calls):
        return GETATTR
    if nested and g:
        wrapper = any(c["nested"] and any(k in c["q"] for k in ("wrapper", "decorator", "inner")) for c in d["callees"])
        return DECORATOR if wrapper else HELD
    if calls:
        return HELD
    return NO_CALL


def key(d):
    return (d["repo"], d["caller"], d["line"], tuple(sorted(c["path"] + ":" + c["q"] for c in d["callees"])))


def misses(folder):
    """The setup's misses by key; calls whose callers or callees share a name share a key, so each key holds a list."""
    out = collections.defaultdict(list)
    for repo in REPOS:
        path = os.path.join(folder, f"misses-{repo}.jsonl")
        if os.path.exists(path):
            with open(path) as f:
                for line in f:
                    d = json.loads(line)
                    out[key(d)].append(d)
    return out


def rows(by_key):
    return [d for ds in by_key.values() for d in ds]


def minus(a, b):
    """The calls of a that b does not miss: per key, those beyond b's count."""
    return [d for k, ds in a.items() for d in ds[len(b.get(k, ())):]]


def table(rows, repos_dir, title):
    """Counts by cause, per repo and pooled, as a Markdown table; the causes ordered by their pooled count."""
    counts = collections.defaultdict(collections.Counter)
    for d in rows:
        counts[cause(d, repos_dir)][d["repo"]] += 1
    repos = [r for r in REPOS if any(c[r] for c in counts.values())]
    total = sum(sum(c.values()) for c in counts.values())
    print(f"\\n{title}: {total} calls\\n")
    print("| Cause | " + " | ".join(repos) + " | All | Share |")
    print("|---|" + "---|" * (len(repos) + 2))
    for c, by in sorted(counts.items(), key=lambda x: (-sum(x[1].values()), CAUSES.index(x[0]))):
        n = sum(by.values())
        print(f"| {c} | " + " | ".join(f"{by[r]:,}" for r in repos) + f" | {n:,} | {100 * n / max(1, total):.1f}% |")
    print("| **All** | " + " | ".join(f"{sum(c[r] for c in counts.values()):,}" for r in repos) + f" | {total:,} | 100% |")


def main(argv):
    repos_dir, command, *rest = argv
    if command == "causes":
        for folder in rest:
            table(rows(misses(folder)), repos_dir, f"misses of {os.path.basename(folder.rstrip('/'))}")
    elif command == "only":
        a, b = misses(rest[0]), misses(rest[1])
        table(minus(a, b), repos_dir, f"missed by {os.path.basename(rest[0].rstrip('/'))}, found by {os.path.basename(rest[1].rstrip('/'))}")
    elif command == "removed":
        without, with_ = misses(rest[0]), misses(rest[1])
        table(minus(without, with_), repos_dir, f"misses of {os.path.basename(rest[0].rstrip('/'))} that {os.path.basename(rest[1].rstrip('/'))} removes")
    elif command == "sample":
        folder, wanted, n = rest[0], rest[1], int(rest[2])
        of_cause = sorted((d for d in rows(misses(folder)) if cause(d, repos_dir) == wanted), key=key)
        for d in random.Random(7).sample(of_cause, min(n, len(of_cause))):
            print(json.dumps({k: d[k] for k in ("repo", "caller", "line", "text", "graph", "unresolved")} | {"callees": [c["q"] for c in d["callees"]]}))
    else:
        raise SystemExit(f"unknown command {command!r}: causes, only, removed or sample")


if __name__ == "__main__":
    main(sys.argv[1:])
`;

type Symbol = { path: string; q: string; kind: string };

/** Every runtime call the graph misses, counted as runtime edge recall counts it (score.ts). */
export function missedCalls(db: Database, edges: Parameters<typeof runtimeCalls>[0], texts: ReadonlyMap<string, string>): object[] {
  const nodes = runtimeNodes(db);
  const calls = runtimeCalls(edges, nodes);
  const links = graphCallSiteLinks(db, nodes);
  const around = namedAround(db);
  const at = new Set(links.map((g) => `${g.src}:${g.line}:${g.dst}`));
  const pairs = new Map<string, number[]>();
  for (const g of links) pairs.set(`${g.src}:${g.dst}`, [...(pairs.get(`${g.src}:${g.dst}`) ?? []), g.line]);
  const onLine = (rows: readonly { src: number; line: number; dst: number }[]) => {
    const by = new Map<string, number[]>();
    for (const g of rows) by.set(`${g.src}:${g.line}`, [...(by.get(`${g.src}:${g.line}`) ?? []), g.dst]);
    return by;
  };
  const linkedAt = onLine(links);
  const mayAt = onLine(graphMayLinks(db, nodes));
  const symbol = db.query("SELECT path, qualified_name AS q, kind FROM symbols WHERE id = ?");
  const info = (id: number) => symbol.get(id) as Symbol | null;
  const named = (id: number) => {
    const s = info(id);
    return s === null ? `?${id}` : `${s.path}:${s.q}`;
  };
  const unresolved = new Map<string, string[]>();
  for (const r of db.query("SELECT src_id AS src, line, dst_name AS name, coalesce(call_state, '') || ':' || coalesce(reason, '') AS why FROM edges WHERE dst_id IS NULL").all() as { src: number; line: number; name: string; why: string }[]) {
    unresolved.set(`${r.src}:${r.line}`, [...(unresolved.get(`${r.src}:${r.line}`) ?? []), `${r.name}|${r.why}`]);
  }
  const out: object[] = [];
  const seen = new Set<string>();
  for (const c of calls) {
    if ("unmapped" in c) continue;
    const key = `${c.caller}:${c.line}:${[...c.callees].sort((a, b) => a - b).join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [first, last] = c.lines ?? [c.line, c.line];
    const linked = (dst: number) => at.has(`${c.caller}:${c.line}:${dst}`) || (pairs.get(`${c.caller}:${dst}`) ?? []).some((line) => line >= first && line <= last);
    const rolled = c.callees.flatMap((dst) => (around.has(dst) ? [around.get(dst)!] : []));
    if (c.callees.some(linked) || rolled.some(linked)) continue;
    const caller = info(c.caller)!;
    const text = (texts.get(caller.path) ?? "").split("\n").slice(first - 1, last).join("\\n").trim().slice(0, 200);
    const callees = c.callees.map((dst) => {
      const s = info(dst)!;
      return { q: s.q, path: s.path, kind: s.kind, nested: around.has(dst) ? named(around.get(dst)!) : null };
    });
    const here = `${c.caller}:${c.line}`;
    out.push({ caller: `${caller.path}:${caller.q}`, line: c.line, callees, text, graph: (linkedAt.get(here) ?? []).map(named), unresolved: unresolved.get(here) ?? [], may: (mayAt.get(here) ?? []).map(named) });
  }
  return out;
}

if (import.meta.main && process.argv[2] === "classify") {
  const run = Bun.spawnSync(["python3", "-I", "-c", CLASSIFIER, ...process.argv.slice(3)], { stdout: "inherit", stderr: "inherit" });
  process.exit(run.exitCode ?? 1);
} else if (import.meta.main) {
  const [folder, commit, key, missesFile] = process.argv.slice(2);
  if (folder === undefined || commit === undefined || key === undefined || missesFile === undefined) {
    throw new Error("usage: bun tests/benchmark/python_gaps.ts <repo folder> <commit> <runtime key> <misses file>");
  }
  const runtime = readRuntime(key, commit);
  if ("error" in runtime) throw new Error(runtime.error);
  const score = await withGraph(folder, commit, { strategy: "type-based" }, (db, ms) => {
    const texts = languageTexts(folder, commit, new Set(["python"]) as never);
    const s = scoreRuntime(db, runtime, texts);
    const missed = missedCalls(db, runtime.edges, texts);
    writeFileSync(missesFile, missed.map((m) => `${JSON.stringify({ repo: key, ...m })}\n`).join(""));
    return { repo: key, n: s.recall.n, of: s.recall.of, missed: missed.length, right: s.must.asJudged.right, contradicted: s.must.asJudged.contradicted, ms };
  });
  console.log(JSON.stringify(score));
}
