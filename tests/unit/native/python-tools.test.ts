// Python's Rust adapter on Pyrefly (rust/tools/src/pyrefly.rs; docs/RUST_MIGRATION.md, "Step 3: the
// build, by type"): Pyrefly's batch export, `pyrefly check --report-pysa`, answers each call the
// built-in parser found. There is no TypeScript twin to compare with: each expected answer is
// written by hand from Pyrefly's own output. The cases: functions across modules; methods on self
// and on typed receivers; inheritance with overrides, as may edges; constructions (`__init__`,
// `__new__`, a dataclass); a decorator that keeps the signature; a call into the standard library,
// into an installed package and into a missing one; a type error; an untyped receiver; a pytest
// fixture, the documented gap; a run with no Pyrefly on the PATH; and the recall gate on the 11
// Python runtime keys, which runs when the pinned repos and their runtime keys are present. Every
// answer is Pyrefly's own, run with a real `pyrefly`: these tests fail, never skip, without one.
// Each test asserts its case is present.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { isToolNode } from "../../../src/build.ts";
import { extractFile, type SourceLanguage } from "../../../src/extract.ts";
import type { LanguageTool, ToolAnswer, ToolCall, ToolNode } from "../../../src/languages/contract.ts";
import { languageNamed } from "../../../src/languages/registry.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import type { CopyPlaces } from "../../../src/tooling/tool-copy.ts";
import { type PinnedRepo, pinnedRepo, PINNED_DATASETTE, PINNED_FLASK, PINNED_HTTPX, PINNED_REQUESTS, PINNED_RICH } from "../../lib/pinned-repo.ts";
import { languageTexts, withGraph } from "../../benchmark/graph.ts";
import { scoreRuntime } from "../../benchmark/python.ts";
import { readRuntime } from "../../benchmark/python_runtime.ts";
import { ensureNativeAddon, lines } from "./parity.ts";

setDefaultTimeout(300_000);

/** Pyrefly's exports of the addon, and the tool layer's this file reads. */
type PyreflyAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  pyreflySupported(report: string): boolean;
  pyreflyAnswer(input: string, program: string): string;
  pyreflyBuiltWith(repoDir: string, places: string[], program: string): string;
};

const addon = (): PyreflyAddon => createRequire(import.meta.url)(nativeAddonPath()) as PyreflyAddon;

/** Pyrefly, named as the addon names it. */
const PYREFLY_TOOL = JSON.stringify({ tool: "Pyrefly" });

/**
 * The real `pyrefly`: the one on PATH when it runs, else Homebrew's or a user install's. None found
 * fails the test: Python's adapter is never tested without Pyrefly.
 */
const realPyrefly: string = (() => {
  const runs = (program: string): boolean => spawnSync(program, ["--version"], { encoding: "utf8" }).status === 0;
  for (const candidate of ["pyrefly", "/opt/homebrew/bin/pyrefly", "/usr/local/bin/pyrefly", path.join(process.env.HOME ?? "", ".local", "bin", "pyrefly")]) {
    if (!runs(candidate)) continue;
    if (candidate !== "pyrefly") return candidate;
    return spawnSync("sh", ["-c", "command -v pyrefly"], { encoding: "utf8" }).stdout.trim();
  }
  return "";
})();

/** The real `pyrefly`, or a failure naming the missing Pyrefly. */
function pyrefly(): string {
  if (realPyrefly === "") throw new Error("no Pyrefly found: `pyrefly --version` fails on PATH and in Homebrew's and a user install's folders; these tests need a real Pyrefly");
  return realPyrefly;
}

let parsers: Parsers;
let scratch: string;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["python"]);
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-pyrefly-")));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type PythonInput = { files: [string, string][]; reads: Record<string, string>; nodes: ToolNode[]; calls: ToolCall[] };
type Answer = { answers: ToolAnswer[]; readFrom: string[] };
type Result = { answers: ToolAnswer[]; readFrom: string[]; input: PythonInput };

/** What the build hands Pyrefly for the repo: each Python file's text, every file to read, the graph's nodes and calls (toolEdges in src/build.ts). */
function toolInput(repo: Record<string, string>): PythonInput {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  const files: [string, string][] = [];
  for (const [file, text] of Object.entries(repo)) {
    if (!file.endsWith(".py")) continue;
    files.push([file, text]);
    const { symbols, edges } = extractFile(parsers, file, "python", text);
    for (const s of symbols) if (isToolNode(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name });
  }
  return { files, reads: repo, nodes, calls };
}

/** Pyrefly's answers for the repo's calls, run with the real Pyrefly. */
function answered(repo: Record<string, string>): Result {
  const input = toolInput(repo);
  expect(input.calls.length).toBeGreaterThan(0);
  const out = JSON.parse(addon().pyreflyAnswer(JSON.stringify(input), pyrefly())) as Answer | { unavailable: string };
  if ("unavailable" in out) throw new Error(out.unavailable);
  expect(out.answers).toHaveLength(input.calls.length);
  return { ...out, input };
}

/** Every answer of the calls of `name`, written in `file` when given, in the order they are written. */
const answersFor = (result: Result, name: string, file?: string): ToolAnswer[] =>
  result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [result.answers[i]!] : []));

/** The answer for the one call of `name`, written in `file` when given. */
function answerFor(result: Result, name: string, file?: string): ToolAnswer {
  const all = answersFor(result, name, file);
  if (all.length !== 1) throw new Error(`${all.length} calls of ${name}`);
  return all[0]!;
}

/** A node by its own name and first line, as `name@line`, for reading an answer. */
const nodeOf = (result: Result, index: number): string => {
  const n = result.input.nodes[index]!;
  return `${n.path}:${n.name}@${n.start}`;
};

/** An answer with each node written as `file:name@line`. */
const read = (result: Result, answer: ToolAnswer): unknown => JSON.parse(JSON.stringify(answer, (key, value) => (key === "nodes" ? (value as number[]).map((n) => nodeOf(result, n)) : value)));

/** The fixture: a package of the repo, an installed package in a site-packages folder the repo's pyrefly.toml names, and a pytest test. */
function shapesRepo(site: string): Record<string, string> {
  return {
    "pyrefly.toml": `site-package-path = [${JSON.stringify(site)}]\n`,
    "app/__init__.py": "",
    "app/util.py": lines("def helper(x: int) -> int:", "    return x"),
    "app/shapes.py": lines(
      "import dataclasses",
      "import os",
      "from typing import Callable, TypeVar",
      "",
      "import extpkg",
      "import missingpkg",
      "",
      "from app.util import helper",
      "",
      'F = TypeVar("F", bound=Callable[..., object])',
      "",
      "",
      "def keep(f: F) -> F:",
      "    return f",
      "",
      "",
      "class Base:",
      "    def run(self) -> int:",
      "        return self.step()",
      "",
      "    def step(self) -> int:",
      "        return 1",
      "",
      "",
      "class Child(Base):",
      "    def step(self) -> int:",
      "        return 2",
      "",
      "",
      "@dataclasses.dataclass",
      "class Point:",
      "    x: int",
      "",
      "",
      "class Made:",
      '    def __new__(cls) -> "Made":',
      "        return object.__new__(cls)",
      "",
      "",
      "class Plain:",
      "    def __init__(self, n: int) -> None:",
      "        self.n = n",
      "",
      "",
      "@keep",
      "def kept(y: int) -> int:",
      "    return y",
      "",
      "",
      "def use(b: Base, c: Child, u) -> None:",
      "    helper(1)",
      "    b.step()",
      "    c.step()",
      "    Point(1)",
      "    Made()",
      "    Plain(2)",
      "    kept(3)",
      '    os.path.join("a", "b")',
      "    extpkg.ext(1)",
      "    missingpkg.go()",
      "    u.anything()",
      "    count: int = 1",
      "    count()",
    ),
    "tests/test_fixture.py": lines("import pytest", "", "", "@pytest.fixture", "def maker():", "    return lambda: 1", "", "", "def test_it(maker):", "    maker()"),
  };
}

describe("Pyrefly answers each call shape", () => {
  let result: Result;
  let site: string;
  beforeAll(() => {
    site = path.join(scratch, "site");
    mkdirSync(path.join(site, "extpkg"), { recursive: true });
    mkdirSync(path.join(site, "extpkg-1.0.dist-info"), { recursive: true });
    writeFileSync(path.join(site, "extpkg", "__init__.py"), lines("def ext(x: int) -> int:", "    return x"));
    writeFileSync(path.join(site, "extpkg-1.0.dist-info", "METADATA"), lines("Metadata-Version: 2.1", "Name: extpkg", "Version: 1.0"));
    result = answered(shapesRepo(site));
  });

  test("a function across modules is its def in the other module", () => {
    expect(read(result, answerFor(result, "helper"))).toEqual({ nodes: ["app/util.py:helper@1"] });
  });

  test("a method on self and on a typed receiver is the method, with a may edge to each override below the receiver's class", () => {
    const [onSelf, onBase, onChild] = answersFor(result, "step").map((a) => read(result, a));
    expect(onSelf).toEqual({ nodes: ["app/shapes.py:step@21"], may: [{ rule: "override", nodes: ["app/shapes.py:step@26"] }] });
    expect(onBase).toEqual({ nodes: ["app/shapes.py:step@21"], may: [{ rule: "override", nodes: ["app/shapes.py:step@26"] }] });
    // Child has no subclass: its own step, and no may edge.
    expect(onChild).toEqual({ nodes: ["app/shapes.py:step@26"] });
  });

  test("a construction is the class, then the __init__ or __new__ written in the repo it runs; a dataclass, whose __init__ Pyrefly makes, is external", () => {
    expect(answerFor(result, "Point")).toEqual({ state: "external" });
    expect(read(result, answerFor(result, "Made"))).toEqual({ nodes: ["app/shapes.py:Made@35", "app/shapes.py:__new__@36"] });
    expect(read(result, answerFor(result, "Plain"))).toEqual({ nodes: ["app/shapes.py:Plain@40", "app/shapes.py:__init__@41"] });
  });

  test("a decorator that keeps the signature: the call is the decorated def, and the decorator's own call is the decorator", () => {
    expect(read(result, answerFor(result, "kept"))).toEqual({ nodes: ["app/shapes.py:kept@45"] });
    expect(read(result, answerFor(result, "keep"))).toEqual({ nodes: ["app/shapes.py:keep@13"] });
  });

  test("a call into the standard library and into an installed package is external", () => {
    expect(answerFor(result, "join")).toEqual({ state: "external" });
    expect(answerFor(result, "ext")).toEqual({ state: "external" });
    // A class decorator from the standard library is external too.
    expect(answerFor(result, "dataclass")).toEqual({ state: "external" });
  });

  test("a call into a missing package and on an untyped receiver are unresolved, untyped-receiver", () => {
    expect(answerFor(result, "go")).toEqual({ state: "unresolved", reason: "untyped-receiver" });
    expect(answerFor(result, "anything")).toEqual({ state: "unresolved", reason: "untyped-receiver" });
  });

  test("a type error at the call is unresolved, tool-error", () => {
    expect(answerFor(result, "count")).toEqual({ state: "unresolved", reason: "tool-error" });
  });

  test("a pytest fixture is unresolved, indirect: the documented gap", () => {
    expect(answerFor(result, "maker", "tests/test_fixture.py")).toEqual({ state: "unresolved", reason: "indirect" });
  });

  test("the answers rest on Pyrefly's version, the settings file read and the site-packages folders read", () => {
    expect(result.readFrom).toContain(site);
    const repoDir = path.join(scratch, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "pyrefly.toml"), `site-package-path = [${JSON.stringify(site)}]\n`);
    const { packages } = JSON.parse(addon().pyreflyBuiltWith(repoDir, [site], pyrefly())) as { packages: string };
    const version = spawnSync(pyrefly(), ["--version"], { encoding: "utf8" }).stdout.trim();
    expect(packages).toBe([`pyrefly: ${version}`, "config: pyrefly.toml", `site-packages ${site}: extpkg-1.0.dist-info`].join("\n"));
    expect(addon().pyreflySupported(version)).toBe(true);
  });
});

describe("with no Pyrefly on the PATH", () => {
  test("the find order, the tools report and the missing tools answer name it as the other languages do", () => {
    const empty: CopyPlaces = { searchPath: path.join(scratch, "empty"), stateDir: path.join(scratch, "state") };
    expect(JSON.parse(addon().toolsFindCopy(PYREFLY_TOOL, JSON.stringify(empty)))).toEqual({ missing: "the `pyrefly` command is missing: no `pyrefly` on PATH" });
    const languages = ["python", "json"];
    const rows = JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))) as { language: string }[];
    expect(rows.map((r) => r.language)).toEqual(["python"]);
    expect(addon().toolsLine(JSON.stringify(rows[0]))).toBe("python: Pyrefly is missing (the `pyrefly` command is missing: no `pyrefly` on PATH); name-based resolution makes its edges");
    expect(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty)))).toEqual({
      offers: [],
      notes: ["python: the `pyrefly` command is missing: no `pyrefly` on PATH; code-graph installs no language"],
    });
  });

  test("a `pyrefly` that is not there fails the answer with Bun's spawn wording", () => {
    const gone = path.join(scratch, "gone", "pyrefly");
    const input = toolInput({ "a.py": lines("def f() -> None:", "    f()") });
    expect(() => addon().pyreflyAnswer(JSON.stringify(input), gone)).toThrow(`Pyrefly failed: ENOENT: no such file or directory, posix_spawn '${gone}'`);
  });
});

/** The 11 Python repos with runtime keys, each pinned to the commit its key was collected at. */
const pinned = (name: string, url: string, commit: string): PinnedRepo => ({ name, url, commit, env: `CODE_GRAPH_PINNED_${name.toUpperCase()}` });
const RUNTIME_REPOS: readonly PinnedRepo[] = [
  PINNED_FLASK,
  PINNED_DATASETTE,
  PINNED_REQUESTS,
  PINNED_RICH,
  PINNED_HTTPX,
  pinned("attrs", "https://github.com/python-attrs/attrs.git", "7bfc49e9b22d5ba25b6e429524c3d49fee27cb36"),
  pinned("click", "https://github.com/pallets/click.git", "cf19179e8e2fd54c601378cec9e0d21bb12b6fb1"),
  pinned("marshmallow", "https://github.com/marshmallow-code/marshmallow.git", "a38b7f6842042e65fd1a485ed152ca99f87880c0"),
  pinned("pluggy", "https://github.com/pytest-dev/pluggy.git", "4c7f6365f2dde09c11e72db67d0f615231d64c19"),
  pinned("sanic", "https://github.com/sanic-org/sanic.git", "ef9240ce844472745fa213de216a37e188431fa6"),
  pinned("starlette", "https://github.com/Kludex/starlette.git", "8aa828ceaff764a2e57932fb42fdf105a47c4c83"),
];

/** The floor of the gate, docs/RUST_MIGRATION.md "Step 3": Pyrefly's own call graph, scored on 2026-12-12. Measured by hand on 2026-12-12 with this adapter: 46.1% recall, 96.4% must precision. */
const RECALL_FLOOR = 0.427;
const MUST_PRECISION_FLOOR = 0.951;

const PYTHON_FILES: ReadonlySet<SourceLanguage> = new Set(["python"]);

/** Python's tool for the build: Pyrefly through the addon, found by the find order as the Rust adapter is. */
function pyreflyLanguageTool(): LanguageTool {
  const settings = (rel: string): boolean => rel === "pyrefly.toml" || rel === "pyproject.toml" || rel.endsWith("/pyrefly.toml") || rel.endsWith("/pyproject.toml");
  return {
    name: "Pyrefly",
    copy: {
      program: "pyrefly",
      what: "the `pyrefly` command",
      versionArgs: ["--version"],
      report: (output) => output.stdout.trim(),
      lowest: "Pyrefly 1.5",
      supported: (report) => addon().pyreflySupported(report),
      userPlaces: () => [path.dirname(pyrefly())],
      programInstalls: false,
    },
    reads: settings,
    open: (_repoDir, found) => ({
      answer: (input, _note, readFrom) => {
        const files = [...input.files];
        const reads: Record<string, string> = {};
        const folders = new Set<string>(["."]);
        for (const [rel] of files) for (let dir = path.posix.dirname(rel); dir !== "." && !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir);
        for (const dir of folders) {
          for (const name of ["pyrefly.toml", "pyproject.toml"]) {
            const rel = dir === "." ? name : `${dir}/${name}`;
            const text = input.read(rel);
            if (text !== undefined) reads[rel] = text;
          }
        }
        const out = JSON.parse(addon().pyreflyAnswer(JSON.stringify({ files, reads, nodes: input.nodes, calls: input.calls }), found.path)) as Answer | { unavailable: string };
        if ("unavailable" in out) return out;
        readFrom(out.readFrom);
        return out.answers;
      },
    }),
    builtWith: (repoDir, places, found) => JSON.parse(addon().pyreflyBuiltWith(repoDir, [...places], found.path)) as { packages: string },
  };
}

/** Each repo's pooled runtime score with Pyrefly's answers, or why it cannot be scored. */
async function pyreflyRuntimeScores(): Promise<{ scores: { repo: string; n: number; of: number; right: number; contradicted: number }[]; missing: string[] }> {
  const python = languageNamed("python")! as { tool?: LanguageTool };
  const saved = python.tool;
  python.tool = pyreflyLanguageTool();
  const scores: { repo: string; n: number; of: number; right: number; contradicted: number }[] = [];
  const missing: string[] = [];
  try {
    for (const repo of RUNTIME_REPOS) {
      const at = pinnedRepo(repo);
      if (!("folder" in at)) {
        missing.push("skip" in at ? at.skip : at.error);
        continue;
      }
      const runtime = readRuntime(repo.name, repo.commit);
      if ("error" in runtime) {
        missing.push(runtime.error);
        continue;
      }
      const score = await withGraph(at.folder, repo.commit, { strategy: "type-based" }, (db) => scoreRuntime(db, runtime, languageTexts(at.folder, repo.commit, PYTHON_FILES)));
      scores.push({ repo: repo.name, n: score.recall.n, of: score.recall.of, right: score.must.asJudged.right, contradicted: score.must.asJudged.contradicted });
    }
  } finally {
    python.tool = saved;
  }
  return { scores, missing };
}

describe("the recall gate on the 11 Python runtime keys", () => {
  const present = RUNTIME_REPOS.every((repo) => "folder" in pinnedRepo(repo) && !("error" in readRuntime(repo.name, repo.commit)));
  test.skipIf(!present)(`pooled runtime recall is at least ${RECALL_FLOOR * 100}% and must precision at least ${MUST_PRECISION_FLOOR * 100}%`, async () => {
    const { scores, missing } = await pyreflyRuntimeScores();
    expect(missing).toEqual([]);
    expect(scores).toHaveLength(RUNTIME_REPOS.length);
    const sum = (key: "n" | "of" | "right" | "contradicted"): number => scores.reduce((a, s) => a + s[key], 0);
    const recall = sum("n") / sum("of");
    const precision = sum("right") / (sum("right") + sum("contradicted"));
    console.log(scores.map((s) => `${s.repo}: recall ${s.n}/${s.of}, must ${s.right} right ${s.contradicted} contradicted`).join("\n"));
    console.log(`pooled: recall ${(recall * 100).toFixed(1)}%, must precision ${(precision * 100).toFixed(1)}%`);
    expect(recall).toBeGreaterThanOrEqual(RECALL_FLOOR);
    expect(precision).toBeGreaterThanOrEqual(MUST_PRECISION_FLOOR);
  }, 3_600_000);
});
