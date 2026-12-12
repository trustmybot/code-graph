// A call of a decorated Python def runs what the def's name holds once its decorators ran
// (CODE_GRAPH.md, "A decorator's calls"): `@g` above `def f` rebinds `f` to `g(f)`, and `@g(args)`
// to `g(args)(f)`. When the top decorator that is not proven to return its argument unchanged is
// proven to return a def nested in it, the call runs that wrapper, whose text is part of the
// decorator's named symbol: the call keeps its edge to the def and gains a must edge to the named
// symbol around the wrapper, as a separate row at the call's place (src/languages/python/README.md,
// "A call of a decorated def"). An unproven decorator, a pass-through one alone, a call written in
// the decorator's own named symbol add nothing. A call on a decorator line, the written call of
// `@f(args)` or the bare `@g`, is a call like any other; no row leads into a nested def. Each expectation is read off Python's semantics, not off the graph's output.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
// A stand-in `python3` that names no package folder, then git alone: pyright reads the standard library's stubs alone.
let bin: string;
let gitOnly: string;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-decorated-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-decorated-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-decorated-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(path.join(bin, "python3"), 0o755);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

const lines = (...l: string[]) => `${l.join("\n")}\n`;

/** A call edge: where it is written, what it calls, its target, its state on the call's own row, and whether the target is a nested def or a lambda. */
type CallRow = { file: string; dst_name: string; line: number; pos: number; dst: string | null; call_state: string | null; nested: number };

async function typeBased(files: Record<string, string>): Promise<CallRow[]> {
  for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path AS file, e.dst_name, e.line, e.pos, d.path || ':' || d.qualified_name AS dst, e.call_state,
              CASE WHEN d.unnamed = 1 OR EXISTS (SELECT 1 FROM symbols up WHERE up.id = d.parent_id AND up.kind IN ('function', 'method')) THEN 1 ELSE 0 END AS nested
       FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
       WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
    )
    .all() as CallRow[];
  db.close();
  return rows;
}

/** The 1-based line of the one line of `text` that ends with `needle`. */
function lineOf(text: string, needle: string): number {
  const at = text.split("\n").flatMap((l, i) => (l.endsWith(needle) ? [i + 1] : []));
  if (at.length !== 1) throw new Error(`${at.length} lines hold ${needle}`);
  return at[0]!;
}

/** The rows of the one call of `name` on the line of `file` that holds `needle`: its own row first, with its state. */
function callRows(rows: CallRow[], files: Record<string, string>, file: string, name: string, needle: string): CallRow[] {
  const line = lineOf(files[file]!, needle);
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line);
  if (found.filter((r) => r.call_state !== null).length !== 1) throw new Error(`not one call of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  return found;
}

/** What the one call reaches: its targets, sorted, or its state when it has none. */
function reached(rows: CallRow[], files: Record<string, string>, file: string, name: string, needle: string): string[] | string {
  const found = callRows(rows, files, file, name, needle);
  const state = found.find((r) => r.call_state !== null)!.call_state!;
  return state === "resolved" ? found.map((r) => r.dst!).sort() : state;
}

const DECORATORS = lines(
  "import functools",
  "import typing",
  "",
  "",
  "def wrapping(fn):",
  "    @functools.wraps(fn)",
  "    def wrapper(*a, **k):",
  "        return fn(*a, **k)",
  "",
  "    inside_wrapping()",
  "    return wrapper",
  "",
  "",
  "@wrapping",
  "def inside_wrapping():",
  "    return 0",
  "",
  "",
  "def updating(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return functools.update_wrapper(wrapper, fn)",
  "",
  "",
  "def passing(fn):",
  "    return typing.cast(typing.Any, fn)",
  "",
  "",
  "def factory(level):",
  "    def decorate(fn):",
  "        def inner(*a):",
  "            return fn(*a)",
  "",
  "        return inner",
  "",
  "    return decorate",
  "",
  "",
  "def passing_factory(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
  "",
  "",
  "def differing(fn=None):",
  "    def decorate(f):",
  "        def inner(*a):",
  "            return f(*a)",
  "",
  "        return inner",
  "",
  "    if fn is None:",
  "        return decorate",
  "    return decorate(fn)",
  "",
  "",
  "def two_wrappers(fn):",
  "    def one(*a):",
  "        return fn(*a)",
  "",
  "    def two(*a):",
  "        return fn(*a)",
  "",
  "    if fn:",
  "        return one",
  "    return two",
  "",
  "",
  "async def awaited(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return wrapper",
  "",
  "",
  "def generating(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    yield wrapper",
  "",
  "",
  "@passing",
  "def decorated_decorator(fn):",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    return wrapper",
  "",
  "",
  "class Holder:",
  "    def __init__(self, fn):",
  "        self.fn = fn",
  "",
  "    def __call__(self, *a):",
  "        return self.fn(*a)",
  "",
  "",
  "@wrapping",
  "def wrapped_decorator(fn):",
  "    return fn",
  "",
  "",
  "@wrapping",
  "def wrapped_factory(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
  "",
  "",
  "@differing",
  "def unproven_decorator(fn):",
  "    return fn",
  "",
  "",
  "def self_wrapping(fn):",
  "    @functools.wraps(fn)",
  "    def wrapper(*a):",
  "        return fn(*a)",
  "",
  "    @wrapped_by_self",
  "    def helper():",
  "        return 0",
  "",
  "    @factory_by_self(1)",
  "    def helper_two():",
  "        return 0",
  "",
  "    return wrapper",
  "",
  "",
  "@self_wrapping",
  "def wrapped_by_self(fn):",
  "    return fn",
  "",
  "",
  "@self_wrapping",
  "def factory_by_self(level):",
  "    def decorate(fn):",
  "        return fn",
  "",
  "    return decorate",
);

const APP = lines(
  "import functools",
  "from pkg.deco import (",
  "    Holder,",
  "    awaited,",
  "    decorated_decorator,",
  "    differing,",
  "    factory,",
  "    generating,",
  "    passing,",
  "    passing_factory,",
  "    two_wrappers,",
  "    unproven_decorator,",
  "    updating,",
  "    wrapped_by_self,",
  "    wrapped_decorator,",
  "    wrapped_factory,",
  "    wrapping,",
  ")",
  "",
  "",
  "@wrapping",
  "def bare_wrapped():",
  "    return 1",
  "",
  "",
  "@updating",
  "def updated():",
  "    return 1",
  "",
  "",
  "@factory(3)",
  "def factory_wrapped():",
  "    return 1",
  "",
  "",
  "@passing",
  "@wrapping",
  "def passing_over_wrapping():",
  "    return 1",
  "",
  "",
  "@functools.wraps(bare_wrapped)",
  "@passing_factory(1)",
  "@factory(2)",
  "def passes_then_factory():",
  "    return 1",
  "",
  "",
  "@wrapping",
  "@factory(1)",
  "def stacked():",
  "    return 1",
  "",
  "",
  "@passing",
  "def only_passing():",
  "    return 1",
  "",
  "",
  "@passing_factory(2)",
  "def factory_passing():",
  "    return 1",
  "",
  "",
  "@differing",
  "def bare_differing():",
  "    return 1",
  "",
  "",
  "@differing()",
  "def called_differing():",
  "    return 1",
  "",
  "",
  "@two_wrappers",
  "def by_two():",
  "    return 1",
  "",
  "",
  "@awaited",
  "def by_async():",
  "    return 1",
  "",
  "",
  "@generating",
  "def by_generator():",
  "    return 1",
  "",
  "",
  "@decorated_decorator",
  "def by_decorated():",
  "    return 1",
  "",
  "",
  "@Holder",
  "def by_class():",
  "    return 1",
  "",
  "",
  "@functools.lru_cache",
  "def by_library():",
  "    return 1",
  "",
  "",
  "@wrapping",
  "@Holder",
  "def wrapping_over_class():",
  "    return 1",
  "",
  "",
  "@Holder",
  "@wrapping",
  "def class_over_wrapping():",
  "    return 1",
  "",
  "",
  "@wrapped_decorator",
  "def by_wrapped_decorator():",
  "    return 1",
  "",
  "",
  "@wrapped_factory(1)",
  "def by_wrapped_factory():",
  "    return 1",
  "",
  "",
  "@unproven_decorator",
  "def by_unproven_decorator():",
  "    return 1",
  "",
  "",
  "@wrapped_by_self",
  "def by_wrapped_by_self():",
  "    return 1",
  "",
  "",
  "class Prop:",
  "    @property",
  "    @wrapping",
  "    def value(self):",
  "        return 1",
  "",
  "    @value.setter",
  "    def value(self, v):",
  "        pass",
  "",
  "    @wrapped_factory(2)",
  "    def in_class(self):",
  "        return 1",
  "",
  "",
  "def undecorated():",
  "    return 1",
  "",
  "",
  "class Box:",
  "    @staticmethod",
  "    @wrapping",
  "    def static():",
  "        return 1",
  "",
  "    @classmethod",
  "    @factory(0)",
  "    def klass(cls):",
  "        return 1",
  "",
  "    @wrapping",
  "    def method(self):",
  "        return 1",
  "",
  "",
  "def run(box: Box):",
  "    bare_wrapped()  # bare",
  "    updated()  # updated",
  "    factory_wrapped()  # factory",
  "    passing_over_wrapping()  # passing over",
  "    passes_then_factory()  # passes then",
  "    stacked()  # stacked",
  "    only_passing()  # only passing",
  "    factory_passing()  # factory passing",
  "    bare_differing()  # bare differing",
  "    called_differing()  # called differing",
  "    by_two()  # two",
  "    by_async()  # async",
  "    by_generator()  # generator",
  "    by_decorated()  # decorated",
  "    by_class()  # class",
  "    by_library()  # library",
  "    wrapping_over_class()  # wrapping over class",
  "    class_over_wrapping()  # class over wrapping",
  "    by_wrapped_decorator()  # wrapped decorator",
  "    by_wrapped_factory()  # wrapped factory",
  "    undecorated()  # undecorated",
  "    Box.static()  # static",
  "    Box.klass()  # klass",
  "    box.method()  # method",
);

describe("a call of a decorated def gains the named symbol around the wrapper its name holds", () => {
  const files = { "pkg/__init__.py": "", "pkg/deco.py": DECORATORS, "pkg/app.py": APP };
  test("every case of the rule, read off Python's semantics", async () => {
    const rows = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/app.py", name, needle);

    // A bare decorator proven to return a def nested in it, through functools.wraps or update_wrapper:
    // the def stays, and the decorator's named symbol is added.
    expect(at("bare_wrapped", "# bare")).toEqual(["pkg/app.py:bare_wrapped", "pkg/deco.py:wrapping"]);
    expect(at("updated", "# updated")).toEqual(["pkg/app.py:updated", "pkg/deco.py:updating"]);
    // A factory whose one returned def returns a wrapper nested in it: the factory's named symbol.
    expect(at("factory_wrapped", "# factory")).toEqual(["pkg/app.py:factory_wrapped", "pkg/deco.py:factory"]);
    // Pass-through decorators above a wrapping one are read through.
    expect(at("passing_over_wrapping", "# passing over")).toEqual(["pkg/app.py:passing_over_wrapping", "pkg/deco.py:wrapping"]);
    expect(at("passes_then_factory", "# passes then")).toEqual(["pkg/app.py:passes_then_factory", "pkg/deco.py:factory"]);
    // Stacked wrapping decorators: only the top one, applied last, is what the name holds.
    expect(at("stacked", "# stacked")).toEqual(["pkg/app.py:stacked", "pkg/deco.py:wrapping"]);
    // A wrapping decorator above an unproven one still decides what the name holds.
    expect(at("wrapping_over_class", "# wrapping over class")).toEqual(["pkg/app.py:wrapping_over_class", "pkg/deco.py:wrapping"]);
    // staticmethod and classmethod, the builtins, are pass-through.
    expect(at("static", "# static")).toEqual(["pkg/app.py:Box.static", "pkg/deco.py:wrapping"]);
    expect(at("klass", "# klass")).toEqual(["pkg/app.py:Box.klass", "pkg/deco.py:factory"]);
    expect(at("method", "# method")).toEqual(["pkg/app.py:Box.method", "pkg/deco.py:wrapping"]);

    // Nothing is added: pass-through alone, undecorated, unproven decorators.
    expect(at("only_passing", "# only passing")).toEqual(["pkg/app.py:only_passing"]);
    expect(at("factory_passing", "# factory passing")).toEqual(["pkg/app.py:factory_passing"]);
    expect(at("undecorated", "# undecorated")).toEqual(["pkg/app.py:undecorated"]);
    for (const [name, needle] of [
      ["bare_differing", "# bare differing"],
      ["called_differing", "# called differing"],
      ["by_two", "# two"],
      ["by_async", "# async"],
      ["by_generator", "# generator"],
      ["by_decorated", "# decorated"],
      ["by_class", "# class"],
      ["by_library", "# library"],
      ["class_over_wrapping", "# class over wrapping"],
      ["by_wrapped_decorator", "# wrapped decorator"],
      ["by_wrapped_factory", "# wrapped factory"],
    ] as const) {
      const got = at(name, needle);
      // The call keeps whatever answer it had; it gains no further target.
      expect(Array.isArray(got) ? got.filter((d) => d.startsWith("pkg/deco.py:")) : []).toEqual([]);
    }

    // The further target is its own row at the call's line and position, with no state of its own.
    const bare = callRows(rows, files, "pkg/app.py", "bare_wrapped", "# bare");
    expect(bare).toHaveLength(2);
    expect(new Set(bare.map((r) => `${r.line}:${r.pos}`)).size).toBe(1);
    expect(bare.map((r) => r.call_state)).toEqual(["resolved", null]);

    // No self edge: the call written in the decorator's own named symbol gains nothing.
    expect(reached(rows, files, "pkg/deco.py", "inside_wrapping", "    inside_wrapping()")).toEqual(["pkg/deco.py:inside_wrapping"]);

    // A call on a decorator line is a call like any other: a bare `@g` calls `g`, and `@f(args)`
    // calls `f(args)` first; when `g` or `f` is a def whose name holds a proven wrapper, that call
    // runs the wrapper and gains the named symbol around it, beside the decorator's own edge.
    expect(reached(rows, files, "pkg/app.py", "wrapped_decorator", "@wrapped_decorator")).toEqual(["pkg/deco.py:wrapped_decorator", "pkg/deco.py:wrapping"]);
    expect(reached(rows, files, "pkg/app.py", "wrapped_factory", "@wrapped_factory(1)")).toEqual(["pkg/deco.py:wrapped_factory", "pkg/deco.py:wrapping"]);
    expect(reached(rows, files, "pkg/app.py", "wrapped_by_self", "@wrapped_by_self")).toEqual(["pkg/deco.py:self_wrapping", "pkg/deco.py:wrapped_by_self"]);
    // In a class body too: the class owns the line, as before.
    const inClass = callRows(rows, files, "pkg/app.py", "wrapped_factory", "    @wrapped_factory(2)");
    expect(inClass.map((r) => r.dst).sort()).toEqual(["pkg/deco.py:wrapped_factory", "pkg/deco.py:wrapping"]);
    expect(new Set(inClass.map((r) => `${r.line}:${r.pos}`)).size).toBe(1);
    expect(inClass.map((r) => r.call_state)).toEqual(["resolved", null]);

    // A decorator line gains nothing new when its decorator is undecorated, pass-through-decorated,
    // a class, a library function, unproven, or a property's setter.
    expect(reached(rows, files, "pkg/app.py", "factory", "@factory(3)")).toEqual(["pkg/deco.py:factory"]);
    expect(reached(rows, files, "pkg/app.py", "decorated_decorator", "@decorated_decorator")).toEqual(["pkg/deco.py:decorated_decorator"]);
    expect(reached(rows, files, "pkg/app.py", "unproven_decorator", "@unproven_decorator")).toEqual(["pkg/deco.py:unproven_decorator"]);
    expect(reached(rows, files, "pkg/app.py", "differing", "@differing")).toEqual(["pkg/deco.py:differing"]);
    for (const needle of ["@functools.lru_cache", "    @value.setter"]) {
      const line = lineOf(files["pkg/app.py"], needle);
      expect(rows.filter((r) => r.file === "pkg/app.py" && r.line === line && r.dst !== null && r.dst.startsWith("pkg/deco.py:"))).toEqual([]);
    }

    // No self edge: a decorator line written in the named symbol around the wrapper gains nothing.
    expect(reached(rows, files, "pkg/deco.py", "wrapped_by_self", "    @wrapped_by_self")).toEqual(["pkg/deco.py:wrapped_by_self"]);
    expect(reached(rows, files, "pkg/deco.py", "factory_by_self", "    @factory_by_self(1)")).toEqual(["pkg/deco.py:factory_by_self"]);

    // No row this rule reads leads into a nested def or a lambda: no call of app.py, and no further
    // target anywhere. (A def's call of its own local helper, as `differing`'s, is left as it is.)
    expect(rows.filter((r) => r.nested === 1 && (r.file === "pkg/app.py" || r.call_state === null))).toEqual([]);
  });
});

describe("a bare decorator that may fall off its end is no pass-through", () => {
  // `def falls(f): if x: return f; f.tag = 1` gives None on the path with no `return`, so after
  // `@falls` the name may hold None, not the def below: it passes nothing on to the wrapper under
  // it. Every `return` giving the parameter is not enough; the body must end in a `return`.
  const files = {
    "pkg/__init__.py": "",
    "pkg/app.py": lines(
      "import functools",
      "",
      "x = 1",
      "",
      "",
      "def falls(f):",
      "    if x:",
      "        return f",
      "    f.tag = 1",
      "",
      "",
      "def passes(f):",
      "    if x:",
      "        return f",
      "    return f",
      "",
      "",
      "def wrapping(fn):",
      "    @functools.wraps(fn)",
      "    def wrapper(*a, **k):",
      "        return fn(*a, **k)",
      "",
      "    return wrapper",
      "",
      "",
      "@falls",
      "@wrapping",
      "def falls_over_wrapping():",
      "    return 0",
      "",
      "",
      "@passes",
      "@wrapping",
      "def passes_over_wrapping():",
      "    return 0",
      "",
      "",
      "def main():",
      "    falls_over_wrapping()  # falls",
      "    passes_over_wrapping()  # passes",
    ),
  };
  test("only a decorator whose every path returns its parameter is read through", async () => {
    const rows = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/app.py", name, needle);
    expect(at("falls_over_wrapping", "# falls")).toEqual(["pkg/app.py:falls_over_wrapping"]);
    expect(at("passes_over_wrapping", "# passes")).toEqual(["pkg/app.py:passes_over_wrapping", "pkg/app.py:wrapping"]);
  });
});

describe("a bare decorator whose every branch returns its parameter is a pass-through", () => {
  // A body ends in a return when its last statement is a `return` or a `raise`, or an if/elif/else
  // with an else, or a try, whose every branch ends so. `def both(f): if x: return f; else: return f`
  // never falls off its end, so `@both` passes the def below on to the wrapper under it. An `elif`
  // chain with no `else`, or a try whose `except` falls off its end, may give None: no pass-through.
  const files = {
    "pkg/__init__.py": "",
    "pkg/app.py": lines(
      "import functools",
      "",
      "x = 1",
      "",
      "",
      "def both(f):",
      "    if x:",
      "        return f",
      "    else:",
      "        return f",
      "",
      "",
      "def chained(f):",
      "    if x:",
      "        return f",
      "    elif x > 1:",
      "        raise ValueError(x)",
      "    else:",
      "        if x < 0:",
      "            return f",
      "        else:",
      "            return f",
      "",
      "",
      "def tried(f):",
      "    try:",
      "        return f",
      "    except ValueError:",
      "        raise",
      "",
      "",
      "def no_else(f):",
      "    if x:",
      "        return f",
      "    elif x > 1:",
      "        return f",
      "",
      "",
      "def except_falls(f):",
      "    try:",
      "        return f",
      "    except ValueError:",
      "        f.tag = 1",
      "",
      "",
      "def wrapping(fn):",
      "    @functools.wraps(fn)",
      "    def wrapper(*a, **k):",
      "        return fn(*a, **k)",
      "",
      "    return wrapper",
      "",
      "",
      "@both",
      "@wrapping",
      "def under_both():",
      "    return 0",
      "",
      "",
      "@chained",
      "@wrapping",
      "def under_chained():",
      "    return 0",
      "",
      "",
      "@tried",
      "@wrapping",
      "def under_tried():",
      "    return 0",
      "",
      "",
      "@no_else",
      "@wrapping",
      "def under_no_else():",
      "    return 0",
      "",
      "",
      "@except_falls",
      "@wrapping",
      "def under_except_falls():",
      "    return 0",
      "",
      "",
      "def main():",
      "    under_both()  # both",
      "    under_chained()  # chained",
      "    under_tried()  # tried",
      "    under_no_else()  # no_else",
      "    under_except_falls()  # except_falls",
    ),
  };
  test("a decorator ending in branches that all return is read through; one with a path off its end is not", async () => {
    const rows = await typeBased(files);
    const at = (name: string, needle: string) => reached(rows, files, "pkg/app.py", name, needle);
    expect(at("under_both", "# both")).toEqual(["pkg/app.py:under_both", "pkg/app.py:wrapping"]);
    expect(at("under_chained", "# chained")).toEqual(["pkg/app.py:under_chained", "pkg/app.py:wrapping"]);
    expect(at("under_tried", "# tried")).toEqual(["pkg/app.py:under_tried", "pkg/app.py:wrapping"]);
    expect(at("under_no_else", "# no_else")).toEqual(["pkg/app.py:under_no_else"]);
    expect(at("under_except_falls", "# except_falls")).toEqual(["pkg/app.py:under_except_falls"]);
  });
});
