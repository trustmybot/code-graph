// The second may edge rule: a call of a parameter, for Python in type-based resolution (CODE_GRAPH.md,
// "Edges on proof"). A call of a parameter `p` of a def F that no proof resolves gets a may edge to
// each function, method or class the repo's callers of F pass for `p`, by position or by keyword,
// and to `p`'s default; a parameter passed on as an argument is followed to its own def's callers.
// The fixtures are small programs of their own; each expectation is read off the rule, not off the
// graph's output. Each call is found by the comment on its line.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../src/build.ts";
import { openGraphDb } from "../../src/database/db.ts";
import { callCounts, lookupSymbol, type SymbolCard } from "../../src/lookups.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";

setDefaultTimeout(30_000);

// Type-based resolution loads pyright from code-graph's tools folder; the setup installs code-graph's pinned copy there.
beforeAll(installPinnedTools);

let project: string;
let bin: string;
let gitOnly: string;

const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parameter-may-")));
  bin = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parameter-may-bin-")));
  gitOnly = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-parameter-may-git-")));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(realGit, path.join(gitOnly, "git"));
  // A stand-in Python on the PATH that names no package folder: type-based resolution runs with no packages.
  const python = path.join(bin, "python3");
  writeFileSync(python, `#!/bin/sh\necho '${JSON.stringify({ path: [], prefix: "/fake/prefix" })}'\n`);
  chmodSync(python, 0o755);
  setEnv("PATH", `${bin}${path.delimiter}${gitOnly}`);
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  restoreEnv();
  rmSync(project, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  rmSync(gitOnly, { recursive: true, force: true });
});

/** What callers pass: functions, a class, a method, and values that give nothing. */
const TARGETS = lines(
  "class Job:",
  "    def __init__(self):",
  "        self.done = False",
  "",
  "",
  "class Runner:",
  "    def go(self):",
  "        return 1",
  "",
  "",
  "def alpha():",
  "    return 1",
  "",
  "",
  "def beta():",
  "    return 2",
  "",
  "",
  "def make():",
  "    return alpha",
  "",
  "",
  "handler = alpha",
  "TABLE = {'k': alpha}",
);

/** Points 1, 2 and 4 of the rule: the call site, the candidates and what gives nothing. */
const CALLS = lines(
  "import functools",
  "from targets import Job, Runner, alpha, beta, make, handler, TABLE",
  "",
  "",
  "def run(callback):",
  "    return callback()  # site:run",
  "",
  "",
  "def single(fn):",
  "    return fn()  # site:single",
  "",
  "",
  "def nothing(fn):",
  "    return fn()  # site:nothing",
  "",
  "",
  "def rebound(fn):",
  "    fn = beta",
  "    return fn()  # site:rebound",
  "",
  "",
  "def looped(fn):",
  "    for fn in (alpha, beta):",
  "        pass",
  "    return fn()  # site:looped",
  "",
  "",
  "def closed(fn):",
  "    def inner():",
  "        nonlocal fn",
  "        fn = beta",
  "    inner()",
  "    return fn()  # site:closed",
  "",
  "",
  "def star(*fns):",
  "    return fns()  # site:star",
  "",
  "",
  "def keywords(**fns):",
  "    return fns()  # site:keywords",
  "",
  "",
  "def spread(fn):",
  "    return fn()  # site:spread",
  "",
  "",
  "def spread_keywords(fn):",
  "    return fn()  # site:spread_keywords",
  "",
  "",
  "def defaulted(fn=beta):",
  "    return fn()  # site:defaulted",
  "",
  "",
  "def via(fn):",
  "    return fn()  # site:via",
  "",
  "",
  "def keyword_only(*, fn):",
  "    return fn()  # site:keyword_only",
  "",
  "",
  "def positional_only(fn, /):",
  "    return fn()  # site:positional_only",
  "",
  "",
  "class Service:",
  "    def call(self, handler):",
  "        return handler()  # site:Service.call",
  "",
  "    def receiver(self):",
  "        return self()  # site:Service.receiver",
  "",
  "    @staticmethod",
  "    def static(handler):",
  "        return handler()  # site:Service.static",
  "",
  "    @classmethod",
  "    def build(cls, handler):",
  "        return handler()  # site:Service.build",
  "",
  "",
  "class Task:",
  "    def __init__(self, work):",
  "        work()  # site:Task.__init__",
  "",
  "",
  "def register(fn):",
  "    fn()  # site:register",
  "    return fn",
  "",
  "",
  "@register",
  "def gamma():",
  "    return 3",
  "",
  "",
  "def callers():",
  "    run(alpha)",
  "    run(callback=beta)",
  "    run(Job)",
  "    run(Runner().go)",
  "    single(alpha)",
  "    nothing(lambda: 1)",
  "    nothing(make())",
  "    nothing(functools.partial(alpha))",
  "    nothing(1)",
  "    nothing(TABLE['k'])",
  "    rebound(alpha)",
  "    looped(alpha)",
  "    closed(alpha)",
  "    star(alpha)",
  "    keywords(fn=alpha)",
  "    spread(*[alpha])",
  "    spread(beta, *[])",
  "    spread_keywords(**{'fn': alpha})",
  "    via(handler)",
  "    keyword_only(fn=alpha)",
  "    positional_only(beta)",
  "    positional_only(fn=alpha)",
  "    Service().call(alpha)",
  "    Service.call(Service(), beta)",
  "    Service().receiver()",
  "    Service.static(alpha)",
  "    Service.build(beta)",
  "    Task(beta)",
);

/** Point 3: a parameter passed on, four steps reached, a fifth not, and a cycle. */
const CHAINS = lines(
  "from targets import alpha, beta",
  "",
  "",
  "def d0(f):",
  "    return f()  # site:d0",
  "",
  "",
  "def d1(f):",
  "    return d0(f)",
  "",
  "",
  "def d2(f):",
  "    return d1(f)",
  "",
  "",
  "def d3(f):",
  "    return d2(f)",
  "",
  "",
  "def d4(f):",
  "    return d3(f)",
  "",
  "",
  "def e0(f):",
  "    return f()  # site:e0",
  "",
  "",
  "def e1(f):",
  "    return e0(f)",
  "",
  "",
  "def e2(f):",
  "    return e1(f)",
  "",
  "",
  "def e3(f):",
  "    return e2(f)",
  "",
  "",
  "def e4(f):",
  "    return e3(f)",
  "",
  "",
  "def e5(f):",
  "    return e4(f)",
  "",
  "",
  "def ping(f, n):",
  "    f()  # site:ping",
  "    return pong(f, n)",
  "",
  "",
  "def pong(f, n):",
  "    return ping(f, n)",
  "",
  "",
  "def start():",
  "    d4(alpha)",
  "    e5(alpha)",
  "    d1(beta)",
  "    ping(beta, 1)",
);

const FILES: Record<string, string> = { "targets.py": TARGETS, "calls.py": CALLS, "chains.py": CHAINS };

/** The line of the call a marker comment is on. */
function siteLine(text: string, marker: string): number {
  const at = text.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`));
  if (at === -1) throw new Error(`no line marked # site:${marker}`);
  return at + 1;
}

type MayRow = { path: string; line: number; dst: string; candidates: number; rule: string };

async function typeBased(files: Record<string, string> = FILES) {
  write({ ".gitignore": ".code-graph/\n", ...files });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  const sha = git(project, "rev-parse", "HEAD");
  const db = openGraphDb(project, null);
  const stats = await buildLayer(db, project, sha, "b", { force: true, strategy: "type-based" });
  expect(stats.strategyNote).toBeNull();
  const rows = db
    .query(
      `SELECT s.path, m.line, d.qualified_name AS dst, m.candidates, m.rule
       FROM may_edges m JOIN symbols s ON s.id = m.src_id JOIN symbols d ON d.id = m.dst_id
       WHERE m.layer = 'b' ORDER BY s.path, m.line, d.qualified_name`,
    )
    .all() as MayRow[];
  return { db, rows };
}

function write(files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), text);
  }
}

/** The parameter rule's may edges of the call a marker names, as `target (candidates)`. */
function at(rows: MayRow[], file: string, marker: string): string[] {
  const line = siteLine(FILES[file]!, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === "parameter").map((r) => `${r.dst} (${r.candidates})`);
}

/** The call rows of the edges table on a line, its first row each: target and state. */
function callAt(db: Database, file: string, marker: string): { dst_id: number | null; call_state: string }[] {
  return db
    .query("SELECT e.dst_id, e.call_state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = 'b' AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL")
    .all(file, siteLine(FILES[file]!, marker)) as { dst_id: number | null; call_state: string }[];
}

describe("may edges to what callers pass for a called parameter, Python, type-based resolution", () => {
  test("by position and by keyword, a function, a class and a method each are candidates; what names no node of the repo gives nothing", async () => {
    const { db, rows } = await typeBased();
    // Points 1 and 2: alpha by position, beta by keyword, the class Job and the method Runner.go.
    expect(at(rows, "calls.py", "run")).toEqual(["Job (4)", "Runner.go (4)", "alpha (4)", "beta (4)"]);
    // Point 4: the lambda gives the named symbol around it, callers; a call's result, functools.partial(...), a literal and a subscript give nothing.
    expect(at(rows, "calls.py", "nothing")).toEqual(["callers (1)"]);
    // A variable that holds a function gives the function, as a call of it would.
    expect(at(rows, "calls.py", "via")).toEqual(["alpha (1)"]);
    // The default value counts as an argument.
    expect(at(rows, "calls.py", "defaulted")).toEqual(["beta (1)"]);
    // Every may edge of the fixture is the rule's: there is no override in it.
    expect(new Set(rows.map((r) => r.rule))).toEqual(new Set(["parameter"]));
    db.close();
  });

  test("a parameter bound again, *args, **kwargs and the receiver give none", async () => {
    const { db, rows } = await typeBased();
    for (const marker of ["rebound", "looped", "closed", "star", "keywords", "Service.receiver"]) expect([marker, at(rows, "calls.py", marker)]).toEqual([marker, []]);
    db.close();
  });

  test("a * or ** argument that could fill the parameter gives nothing from that site; keyword-only and positional-only parameters bind as Python binds them", async () => {
    const { db, rows } = await typeBased();
    // spread(*[alpha]) could fill fn; spread(beta, *[]) too, so neither gives anything.
    expect(at(rows, "calls.py", "spread")).toEqual([]);
    expect(at(rows, "calls.py", "spread_keywords")).toEqual([]);
    expect(at(rows, "calls.py", "keyword_only")).toEqual(["alpha (1)"]);
    // positional_only(fn=alpha) fills no positional-only parameter.
    expect(at(rows, "calls.py", "positional_only")).toEqual(["beta (1)"]);
    db.close();
  });

  test("a method's receiver is bound before the written arguments when it is called through an instance or as a classmethod, and not when called through its class", async () => {
    const { db, rows } = await typeBased();
    expect(at(rows, "calls.py", "Service.call")).toEqual(["alpha (2)", "beta (2)"]);
    expect(at(rows, "calls.py", "Service.static")).toEqual(["alpha (1)"]);
    expect(at(rows, "calls.py", "Service.build")).toEqual(["beta (1)"]);
    // A construction passes the new instance to __init__ first.
    expect(at(rows, "calls.py", "Task.__init__")).toEqual(["beta (1)"]);
    // A bare decorator passes the def below it.
    expect(at(rows, "calls.py", "register")).toEqual(["gamma (1)"]);
    db.close();
  });

  test("a parameter passed on is followed to its def's callers, four steps at most, and a cycle ends", async () => {
    const { db, rows } = await typeBased();
    // d0's f comes from d1 (1 step), d2, d3, d4 (4 steps), whose caller passes alpha; d1(beta) is 1 step.
    expect(at(rows, "chains.py", "d0")).toEqual(["alpha (2)", "beta (2)"]);
    // e0's f is passed on five times before e5's caller passes alpha: past the limit.
    expect(at(rows, "chains.py", "e0")).toEqual([]);
    // ping passes f to pong, which passes it back: the cycle ends, and ping's own caller gives beta.
    expect(at(rows, "chains.py", "ping")).toEqual(["beta (1)"]);
    db.close();
  });

  test("one candidate is may, 1 of 1 with no must edge, and the call stays unresolved", async () => {
    const { db, rows } = await typeBased();
    expect(at(rows, "calls.py", "single")).toEqual(["alpha (1)"]);
    expect(callAt(db, "calls.py", "single")).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    // Every call with a parameter may edge is one unresolved call with no must edge.
    const sites = db
      .query(
        `SELECT DISTINCT m.src_id, m.pos FROM may_edges m WHERE m.layer = 'b' AND m.rule = 'parameter'`,
      )
      .all() as { src_id: number; pos: number }[];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      const calls = db.query("SELECT dst_id, call_state FROM edges WHERE layer = 'b' AND src_id = ? AND pos = ?").all(site.src_id, site.pos);
      expect(calls).toEqual([{ dst_id: null, call_state: "unresolved" }]);
    }
    const card = lookupSymbol(db, "b", "single", "calls.py").cards[0]!;
    expect(card.mayCallees.map((r) => [r.qualifiedName, r.rule, r.label])).toEqual([["alpha", "parameter", "may, 1 of 1"]]);
    expect(card.callees.filter((c) => c.target?.qualifiedName === "alpha")).toEqual([]);
    db.close();
  });

  test("the edges, the counts of resolved, external and unresolved calls and the lookups' must answers are the same with and without the may edges", async () => {
    const { db } = await typeBased();
    const symbols = db.query("SELECT id, name, path FROM symbols WHERE layer = 'b' ORDER BY id").all() as { id: number; name: string; path: string }[];
    const mustOnly = ({ mayCallers: _callers, mayCallees: _callees, more: { mayCallers: _moreCallers, mayCallees: _moreCallees, ...more }, ...card }: SymbolCard) => ({ ...card, more });
    const snapshot = () => ({
      edges: db.query("SELECT src_id, dst_id, dst_name, kind, resolution, line, pos, hint, call_state, strategy FROM edges WHERE layer = 'b' ORDER BY rowid").all(),
      states: db.query("SELECT call_state, COUNT(*) AS n FROM edges WHERE layer = 'b' AND call_state IS NOT NULL GROUP BY call_state ORDER BY call_state").all(),
      counts: symbols.map((s) => callCounts(db, s.id)),
      cards: symbols.flatMap((s) => lookupSymbol(db, "b", s.name, s.path || undefined).cards).map(mustOnly),
    });
    expect((db.query("SELECT COUNT(*) AS n FROM may_edges WHERE layer = 'b'").get() as { n: number }).n).toBeGreaterThan(0);
    const withMay = snapshot();
    db.run("DELETE FROM may_edges");
    expect(snapshot()).toEqual(withMay);
    db.close();
  });
});

/** The parameter rule's may edges of the call a marker names in a fixture of its own, as `target (candidates)`. */
function atIn(rows: MayRow[], files: Record<string, string>, file: string, marker: string): string[] {
  const line = siteLine(files[file]!, marker);
  return rows.filter((r) => r.path === file && r.line === line && r.rule === "parameter").map((r) => `${r.dst} (${r.candidates})`);
}

/** A classmethod, a staticmethod and a classmethod used as a bare decorator, each called from its own file and from another. */
const RECEIVERS: Record<string, string> = {
  "recv.py": lines(
    "class R:",
    "    @classmethod",
    "    def from_call(cls, fn):",
    "        return fn()  # site:R.from_call",
    "",
    "    @staticmethod",
    "    def stat(fn):",
    "        return fn()  # site:R.stat",
    "",
    "    @classmethod",
    "    def deco(cls, fn):",
    "        fn()  # site:R.deco",
    "        return fn",
    "",
    "",
    "def local_top():",
    "    return 1",
    "",
    "",
    "def local_callers():",
    "    R.from_call(local_top)",
    "    R().stat(local_top)",
    "",
    "",
    "@R.deco",
    "def local_decorated():",
    "    return 2",
  ),
  "use.py": lines(
    "from recv import R",
    "",
    "",
    "def top():",
    "    return 1",
    "",
    "",
    "def callers():",
    "    R.from_call(top)",
    "    R().stat(top)",
    "",
    "",
    "@R.deco",
    "def decorated():",
    "    return 2",
  ),
};

/** A called instance whose must edge goes to `__call__`, a called construction, an instance as a bare decorator, and a value of no known class. */
const CALLED_INSTANCES: Record<string, string> = {
  "called.py": lines(
    "class Call:",
    "    def __call__(self, fn):",
    "        return fn()  # site:Call.__call__",
    "",
    "",
    "def one():",
    "    return 1",
    "",
    "",
    "def two():",
    "    return 2",
    "",
    "",
    "def four():",
    "    return 4",
    "",
    "",
    "def callers(unknown):",
    "    obj = Call()",
    "    obj(one)",
    "    Call()(two)",
    "    unknown(four)",
    "",
    "",
    "inst = Call()",
    "",
    "",
    "@inst",
    "def three():",
    "    return 3",
  ),
};

/** A parameter bound again after its call, before it, in a loop holding both, by a nested `nonlocal`, by `del`, and inside a lazy scope. */
const REBOUND_AFTER: Record<string, string> = {
  "rebound.py": lines(
    "def alpha():",
    "    return 1",
    "",
    "",
    "def beta():",
    "    return 2",
    "",
    "",
    "def wrap(f):",
    "    return f",
    "",
    "",
    "def after(value):",
    "    value = value()  # site:after",
    "    return value",
    "",
    "",
    "def before(cb):",
    "    cb = wrap(cb)",
    "    return cb()  # site:before",
    "",
    "",
    "def looping(p):",
    "    while True:",
    "        p()  # site:looping",
    "        p = beta",
    "",
    "",
    "def for_loop(p):",
    "    for _ in range(3):",
    "        p()  # site:for_loop",
    "        p = beta",
    "",
    "",
    "def for_after(p):",
    "    p()  # site:for_after",
    "    for p in (beta,):",
    "        pass",
    "",
    "",
    "def closed_after(p):",
    "    p()  # site:closed_after",
    "    def inner():",
    "        nonlocal p",
    "        p = beta",
    "    return inner",
    "",
    "",
    "def deleted(p):",
    "    p()  # site:deleted",
    "    del p",
    "",
    "",
    "def lazy(p):",
    "    later = lambda: p()  # site:lazy",
    "    p = beta",
    "    return later",
    "",
    "",
    "def eager(p):",
    "    out = [p() for _ in range(2)]  # site:eager",
    "    p = beta",
    "    return out",
    "",
    "",
    "def generator(p):",
    "    out = (p() for _ in range(2))  # site:generator",
    "    p = beta",
    "    return out",
    "",
    "",
    "def walrus(p):",
    "    return p(p := beta)  # site:walrus",
    "",
    "",
    "def target(g):",
    "    return g()  # site:target",
    "",
    "",
    "def relay(f):",
    "    target(f)",
    "    f = beta",
    "",
    "",
    "def callers():",
    "    after(alpha)",
    "    before(alpha)",
    "    looping(alpha)",
    "    for_loop(alpha)",
    "    for_after(alpha)",
    "    closed_after(alpha)",
    "    deleted(alpha)",
    "    lazy(alpha)",
    "    eager(alpha)",
    "    generator(alpha)",
    "    walrus(alpha)",
    "    relay(alpha)",
  ),
};

/** Arguments that are a lambda or a def nested in a function, in a function, a method, the def itself, and at a module's top. */
const NESTED_ARGUMENTS: Record<string, string> = {
  "nested.py": lines(
    "def apply(fn):",
    "    return fn()  # site:apply",
    "",
    "",
    "def outer():",
    "    def helper():",
    "        return 1",
    "    apply(helper)",
    "    apply(lambda: 2)",
    "",
    "",
    "class K:",
    "    def method(self):",
    "        apply(lambda: 3)",
    "",
    "",
    "def recursive(fn):",
    "    fn()  # site:recursive",
    "    recursive(lambda: 0)",
    "",
    "",
    "def top_only(fn):",
    "    return fn()  # site:top_only",
    "",
    "",
    "top_only(lambda: 4)",
  ),
};

describe("the parameter rule's receivers, called instances, later bindings and nested arguments, Python, type-based resolution", () => {
  test("a classmethod, a staticmethod and a classmethod as a bare decorator bind the same arguments from another file as from their own", async () => {
    const { db, rows } = await typeBased(RECEIVERS);
    expect(atIn(rows, RECEIVERS, "recv.py", "R.from_call")).toEqual(["local_top (2)", "top (2)"]);
    expect(atIn(rows, RECEIVERS, "recv.py", "R.stat")).toEqual(["local_top (2)", "top (2)"]);
    expect(atIn(rows, RECEIVERS, "recv.py", "R.deco")).toEqual(["decorated (2)", "local_decorated (2)"]);
    db.close();
  });

  test("a call of an instance whose must edge goes to __call__ binds its arguments after the receiver; a value of no known class gives nothing", async () => {
    const { db, rows } = await typeBased(CALLED_INSTANCES);
    // obj(one), Call()(two) and @inst over three; unknown(four) has no must edge to __call__.
    expect(atIn(rows, CALLED_INSTANCES, "called.py", "Call.__call__")).toEqual(["one (3)", "three (3)", "two (3)"]);
    db.close();
  });

  test("a parameter bound again only after its call, outside any loop holding both, keeps its candidates; bound before, in a shared loop, by nonlocal, by del or after a lazy call, it gives none", async () => {
    const { db, rows } = await typeBased(REBOUND_AFTER);
    const site = (marker: string) => [marker, atIn(rows, REBOUND_AFTER, "rebound.py", marker)];
    for (const marker of ["after", "for_after", "eager", "target"]) expect(site(marker)).toEqual([marker, ["alpha (1)"]]);
    for (const marker of ["before", "looping", "for_loop", "closed_after", "deleted", "lazy", "generator", "walrus"]) expect(site(marker)).toEqual([marker, []]);
    db.close();
  });

  test("an argument that is a lambda or a def nested in a function gives the named symbol around it, the call's own symbol included; one at a module's top gives nothing", async () => {
    const { db, rows } = await typeBased(NESTED_ARGUMENTS);
    expect(atIn(rows, NESTED_ARGUMENTS, "nested.py", "apply")).toEqual(["K.method (2)", "outer (2)"]);
    expect(atIn(rows, NESTED_ARGUMENTS, "nested.py", "recursive")).toEqual(["recursive (1)"]);
    expect(atIn(rows, NESTED_ARGUMENTS, "nested.py", "top_only")).toEqual([]);
    db.close();
  });
});
