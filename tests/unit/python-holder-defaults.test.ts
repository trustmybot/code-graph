// A call in Python through a holder whose default names a function of the repo: a parameter, an
// attribute `__init__` sets, a class attribute or a dataclass field (CODE_GRAPH.md, "The default of a
// holder is read in name-based resolution too"). The call stays unresolved, since the holder can be
// given another value, and gets a may edge to that function. Each line marked `# site:<name>` is the
// call a test names. The same rule in TypeScript: typescript/holder-defaults.test.ts.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const LAYER = "base";
const HOLDERS = "app/holders.py";

const FILES: Record<string, string> = {
  "app/__init__.py": "",
  "app/clocks.py": lines("def alpha():", "    return 1", "", "def beta():", "    return 2", "", "LIMIT = 3"),
  [HOLDERS]: lines(
    "import dataclasses",
    "from dataclasses import dataclass, field",
    "from typing import Callable",
    "",
    "from app import clocks",
    "from app.clocks import LIMIT, alpha, beta as renamed",
    "",
    "def own():",
    "    return 3",
    "",
    "def parameter(job, clock=alpha):",
    "    clock()  # site:parameter",
    "    return [clock() for _ in job]  # site:comprehension",
    "",
    "def typed(clock: Callable = renamed):",
    "    def inner():",
    "        clock()  # site:closure",
    "    return inner",
    "",
    "def keyword_only(job, *, clock=own):",
    "    clock()  # site:keywordOnly",
    "",
    "def through_module(clock=clocks.alpha):",
    "    clock()  # site:module",
    "",
    "def outer():",
    "    def nested():",
    "        return 4",
    "    def run(clock=nested):",
    "        clock()  # site:nested",
    "    return run",
    "",
    "class Client:",
    "    shared = staticmethod(alpha)",
    "    plain = own",
    "    replaced = own",
    "    emptied = own",
    "",
    "    def __init__(self, clock=alpha, *, tick: Callable = renamed, bare=None, given):",
    "        self.clock = clock",
    "        self.tick: Callable = tick",
    "        self.direct = own",
    "        self.replaced = alpha",
    "        self.emptied = given",
    "        self.bare = bare",
    "        self.made = make()",
    "        self.inline = lambda: alpha()",
    "        self.either = alpha",
    "        self.either = renamed",
    "",
    "    def send(self):",
    "        self.clock()  # site:attribute",
    "        self.tick()  # site:typedAttribute",
    "        self.direct()  # site:direct",
    "        self.shared()  # site:staticAttribute",
    "        self.plain()  # site:classAttribute",
    "        self.replaced()  # site:replaced",
    "        self.emptied()  # site:emptied",
    "        self.bare()  # site:bareAttribute",
    "        self.made()  # site:madeAttribute",
    "        self.inline()  # site:lambdaAttribute",
    "        self.either()  # site:storedTwice",
    "",
    "    @classmethod",
    "    def all(cls):",
    "        cls.shared()  # site:onClass",
    "        cls.direct()  # site:instanceOnClass",
    "",
    "    def other(self, client):",
    "        client.clock()  # site:otherObject",
    "",
    "@dataclass",
    "class Job:",
    "    clock: Callable = alpha",
    "    tick: Callable = field(default=renamed, repr=False)",
    "    dotted: Callable = dataclasses.field(default=own)",
    "    built: Callable = field(default_factory=alpha)",
    "    count: int = LIMIT",
    "",
    "    def run(self):",
    "        self.clock()  # site:dataclass",
    "        self.tick()  # site:field",
    "        self.dotted()  # site:dottedField",
    "        self.built()  # site:factory",
    "        self.count()  # site:dataAttribute",
    "",
    "def make():",
    "    return own",
    "",
    "def none(clock=None):",
    "    clock()  # site:none",
    "",
    "def inline(clock=lambda: alpha()):",
    "    clock()  # site:lambda",
    "",
    "def result(clock=make()):",
    "    clock()  # site:callResult",
    "",
    "def data(clock=LIMIT):",
    "    clock()  # site:data",
    "",
    "def unknown(clock=missing):",
    "    clock()  # site:unknown",
    "",
    "def undefaulted(clock: Callable):",
    "    clock()  # site:noDefault",
    "",
    "def rebound(clock=alpha):",
    "    clock = renamed",
    "    clock()  # site:rebound",
    "",
    "def rebound_inside(clock=alpha):",
    "    def swap():",
    "        nonlocal clock",
    "        clock = renamed",
    "    swap()",
    "    clock()  # site:nonlocal",
    "",
    "def shadowed(clock=alpha):",
    "    return lambda clock: clock()  # site:shadowed",
    "",
    "def of_parameter(alpha, step=own):",
    "    def run(clock=alpha):",
    "        clock()  # site:ofParameter",
    "    return run",
  ),
};

let project: string;
let db: Database;

beforeAll(async () => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-holders-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "holders");
  db = openGraphDb(project, null);
  await buildLayer(db, project, sha, LAYER, { force: true, strategy: "name-based" });
}, 120_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const siteLine = (marker: string): number => {
  const at = FILES[HOLDERS]!.split("\n").findIndex((l) => l.endsWith(`# site:${marker}`));
  if (at < 0) throw new Error(`no line of ${HOLDERS} is marked site:${marker}`);
  return at + 1;
};

/** The may edges of the calls on a marked line, each as `<rule> <target> (<candidates>)`. */
const mayAt = (marker: string): string[] =>
  (
    db
      .query("SELECT e.rule, d.qualified_name AS name, e.candidates FROM may_edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND s.path = ? AND e.line = ? ORDER BY name")
      .all(LAYER, HOLDERS, siteLine(marker)) as { rule: string; name: string; candidates: number }[]
  ).map((r) => `${r.rule} ${r.name} (${r.candidates})`);

/** The states of the calls on a marked line. */
const statesAt = (marker: string): string[] =>
  (
    db
      .query("SELECT e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND s.path = ? AND e.line = ? AND e.call_state IS NOT NULL")
      .all(LAYER, HOLDERS, siteLine(marker)) as { state: string }[]
  ).map((r) => r.state);

describe("a call through a holder whose default names a function: a may edge to it, and the call stays unresolved", () => {
  const given: [marker: string, expected: string][] = [
    ["parameter", "parameter alpha (1)"],
    ["comprehension", "parameter alpha (1)"],
    ["closure", "parameter beta (1)"],
    ["keywordOnly", "parameter own (1)"],
    ["module", "parameter alpha (1)"],
    ["nested", "parameter nested (1)"],
    ["attribute", "member alpha (1)"],
    ["typedAttribute", "member beta (1)"],
    ["direct", "member own (1)"],
    ["staticAttribute", "member alpha (1)"],
    ["classAttribute", "member own (1)"],
    ["replaced", "member alpha (1)"],
    ["onClass", "member alpha (1)"],
    ["dataclass", "member alpha (1)"],
    ["field", "member beta (1)"],
    ["dottedField", "member own (1)"],
  ];
  for (const [marker, expected] of given) {
    test(marker, () => {
      expect(mayAt(marker)).toEqual([expected]);
      expect(statesAt(marker)).toEqual(["unresolved"]);
    });
  }

  test("the function's card lists the calling functions among its possible callers", () => {
    const card = lookupSymbol(db, LAYER, "alpha", "app/clocks.py").cards[0]!;
    const callers = card.possibleCallers.map((r) => [r.qualifiedName, r.label]);
    expect(callers).toContainEqual(["parameter", "possible, 1 of 1"]);
    expect(callers).toContainEqual(["Client.send", "possible, 1 of 1"]);
    expect(callers).toContainEqual(["Job.run", "possible, 1 of 1"]);
  });
});

describe("a call through any other holder: no may edge", () => {
  const none = [
    // A default that is None, a lambda, a call's result, data, a name of nothing, and no default.
    ...["none", "lambda", "callResult", "data", "unknown", "noDefault"],
    ...["bareAttribute", "lambdaAttribute", "madeAttribute", "factory", "dataAttribute"],
    // Given another value, hidden by a nearer name, or a parameter as the default.
    ...["rebound", "nonlocal", "shadowed", "ofParameter", "emptied", "storedTwice"],
    // An instance's attribute read on the class, and one read on another object.
    ...["instanceOnClass", "otherObject"],
  ];
  for (const marker of none) {
    test(marker, () => {
      expect(statesAt(marker)).toEqual(["unresolved"]);
      expect(mayAt(marker)).toEqual([]);
    });
  }
});
