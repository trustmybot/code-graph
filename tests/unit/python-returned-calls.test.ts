// What a call of a Python function of the repo returns, followed through returned calls
// (src/languages/python/README.md, "A call of a decorated def" and "Calls"): a function G
// returns the nested def W when every `return` of its own body, read through `typing.cast`, gives
// the same def nested directly in G, or a call of one def H of the repo, by pyright's definition,
// or, for `self.attr`, by Python's lookup from the class of the outer call's receiver, that returns
// W by the same reading, at most four calls deep and with no cycle. The reading serves
// a factory's value (`run = make(); run()`), a decorated def's wrapper, a decorator line's second
// call (`@app.get("/")`) and a written call of a call's result (`make(1)(x)`); each reaches the named
// symbol around W, never W itself. Each expectation is read off Python's semantics, not off the
// graph's output.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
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

const lines = (...l: string[]) => `${l.join("\n")}\n`;

/** A call edge: where it is written, what it calls, its target and its state on the call's own row. */
type CallRow = { file: string; dst_name: string; line: number; dst: string | null; call_state: string | null };

/** Builds a type-based layer of `files` in a fresh repo, with a stand-in `python3` that names no package folder, and returns its call rows. */
async function typeBased(files: Record<string, string>): Promise<CallRow[]> {
  const project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-returned-")));
  const bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-returned-bin-")));
  const gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-returned-git-")));
  try {
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    symlinkSync(realGit, path.join(gitOnly, "git"));
    setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
    writeFileSync(path.join(bin, "python3"), `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
    chmodSync(path.join(bin, "python3"), 0o755);
    git(project, "init", "-q", "-b", "main");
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
        `SELECT s.path AS file, e.dst_name, e.line, d.path || ':' || d.qualified_name AS dst, e.call_state
         FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
         WHERE e.layer = 'b' AND e.kind = 'calls' ORDER BY s.path, e.line, e.pos, d.qualified_name`,
      )
      .all() as CallRow[];
    db.close();
    return rows;
  } finally {
    restoreEnv();
    for (const dir of [project, bin, gitOnly]) rmSync(dir, { recursive: true, force: true });
  }
}

/** The 1-based line of the one line of `text` that ends with `needle`. */
function lineOf(text: string, needle: string): number {
  const at = text.split("\n").flatMap((l, i) => (l.endsWith(needle) ? [i + 1] : []));
  if (at.length !== 1) throw new Error(`${at.length} lines hold ${needle}`);
  return at[0]!;
}

/** What the one call of `name` on the line of `file` ending with `needle` reaches: its targets, sorted, or its state when it has none. */
function reached(rows: CallRow[], files: Record<string, string>, file: string, name: string, needle: string): string[] | string {
  const line = lineOf(files[file]!, needle);
  const found = rows.filter((r) => r.file === file && r.dst_name === name && r.line === line);
  const own = found.filter((r) => r.call_state !== null);
  if (own.length !== 1) throw new Error(`not one call of ${name} on ${file}:${line}: ${JSON.stringify(found)}`);
  return own[0]!.call_state === "resolved" ? found.map((r) => r.dst!).sort() : own[0]!.call_state!;
}

const HELPER = lines(
  "def wraps(fn):", //
  "    def wrapped(*a):",
  "        return fn(*a)",
  "",
  "    return wrapped",
);

const ROUTES = lines(
  "import typing",
  "",
  "Handler = typing.Callable[[typing.Callable[..., int]], typing.Callable[..., int]]",
  "",
  "",
  "class Routes:",
  "    def route(self, uri):",
  "        def decorator(fn):",
  "            return fn",
  "",
  "        return decorator",
  "",
  "    def get(self, uri):",
  "        return typing.cast(Handler, self.route(uri))",
  "",
  "",
  "class Overriding(Routes):",
  "    def route(self, uri):",
  "        return lambda fn: fn",
  "",
  "",
  "app: Routes = Routes()",
);

const FACTORIES = lines(
  "import functools",
  "import typing",
  "",
  "from pkg import helper",
  "",
  "",
  "def make(n):",
  "    def inner(x):",
  "        return x + n",
  "",
  "    return inner",
  "",
  "",
  "def build(n):",
  "    def built(x):",
  "        return x * n",
  "",
  "    make_built(1)(2)  # in build",
  "    return built",
  "",
  "",
  "def make_lambda(n):",
  "    return lambda x: x + n",
  "",
  "",
  "def make_built(n):",
  "    return build(n)",
  "",
  "",
  "def make_cast(n):",
  "    return typing.cast(typing.Callable[[int], int], build(n))",
  "",
  "",
  "def deco(f):",
  "    return helper.wraps(f)",
  "",
  "",
  "@deco",
  "def work():",
  "    return 0",
  "",
  "",
  "class Fresh:",
  "    def __call__(self, x):",
  "        return x",
  "",
  "",
  "def go():",
  "    make(1)(2)  # nested",
  "    make_lambda(1)(2)  # lambda",
  "    make_built(1)(2)  # through build",
  "    make_cast(1)(2)  # through cast",
  "    run = make_built(1)",
  "    run(2)  # run",
  "    work()  # work",
  "    Fresh()(2)  # construction",
  "    return 0",
);

const NEGATIVES = lines(
  "import functools",
  "",
  "",
  "def given(f):",
  "    return f",
  "",
  "",
  "def via_given(f):",
  "    return given(f)",
  "",
  "",
  "def build_a():",
  "    def a(x):",
  "        return x",
  "",
  "    return a",
  "",
  "",
  "def build_b():",
  "    def b(x):",
  "        return x",
  "",
  "    return b",
  "",
  "",
  "def two_calls(flag):",
  "    if flag:",
  "        return build_a()",
  "    return build_b()",
  "",
  "",
  "def call_and_nested(flag):",
  "    def own(x):",
  "        return x",
  "",
  "    if flag:",
  "        return build_a()",
  "    return own",
  "",
  "",
  "def outside():",
  "    return functools.lru_cache()",
  "",
  "",
  "@functools.cache",
  "def cached_build():",
  "    def c(x):",
  "        return x",
  "",
  "    return c",
  "",
  "",
  "def via_cached():",
  "    return cached_build()",
  "",
  "",
  "async def awaited_build():",
  "    def w(x):",
  "        return x",
  "",
  "    return w",
  "",
  "",
  "def via_awaited():",
  "    return awaited_build()",
  "",
  "",
  "def generating_build():",
  "    def g(x):",
  "        return x",
  "",
  "    yield 1",
  "    return g",
  "",
  "",
  "def via_generating():",
  "    return generating_build()",
  "",
  "",
  "def loop_a():",
  "    return loop_b()",
  "",
  "",
  "def loop_b():",
  "    return loop_a()",
  "",
  "",
  "def step0():",
  "    def end(x):",
  "        return x",
  "",
  "    return end",
  "",
  "",
  "def step1():",
  "    return step0()",
  "",
  "",
  "def step2():",
  "    return step1()",
  "",
  "",
  "def step3():",
  "    return step2()",
  "",
  "",
  "def step4():",
  "    return step3()",
  "",
  "",
  "def step5():",
  "    return step4()",
  "",
  "",
  "def flexible(x=None):",
  "    def deco(fn):",
  "        def wrapper(*a):",
  "            return fn(*a)",
  "",
  "        return wrapper",
  "",
  "    if callable(x):",
  "        return deco()(x)",
  "    return deco",
  "",
  "",
  "def go(g):",
  "    via_given(g)(1)  # parameter",
  "    two_calls(True)(1)  # two calls",
  "    call_and_nested(True)(1)  # call and nested",
  "    outside()(len)  # outside",
  "    via_cached()(1)  # decorated",
  "    via_awaited()(1)  # async",
  "    via_generating()(1)  # generator",
  "    loop_a()(1)  # cycle",
  "    step4()(1)  # four steps",
  "    step5()(1)  # five steps",
  "    return 0",
  "",
  "",
  "@flexible()",
  "def flexed():",
  "    return 0",
);

const VIEWS = lines(
  "from pkg.routes import app",
  "",
  "",
  '@app.get("/")',
  "def index():",
  "    return 0",
  "",
  "",
  '@app.route("/")',
  "def other():",
  "    return 0",
);

const GROUPS = lines(
  "import typing",
  "",
  "from pkg.routes import Routes",
  "",
  "",
  "def lazy(func):",
  "    def deferred(*a):",
  "        return func(*a)",
  "",
  "    return deferred",
  "",
  "",
  "class Group(Routes):",
  "    route = lazy(Routes.route)",
  "",
  "",
  "class Own(Routes):",
  "    def route(self, uri):",
  "        def own_decorator(fn):",
  "            return fn",
  "",
  "        return own_decorator",
  "",
  "",
  "class Chained(Routes):",
  "    def first(self, uri):",
  "        return self.get(uri)",
  "",
  "",
  "class GroupChained(Group):",
  "    def first(self, uri):",
  "        return self.get(uri)",
  "",
  "",
  "g: Group = Group()",
  "r: Routes = Routes()",
  "o: Own = Own()",
  "c: Chained = Chained()",
  "gc: GroupChained = GroupChained()",
  "",
  "",
  '@g.get("/")',
  "def on_group():",
  "    return 0",
  "",
  "",
  '@r.get("/")',
  "def on_routes():",
  "    return 0",
  "",
  "",
  '@o.get("/")',
  "def on_own():",
  "    return 0",
  "",
  "",
  '@c.first("/")',
  "def on_chained():",
  "    return 0",
  "",
  "",
  '@gc.first("/")',
  "def on_group_chained():",
  "    return 0",
  "",
  "",
  '@g.route("/")',
  "def routed_on_group():",
  "    return 0",
  "",
  "",
  '@r.route("/")',
  "def routed_on_routes():",
  "    return 0",
  "",
  "",
  "def views(u: typing.Union[Routes, Group], n: typing.Union[Routes, int], x: Missing, fn):",
  '    g.get("/")(fn)  # group chained call',
  '    r.get("/")(fn)  # routes chained call',
  '    u.get("/")(fn)  # union',
  '    n.get("/")(fn)  # outside union',
  '    x.get("/")(fn)  # unknown',
  '    Routes.get(r, "/")(fn)  # no receiver',
  '    handler = r.get("/")',
  "    handler(fn)  # held",
  '    g.route("/")(fn)  # group rebound first call',
  '    r.route("/")(fn)  # routes first call',
  "    return 0",
);

describe("what a call of a repo function returns, followed through returned calls", () => {
  const files = { "pkg/__init__.py": "", "pkg/helper.py": HELPER, "pkg/routes.py": ROUTES, "pkg/factories.py": FACTORIES, "pkg/negatives.py": NEGATIVES, "pkg/views.py": VIEWS, "pkg/groups.py": GROUPS };
  let rows: CallRow[] = [];

  beforeAll(async () => {
    await installPinnedTools();
    rows = await typeBased(files);
  });

  afterAll(() => restoreEnv());

  test("a decorator line `@app.get(\"/\")` keeps its edge to `get` and gains `route`; `@app.route(\"/\")` gains no second row", () => {
    expect(reached(rows, files, "pkg/views.py", "get", '@app.get("/")')).toEqual(["pkg/routes.py:Routes.get", "pkg/routes.py:Routes.route"]);
    expect(reached(rows, files, "pkg/views.py", "route", '@app.route("/")')).toEqual(["pkg/routes.py:Routes.route"]);
  });

  test("a subclass that overrides a method on the chain does not stop the must edge", () => {
    // `Overriding.route` returns a lambda; `self.route` in `get` is looked up from `Routes`, `app`'s class, which defines `route`.
    expect(reached(rows, files, "pkg/views.py", "get", '@app.get("/")')).toContain("pkg/routes.py:Routes.route");
  });

  test("`make(1)(x)` reaches `make` when it returns its nested def, and `build` through a returned call, read through typing.cast", () => {
    expect(reached(rows, files, "pkg/factories.py", "make(1)", "# nested")).toEqual(["pkg/factories.py:make"]);
    expect(reached(rows, files, "pkg/factories.py", "make_built(1)", "# through build")).toEqual(["pkg/factories.py:build"]);
    expect(reached(rows, files, "pkg/factories.py", "make_cast(1)", "# through cast")).toEqual(["pkg/factories.py:build"]);
  });

  test("`make(1)(x)` where `make`'s one return is a lambda reaches `make`", () => {
    expect(reached(rows, files, "pkg/factories.py", "make_lambda(1)", "# lambda")).toEqual(["pkg/factories.py:make_lambda"]);
  });

  test("a call of a construction resolves as before", () => {
    expect(reached(rows, files, "pkg/factories.py", "Fresh()", "# construction")).toEqual(["pkg/factories.py:Fresh.__call__"]);
  });

  test("`run = make_built(1); run()` and a call of a def under `@deco` reach the named symbol around the nested def through a returned call", () => {
    expect(reached(rows, files, "pkg/factories.py", "run", "# run")).toEqual(["pkg/factories.py:build"]);
    expect(reached(rows, files, "pkg/factories.py", "work", "# work")).toEqual(["pkg/factories.py:work", "pkg/helper.py:wraps"]);
  });

  test("a call written in the named symbol around the nested def gets no edge", () => {
    expect(reached(rows, files, "pkg/factories.py", "make_built(1)", "# in build")).toBe("unresolved");
  });

  test("a returned parameter proves nothing", () => {
    expect(reached(rows, files, "pkg/negatives.py", "via_given(g)", "# parameter")).toBe("unresolved");
  });

  test("two returns giving different things prove nothing", () => {
    expect(reached(rows, files, "pkg/negatives.py", "two_calls(True)", "# two calls")).toBe("unresolved");
    expect(reached(rows, files, "pkg/negatives.py", "call_and_nested(True)", "# call and nested")).toBe("unresolved");
    // `if callable(x): return deco()(x)` beside `return deco`: the line keeps `flexible` alone.
    expect(reached(rows, files, "pkg/negatives.py", "flexible", "@flexible()")).toEqual(["pkg/negatives.py:flexible"]);
  });

  test("a callee outside the repo proves nothing", () => {
    expect(reached(rows, files, "pkg/negatives.py", "outside()", "# outside")).toBe("unresolved");
  });

  test("a decorated, async or generator def on the chain proves nothing", () => {
    expect(reached(rows, files, "pkg/negatives.py", "via_cached()", "# decorated")).toBe("unresolved");
    expect(reached(rows, files, "pkg/negatives.py", "via_awaited()", "# async")).toBe("unresolved");
    expect(reached(rows, files, "pkg/negatives.py", "via_generating()", "# generator")).toBe("unresolved");
  });

  test("four returned calls are followed, five are not, and a cycle proves nothing", () => {
    expect(reached(rows, files, "pkg/negatives.py", "step4()", "# four steps")).toEqual(["pkg/negatives.py:step0"]);
    expect(reached(rows, files, "pkg/negatives.py", "step5()", "# five steps")).toBe("unresolved");
    expect(reached(rows, files, "pkg/negatives.py", "loop_a()", "# cycle")).toBe("unresolved");
  });

  test("a step on `self` is looked up from the outer call's receiver class: `Group` binds `route` by an assignment, so `@g.get(\"/\")` gains no `Routes.route`", () => {
    expect(reached(rows, files, "pkg/groups.py", "get", '@g.get("/")')).toEqual(["pkg/routes.py:Routes.get"]);
    expect(reached(rows, files, "pkg/groups.py", "get", '@r.get("/")')).toEqual(["pkg/routes.py:Routes.get", "pkg/routes.py:Routes.route"]);
    expect(reached(rows, files, "pkg/groups.py", 'g.get("/")', "# group chained call")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", 'r.get("/")', "# routes chained call")).toEqual(["pkg/routes.py:Routes.route"]);
  });

  test("the receiver's class overriding the stepped method by a def is the step; later steps on `self` keep the same receiver class", () => {
    expect(reached(rows, files, "pkg/groups.py", "get", '@o.get("/")')).toEqual(["pkg/groups.py:Own.route", "pkg/routes.py:Routes.get"]);
    expect(reached(rows, files, "pkg/groups.py", "first", '@c.first("/")')).toEqual(["pkg/groups.py:Chained.first", "pkg/routes.py:Routes.route"]);
    expect(reached(rows, files, "pkg/groups.py", "first", '@gc.first("/")')).toEqual(["pkg/groups.py:GroupChained.first"]);
  });

  test("the first call is looked up from its receiver's class: `Group` binds `route` by an assignment, so `g.route(\"/\")(fn)` and `@g.route(\"/\")` run no `Routes.route`", () => {
    expect(reached(rows, files, "pkg/groups.py", 'g.route("/")', "# group rebound first call")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", "route", '@g.route("/")')).not.toContain("pkg/routes.py:Routes.route");
  });

  test("the first call on an instance whose class's nearest `route` is the def pyright names keeps its must edge", () => {
    expect(reached(rows, files, "pkg/groups.py", 'r.route("/")', "# routes first call")).toEqual(["pkg/routes.py:Routes.route"]);
    expect(reached(rows, files, "pkg/groups.py", "route", '@r.route("/")')).toEqual(["pkg/routes.py:Routes.route"]);
  });

  test("a step on `self` proves nothing for a union, an unknown receiver, a receiver that is a class, or a value held in a variable", () => {
    expect(reached(rows, files, "pkg/groups.py", 'u.get("/")', "# union")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", 'n.get("/")', "# outside union")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", 'x.get("/")', "# unknown")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", 'Routes.get(r, "/")', "# no receiver")).toBe("unresolved");
    expect(reached(rows, files, "pkg/groups.py", "handler", "# held")).toBe("unresolved");
  });
});
