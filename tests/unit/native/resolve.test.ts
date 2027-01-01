// The Rust resolver (docs/RUST_MIGRATION.md, "Step 2: the build, by name"): given candidates,
// references, import settings and exports, rust/resolve gives every reference the target and every
// call the state the deleted TypeScript `Resolver` of src/resolve.ts and src/import-config.ts gave.
// The TypeScript answers are frozen in tests/fixtures/expected/unit/native/resolve.json
// (tests/lib/frozen.ts). The cases: those of the unit tests that drove the resolver and the import
// settings (tests/unit/imports.test.ts, settings-reads.test.ts, minified.test.ts), a small repo per
// language's way of naming another file, nested functions, members and names with no proof, which
// stay unresolved, and this repo end to end at the commit the answers were frozen at. Each file is
// read by the language module the native `fileChoice` names. Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NODE_LABELS } from "../../../src/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { FROZEN_COMMIT, FROZEN_COMMIT_SKIP, frozenRepo } from "./frozen-commit.ts";
import { ensureNativeAddon, lines } from "./parity.ts";
import { LANGUAGE_CASES, SCOPE_CASES } from "./resolve-cases.ts";
import { addon, answersFor, type Candidate, type ExtractedEdge, nativeAnswers, planFiles, type Reference, type ResolveAnswer, type ResolveInput, resolveInput } from "./resolution.ts";

setDefaultTimeout(300_000);

/** The largest file the build parses, in bytes: MAX_PARSE_BYTES of the deleted src/build.ts. */
const MAX_PARSE_BYTES = 1_000_000;

const frozen = frozenAnswers(import.meta.path);

let scratch = "";

beforeAll(() => {
  ensureNativeAddon();
  scratch = mkdtempSync(path.join(tmpdir(), "resolve-"));
});

afterAll(() => {
  if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
});

/** Asserts the Rust resolver answers `input` as the TypeScript did, frozen under `name`, and returns the answer. */
function expectParity(name: string, input: ResolveInput): ResolveAnswer {
  const answer = nativeAnswers(input);
  frozen.expect(name, answer);
  return answer;
}

/** A resolver's input from hand-built candidates and references, every reference asked. */
const handBuilt = (candidates: Candidate[], references: Reference[], treeFiles: string[] = [], exports: ResolveInput["exports"] = []): ResolveInput => ({
  candidates,
  pending: references,
  configs: [],
  exports,
  treeFiles,
  references,
});

/** A repo's files as a map, in the order written. */
const repo = (files: Record<string, string>): Map<string, string> => new Map(Object.entries(files));

describe("the shared names and helpers", () => {
  test("the edge sets, short names and setting names are the TypeScript ones", () => {
    const sets = JSON.parse(addon().resolveEdgeSets()) as { proofOnly: string[] };
    frozen.expect("the edge sets", sets);
    expect(sets.proofOnly).toEqual(["reads_config", "reads_field", "writes_field", "references", "reads_file", "uses_type", "re_exports", "implements", "in_package", "imports_package"]);
    for (const [kind, name] of [
      ["method", "Box.open"],
      ["method", "a.b.Box.open"],
      ["function", "pkg.util.helper"],
      ["field", "Box.size"],
      ["method", "open"],
    ] as const) {
      frozen.expect(`shortName ${kind} ${name}`, addon().shortName(kind, name));
    }
    for (const key of [["db", "url"], ["a.b", "c"], ['say "hi"'], [""], []]) {
      frozen.expect(`settingName ${JSON.stringify(key)}`, addon().settingName(key));
    }
  });

  test("file candidates and config paths are the TypeScript ones", () => {
    for (const base of ["src/a", "src/a.js", "src/a.mjs", "src/a.jsx", "src/a.ts", "src/a.tsx", "src/a.json", "a.d.ts"]) {
      frozen.expect(`fileCandidates ${base}`, addon().fileCandidates(base));
    }
    const paths = ["package.json", "a/b/package.json", "tsconfig.json", "web/tsconfig.app.json", "jsconfig.base.json", "tsconfig..json", "tsconfig...json", "my-tsconfig.json", "tsconfig.jsonc", "package.json5", "a/tsconfig.json/x.ts"];
    const native = paths.map((p) => addon().isImportConfigPath(p));
    frozen.expect("isImportConfigPath", native);
    expect(native.filter(Boolean)).toHaveLength(6);
    expect(["go.mod", "a/go.mod", "go.mod.txt", "go.sum"].map((p) => addon().isImportConfigPath(p))).toEqual([true, true, false, false]);
  });

  test("relative and Python imports name the same files", () => {
    const files = ["src/a.ts", "src/b/index.ts", "src/c.js", "pkg/__init__.py", "pkg/util.py", "pkg/sub/__init__.py", "pkg/sub/deep.py", "src/lib/mod.py"];
    const ts: [string, string | null][] = [
      ["src/x.ts", "./a"],
      ["src/x.ts", "./a.js"],
      ["src/x.ts", "./b"],
      ["src/x.ts", "./c"],
      ["src/x.ts", "../src/a"],
      ["src/x.ts", "a"],
      ["src/x.ts", null],
      ["src/x.ts", "./missing"],
    ];
    const answers = ts.map(([from, spec]) => addon().resolveImport(from, spec, files));
    frozen.expect("resolveImport", answers);
    expect(answers.filter((a) => a !== null)).toHaveLength(5);
    const py: [string, string | null][] = [
      ["pkg/sub/deep.py", "..util"],
      ["pkg/sub/deep.py", "."],
      ["pkg/sub/deep.py", "...nowhere"],
      ["app.py", "pkg.util"],
      ["app.py", "pkg"],
      ["app.py", "lib.mod"],
      ["app.py", ""],
      ["app.py", null],
    ];
    const pyAnswers = py.map(([from, spec]) => addon().resolvePythonImport(from, spec, files));
    frozen.expect("resolvePythonImport", pyAnswers);
    expect(pyAnswers).toEqual(["pkg/util.py", "pkg/sub/__init__.py", null, "pkg/util.py", "pkg/__init__.py", "src/lib/mod.py", null, null]);
  });
});

describe("the cases of tests/unit/imports.test.ts", () => {
  // The repo of "every import of a file in the repo is resolved".
  const FIXTURE: Record<string, string> = {
    "package.json": JSON.stringify({ name: "shop", private: true, workspaces: ["packages/*", "apps/*"] }),
    "apps/web/tsconfig.base.json": `{
    // comments and trailing commas, as tsconfig files are written
    "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["./*"], "@ui": ["./components/ui/index.ts"], }, },
  }`,
    "apps/web/tsconfig.json": `{ "extends": "./tsconfig.base.json" }`,
    "apps/web/package.json": JSON.stringify({ name: "@shop/web" }),
    "apps/web/src/lib/money.ts": "export function cents(n: number) { return n * 100; }\n",
    "apps/web/src/components/ui/index.ts": "export function Button() { return 'b'; }\n",
    "apps/web/src/state/cart.ts": "export function cartTotal() { return 1; }\n",
    "apps/web/src/pages/checkout.ts": [
      'import { cents } from "@/lib/money";',
      'import { Button } from "@ui";',
      'import { cartTotal } from "state/cart";',
      'import { formatPrice } from "@shop/format";',
      'import { slug } from "@shop/format/slug";',
      'import React from "react";',
      'import { missing } from "@/lib/gone";',
      "export function checkout() { Button(); slug(); React.render(); return formatPrice(cents(cartTotal())); }",
      "",
    ].join("\n"),
    "packages/format/package.json": JSON.stringify({ name: "@shop/format", main: "dist/index.js", exports: { ".": { types: "./src/index.ts", default: "./dist/index.js" }, "./slug": "./src/slug.ts" } }),
    "packages/format/src/index.ts": "export function formatPrice(n: number) { return `$${n}`; }\n",
    "packages/format/src/slug.ts": "export function slug() { return 's'; }\n",
  };

  test("a paths alias, a baseUrl, a workspace package and its subpath resolve alike; the missing alias is the one unresolved import", () => {
    const input = resolveInput(repo(FIXTURE));
    const answer = expectParity("imports.test.ts: aliases, baseUrl and workspace packages", input);
    const to = (name: string) => answersFor(input, answer, "apps/web/src/pages/checkout.ts", name).find((a) => a.state !== null)?.to;
    expect(to("cents")).toBe("apps/web/src/lib/money.ts:cents");
    expect(to("Button")).toBe("apps/web/src/components/ui/index.ts:Button");
    expect(to("cartTotal")).toBe("apps/web/src/state/cart.ts:cartTotal");
    expect(to("formatPrice")).toBe("packages/format/src/index.ts:formatPrice");
    expect(to("slug")).toBe("packages/format/src/slug.ts:slug");
    expect(answersFor(input, answer, "apps/web/src/pages/checkout.ts", "render")).toEqual([{ to: null, state: "external" }]);
    expect(answer.unresolvedImports).toBe(1);
  });

  test("a tsconfig is parsed with its comments and trailing commas, and a broken one is skipped", () => {
    const texts = ['{ // a\n "a": "x//y", /* b */ "c": [1,], }', "{ nope", "[1, 2]", '{ "s": "a, }", "n": [1e21, 0.5, -0], "2": 1, "b": { "1": [], }, }', '{ "a": 1 /* open'];
    const native = texts.map((t) => addon().parseJsonc(t));
    frozen.expect("parseJsonc", native);
    expect(JSON.parse(native[0]!)).toEqual({ a: "x//y", c: [1] });
    expect(native[1]).toBeNull();
  });

  test("the nearest config above a file governs it, an alias it does not define is not followed, and two packages of one name are neither resolved", () => {
    const cases: { configs: [string, string][]; queries: { from: string; spec: string; files: string[] }[] }[] = [
      {
        configs: [
          ["web/tsconfig.json", '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }'],
          ["api/tsconfig.json", '{ "compilerOptions": { "baseUrl": "." } }'],
        ],
        queries: [
          { from: "web/src/b.ts", spec: "~/a", files: ["web/src/a.ts", "api/src/a.ts"] },
          { from: "api/src/b.ts", spec: "~/a", files: ["web/src/a.ts", "api/src/a.ts"] },
          { from: "api/src/b.ts", spec: "src/a", files: ["web/src/a.ts", "api/src/a.ts"] },
        ],
      },
      {
        configs: [
          ["a/package.json", '{ "name": "dup", "main": "index.ts" }'],
          ["b/package.json", '{ "name": "dup", "main": "index.ts" }'],
        ],
        queries: [{ from: "c/x.ts", spec: "dup", files: ["a/index.ts", "b/index.ts"] }],
      },
    ];
    const answers = cases.map(({ configs, queries }, i) => {
      const answer = JSON.parse(addon().importConfigResolve(JSON.stringify(configs), JSON.stringify(queries)));
      frozen.expect(`importConfigResolve, nearest config case ${i}`, answer);
      return answer;
    });
    expect(answers).toEqual([
      [
        { file: "web/src/a.ts", local: true },
        { file: null, local: false },
        { file: "api/src/a.ts", local: true },
      ],
      [{ file: null, local: false }],
    ]);
  });

  test("extends chains, a jsconfig beside a tsconfig, exact and longest-prefix paths, and package exports", () => {
    const configs: [string, string][] = [
      ["tsconfig.base.json", '{ "compilerOptions": { "baseUrl": "src", "paths": { "@x/*": ["x/*"] } } }'],
      ["tsconfig.json", '{ "extends": ["./tsconfig.base"], "compilerOptions": { "paths": { "@x/*": ["x/*"], "@x/deep/*": ["deep/*"], "exact": ["x/one.ts"], "1": ["x/one.ts"] } } }'],
      ["jsconfig.json", '{ "compilerOptions": { "baseUrl": "nowhere" } }'],
      ["loop/tsconfig.json", '{ "extends": "./tsconfig.json", "compilerOptions": { "baseUrl": "." } }'],
      ["libs/pkg/package.json", '{ "name": "@scope/pkg", "exports": { "import": "./esm/index.js", "default": "./index.ts" } }'],
      ["libs/sub/package.json", '{ "name": "sub", "exports": { ".": ["./main.ts"], "./util": { "source": "./src/util.ts" }, "./*": "./x/*" } }'],
      ["libs/plain/package.json", '{ "name": "plain" }'],
    ];
    const files = ["src/x/one.ts", "src/deep/two.ts", "src/x/deep/three.ts", "loop/a.ts", "libs/pkg/index.ts", "libs/sub/main.ts", "libs/sub/src/util.ts", "libs/sub/other.ts", "libs/plain/index.js"];
    const specs = ["@x/one", "@x/deep/two", "@x/deep/three", "exact", "1", "x/one", "@scope/pkg", "@scope/pkg/index", "sub", "sub/util", "sub/other", "plain", "react", "@scope"];
    const queries = [...specs.map((spec) => ({ from: "src/app.ts", spec, files })), { from: "loop/b.ts", spec: "a", files }];
    const answers = JSON.parse(addon().importConfigResolve(JSON.stringify(configs), JSON.stringify(queries)));
    frozen.expect("importConfigResolve, extends chains and package exports", answers);
    expect(answers.filter((a: { file: string | null }) => a.file !== null).length).toBeGreaterThanOrEqual(10);
  });
});

describe("the cases of tests/unit/settings-reads.test.ts", () => {
  const candidates: Candidate[] = [
    { id: 0, path: "app/conf.yaml", kind: NODE_LABELS.file, qualified_name: "app/conf.yaml" },
    { id: 1, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "db", parent: 0 },
    { id: 2, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "db.url", parent: 1 },
    { id: 3, path: "app/run.any", kind: NODE_LABELS.file, qualified_name: "app/run.any" },
    { id: 4, path: "app/other.any", kind: NODE_LABELS.file, qualified_name: "app/other.any" },
    { id: 5, path: "app/conf.yaml", kind: NODE_LABELS.setting, qualified_name: "start", parent: 0 },
  ];
  /** The edge the deleted TypeScript Collector's settingRead wrote for a read of `key` in `file`, frozen. */
  const read = (key: string[], file = "./conf.yaml"): ExtractedEdge => frozen.value<ExtractedEdge>(`the Collector's settingRead edge of ${JSON.stringify(key)} in ${file}`);

  test("a read resolves to its key or the deepest leading part that is one; a setting is never a call's target", () => {
    const edges = [
      read(["db", "url"]),
      read(["db"]),
      read(["db", "url", "host", "x"]),
      read(["cache", "db"]),
      read(["db"], "./other.any"),
      read(["db"], "./missing.yaml"),
      read([]),
    ];
    const references: Reference[] = [
      ...edges.map((edge) => ({ from: "app/run.any", edge })),
      { from: "app/conf.yaml", edge: { src: 0, kind: "calls", dst_name: "start", line: 1, hint: null, call: 1, pos: 0, external: { kind: "builtin", name: "start" } } },
    ];
    const answer = expectParity("settings-reads.test.ts: reads and a builtin call", handBuilt(candidates, references));
    expect(answer.answers).toEqual([
      { target: { dst: 2, how: "exact" }, state: null },
      { target: { dst: 1, how: "exact" }, state: null },
      { target: { dst: 2, how: "exact" }, state: null },
      { target: null, state: null },
      { target: null, state: null },
      { target: null, state: null },
      { target: null, state: null },
      // No file declares `start` at its top level, so the builtin is external.
      { target: null, state: "external" },
    ]);
  });
});

describe("the cases of tests/unit/minified.test.ts", () => {
  test("the commit's whole file list moves only the unresolved-import count, never an edge's target", () => {
    const candidates: Candidate[] = [
      { id: 0, path: "app/main.ts", kind: NODE_LABELS.file, qualified_name: "app/main.ts" },
      { id: 1, path: "app/main.ts", kind: NODE_LABELS.function, qualified_name: "main", parent: 0 },
      { id: 2, path: "app/util.ts", kind: NODE_LABELS.file, qualified_name: "app/util.ts" },
      { id: 3, path: "app/util.ts", kind: NODE_LABELS.function, qualified_name: "helper", parent: 2 },
    ];
    const edges: ExtractedEdge[] = [
      { src: 0, kind: "imports", dst_name: "helper", line: 1, hint: "./util" },
      { src: 0, kind: "imports", dst_name: "facet1", line: 2, hint: "./bundle.js" },
      { src: 0, kind: "imports", dst_name: "panel", line: 3, hint: "./report.css" },
      { src: 0, kind: "imports", dst_name: "gone", line: 4, hint: "./missing" },
      { src: 1, kind: "calls", dst_name: "helper", line: 5, hint: null, call: 1, pos: 0 },
      { src: 1, kind: "calls", dst_name: "facet1", line: 6, hint: null, call: 1, pos: 0 },
      { src: 1, kind: "calls", dst_name: "gone", line: 7, hint: null, call: 1, pos: 0 },
    ];
    const references = edges.map((edge) => ({ from: "app/main.ts", edge }));
    const exports: ResolveInput["exports"] = [["app/util.ts", [{ kind: "name", name: "helper", original: "helper", source: null }]]];
    const nodesOnly = expectParity("minified.test.ts: the nodes alone", handBuilt(candidates, references, [], exports));
    const withTree = expectParity("minified.test.ts: with the commit's file list", handBuilt(candidates, references, ["app/main.ts", "app/util.ts", "app/bundle.js", "app/report.css", "vendor/x.js"], exports));
    expect(nodesOnly.unresolvedImports).toBe(3);
    expect(withTree.unresolvedImports).toBe(1);
    expect(withTree.answers).toEqual(nodesOnly.answers);
    expect(withTree.answers.map((a) => a.target)).toEqual([{ dst: 3, how: "exact" }, null, null, null, { dst: 3, how: "exact" }, null, null]);
  });
});

describe("one small repo per language", () => {
  // What each case must show resolved, as `from -> name: path:qualified_name`.
  const EXPECTED: Record<string, [string, string, string | null][]> = {
    "Python imports and relative imports": [
      ["pkg/sub/deep.py", "helper", "pkg/util.py:helper"],
      ["pkg/sub/deep.py", "sibling", "pkg/sub/sibling.py:pkg/sub/sibling.py"],
      ["app.py", "Base", "pkg/util.py:Base"],
      ["app.py", "run", "pkg/util.py:Base.run"],
      ["app.py", "helper", "pkg/util.py:helper"],
    ],
    "TypeScript path aliases and index files": [
      ["src/app.ts", "Wallet", "src/lib/money.ts:Wallet"],
      ["src/app.ts", "widget", "src/widgets/index.ts:widget"],
      ["src/app.ts", "more", "src/widgets/more.ts:more"],
      ["src/app.ts", "hammer", "src/widgets/tools.ts:hammer"],
      ["src/app.ts", "toCents", "src/lib/money.ts:cents"],
      ["src/app.ts", "pay", "src/lib/money.ts:Wallet.pay"],
      ["src/app.ts", "gone", null],
    ],
    "Go packages": [
      ["main.go", "helper", "main.go:helper"],
      ["main.go", "Cents", "money/money.go:Cents"],
      ["money/money.go", "Cents", "money/money.go:Cents"],
    ],
    "Java packages": [["src/com/shop/App.java", "helper", null]],
    "Rust use and mod": [
      ["src/lib.rs", "cents", "src/money.rs:cents"],
      ["src/lib.rs", "helper", "src/util.rs:helper"],
      ["src/lib.rs", "new", null],
    ],
    "C and C++ includes": [["src/main.c", "cents", null]],
    "bash source": [
      ["bin/run.sh", "common.sh", "lib/common.sh:lib/common.sh"],
      ["bin/run.sh", "log", "lib/common.sh:log"],
      ["bin/run.sh", "other.sh", "bin/other.sh:bin/other.sh"],
      ["bin/run.sh", "main", "bin/run.sh:main"],
    ],
  };

  for (const { name, files } of LANGUAGE_CASES) {
    test(name, () => {
      const input = resolveInput(repo(files));
      const answer = expectParity(`language case ${name}`, input);
      expect(input.references.length).toBeGreaterThan(0);
      for (const [from, ref, to] of EXPECTED[name]!) {
        const found = answersFor(input, answer, from, ref).map((a) => a.to);
        expect(found).toContain(to);
      }
    });
  }

  test("every language case has its expectations", () => {
    expect(LANGUAGE_CASES.map((c) => c.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });
});

describe("nested functions, members and names with no proof", () => {
  const [{ files }] = SCOPE_CASES as [(typeof SCOPE_CASES)[number]];
  const input = resolveInput(repo(files));

  test("a nested function is named from inside its parent only, the innermost first", () => {
    const answer = expectParity("the scope case", input);
    const inner = answersFor(input, answer, "src/a.ts", "inner");
    // Two bound calls inside `outer` and `other`, one bare call in `after` that no proof reaches.
    expect(inner.filter((a) => a.to === "src/a.ts:inner")).toHaveLength(2);
    expect(inner).toContainEqual({ to: null, state: "unresolved" });
    expect(answersFor(input, answer, "py/mod.py", "inner")).toEqual([
      { to: "py/mod.py:inner", state: "resolved" },
      { to: null, state: "unresolved" },
    ]);
    const nested = input.candidates.filter((c) => c.reach === "nested" && c.within !== undefined);
    expect(nested.length).toBeGreaterThanOrEqual(3);
  });

  test("a member is reached through its object's class alone, never by a bare name", () => {
    const answer = expectParity("the scope case", input);
    expect(input.candidates.some((c) => c.reach === "member")).toBe(true);
    expect(answersFor(input, answer, "src/a.ts", "member")).toEqual([
      { to: null, state: "unresolved" },
      { to: null, state: "unresolved" },
      // What the object literal writes under the name is asked of the compiler alone: by name it has no target, and no call state.
      { to: null, state: null },
    ]);
    expect(answersFor(input, answer, "src/a.ts", "close")).toEqual([{ to: "src/a.ts:Box.close", state: "resolved" }]);
    expect(answersFor(input, answer, "py/mod.py", "size")).toEqual([{ to: "py/mod.py:Box.size", state: null }]);
  });

  test("a bare name that matches a symbol of another file stays unresolved", () => {
    const answer = expectParity("the scope case", input);
    // `elsewhere` and `member` are defined in src/b.ts and `elsewhere` and `inner` in py/other.py, but nothing imports them.
    expect(input.candidates.some((c) => c.path === "src/b.ts" && c.qualified_name === "elsewhere")).toBe(true);
    expect(answersFor(input, answer, "src/a.ts", "elsewhere")).toEqual([{ to: null, state: "unresolved" }]);
    expect(answersFor(input, answer, "py/mod.py", "elsewhere")).toEqual([{ to: null, state: "unresolved" }]);
  });

  test("two declarations of one name, or data bound twice, prove neither", () => {
    const twice = resolveInput(
      repo({
        "dup.py": lines("if given:", "    def f():", "        return 1", "else:", "    def f():", "        return 2", "", "def g():", "    return f()"),
        "data.py": lines("from other import value", "value = 1", "", "def h():", "    return value()"),
        "other.py": lines("def value():", "    return 2"),
      }),
    );
    const answer = expectParity("two declarations of one name, or data bound twice", twice);
    expect(answersFor(twice, answer, "dup.py", "f")).toEqual([{ to: null, state: "unresolved" }]);
    expect(answersFor(twice, answer, "data.py", "value").filter((a) => a.state !== null)).toEqual([{ to: null, state: "unresolved" }]);
  });
});

describe("this repo end to end", () => {
  if (FROZEN_COMMIT_SKIP) console.warn(`skipped: this repo end to end in resolve.test.ts: ${FROZEN_COMMIT_SKIP}`);
  test.skipIf(FROZEN_COMMIT_SKIP !== null)("every reference of every file of the frozen commit the Rust build extracts resolves as the TypeScript did", () => {
    const tree = path.join(scratch, "this-repo");
    const archive = spawnSync("sh", ["-c", `mkdir -p "${tree}" && git archive ${FROZEN_COMMIT} | tar -x -C "${tree}"`], { cwd: frozenRepo(), encoding: "utf8" });
    if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr}`);
    const choice = JSON.parse(addon().fileChoice(frozenRepo(), FROZEN_COMMIT)) as { files: { path: string; size: number; module: string | null }[] };
    const files = new Map<string, string>();
    const modules = new Map<string, string | null>();
    for (const file of choice.files) {
      if (file.size > MAX_PARSE_BYTES) continue;
      files.set(file.path, readFileSync(path.join(tree, file.path), "utf8"));
      modules.set(file.path, file.module);
    }
    const input = resolveInput(files, planFiles(files, modules));
    const answer = nativeAnswers(input);
    const counts = {
      files: files.size,
      references: input.references.length,
      resolved: answer.answers.filter((a) => a.target !== null).length,
      external: answer.answers.filter((a) => a.state === "external").length,
      unresolvedImports: answer.unresolvedImports,
    };
    // Counts first, readable; then every answer, as a digest.
    frozen.expect("this repo at the frozen commit: counts", counts);
    frozen.expect("this repo at the frozen commit: answers", answer);
    expect(counts.references).toBeGreaterThan(10_000);
    expect(counts.resolved).toBeGreaterThan(1_000);
    expect(counts.external).toBeGreaterThan(0);
  });
});
