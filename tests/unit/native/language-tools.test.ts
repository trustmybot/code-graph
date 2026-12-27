// Each language tool type-based resolution runs, on the system this runs on: one small repo per tool,
// indexed by the code-graph command as a user runs it, and one call into another file that the tool
// itself resolved. It is the one test of the tools that runs on Windows (.github/workflows/
// windows-tests.yml), so it uses no shell and no stand-in program. The repo's folder holds a space and
// a `+`, which a file URI escapes or not, and which a command line splits at when nothing quotes it.
//
// Each tool has a test and a time limit of its own, and each prints the layer's strategy, notes and
// tools whether it passes or not: one run shows what every tool did. A missing tool fails its test.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { graphDbPath, layerNoteText } from "../../../src/index.ts";
import { withGraphFile } from "../../lib/graph-file.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { gitRepo, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";
import { ensureCliBinary } from "./cli-binary.ts";

/** The longest one index may take, a tool's download included: far under the 5 minutes clangd may take for one file. */
const INDEX_LIMIT_MS = 120_000;
// Past the index's own limit, so that a tool that hangs is stopped and its output printed.
setDefaultTimeout(INDEX_LIMIT_MS + 30_000);

let scratch: string;
beforeAll(() => {
  // The system's own real path: Windows can name its temporary folder by a short 8.3 name.
  scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "code-graph-language-tools-")));
  // Where the command installs a tool the machine has none of.
  mkdirSync(path.join(process.env.CODE_GRAPH_STATE_DIR!, "tools"), { recursive: true });
});
afterAll(() => {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    // Windows keeps a file a program still has open; what the tools answered stands all the same.
    console.warn(`${scratch} was not removed: ${(error as Error).message}`);
  }
});

const lines = (...l: string[]): string => `${l.join("\n")}\n`;

/** Ends a process and those it started: Windows leaves a stopped process's children running. */
function stop(proc: Bun.Subprocess): void {
  if (process.platform === "win32") Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)]);
  proc.kill("SIGKILL");
}

/** Runs `code-graph index` in the repo; gives how it ended and what it printed. */
async function index(repo: string, out: string, env: Record<string, string>): Promise<{ ended: string; printed: string }> {
  // Into a file, not a pipe, which a process left behind would hold open.
  const proc = Bun.spawn([ensureCliBinary(), "index", "--strategy", "type-based"], { cwd: repo, env: { ...process.env, ...env }, stdin: "ignore", stdout: Bun.file(`${out}.out`), stderr: Bun.file(`${out}.err`) });
  let stopped = false;
  const timer = setTimeout(() => {
    stopped = true;
    stop(proc);
  }, INDEX_LIMIT_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  const printed = [`${out}.out`, `${out}.err`].map((file) => readFileSync(file, "utf8").trim()).filter(Boolean).join("\n");
  return { ended: stopped ? `stopped after ${INDEX_LIMIT_MS / 1000} seconds` : `exit code ${code}`, printed };
}

type Layer = { strategy: string; strategy_note: string | null; built_with: string | null };
type Call = { src: string; name: string; dst: string | null; state: string; strategy: string | null };

type Sample = {
  files: Record<string, string>;
  /** Files git does not hold, given the repo's folder. */
  untracked?: (repo: string) => Record<string, string>;
  env?: Record<string, string>;
  /** The tool, as the layer names what it was built with. */
  tool: string;
  /** The call the tool must resolve, by the symbols of its two ends. */
  call: { src: string; dst: string };
};

async function proves(title: string, sample: Sample): Promise<void> {
  const folder = path.join(scratch, title.replace(/\W+/g, "-"));
  const repo = path.join(folder, "a sample+repo");
  gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}build/\n`, ...sample.files });
  writeFiles(repo, sample.untracked?.(repo) ?? {});

  const { ended, printed } = await index(repo, path.join(folder, "index"), sample.env ?? {});
  let layer: Layer | null = null;
  let calls: Call[] = [];
  let unread = "";
  try {
    withGraphFile(
      graphDbPath(repo),
      (db) => {
        layer = db.query("SELECT strategy, strategy_note, built_with FROM layers").get() as Layer | null;
        calls = db
          .query(
            `SELECT s.path || ':' || s.qualified_name AS src, e.dst_name AS name, d.path || ':' || d.qualified_name AS dst, e.call_state AS state, e.strategy
               FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
              WHERE e.call_state IS NOT NULL ORDER BY s.path, e.pos`,
          )
          .all() as Call[];
      },
      { readOnly: true },
    );
  } catch (error) {
    unread = `\n  graph not read: ${(error as Error).message}`;
  }
  const { strategy, strategy_note, built_with } = layer ?? ({ strategy: "no layer", strategy_note: null, built_with: null } as Layer);
  const indented = (text: string): string => text.replaceAll("\n", "\n    ");
  console.log(
    `${title}: ${strategy}, ${ended}\n  notes: ${layerNoteText(strategy_note) ?? "none"}\n  built with: ${built_with ?? "nothing recorded"}\n  calls: ${JSON.stringify(calls)}\n  printed: ${indented(printed || "nothing")}${unread}`,
  );

  expect({ ended, strategy }).toEqual({ ended: "exit code 0", strategy: "type-based" });
  // A layer whose tool is missing still says type-based: its record of the tool, and each call, say who answered.
  expect(JSON.parse(built_with ?? "{}")).toMatchObject({ [sample.tool]: { opened: true } });
  expect(calls.filter((call) => call.strategy !== "type-based")).toEqual([]);
  expect(calls).toContainEqual({ ...sample.call, name: expect.any(String), state: "resolved", strategy: "type-based" });
}

test("TypeScript, by its compiler", async () => {
  // Without the test setup's copy the command installs its own, as it does for a user.
  await installPinnedTools().catch((error: Error) => console.warn(`the test setup's TypeScript compiler was not linked: ${error.message}`));
  await proves("TypeScript", {
    files: {
      "tsconfig.json": '{ "compilerOptions": { "strict": true, "module": "esnext", "moduleResolution": "bundler" } }\n',
      "src/cart.ts": lines("export class Cart {", "  total(): number {", "    return 1;", "  }", "}", "export function makeCart(): Cart {", "  return new Cart();", "}"),
      "src/use.ts": lines('import { makeCart } from "./cart";', "export function checkout(): number {", "  return makeCart().total();", "}"),
    },
    tool: "the TypeScript compiler",
    call: { src: "src/use.ts:checkout", dst: "src/cart.ts:Cart.total" },
  });
});

const PYTHON = {
  files: {
    "cart.py": lines("class Cart:", "    def total(self) -> int:", "        return 1", "", "", "def make_cart() -> Cart:", "    return Cart()"),
    "use.py": lines("from cart import make_cart", "", "", "def checkout() -> int:", "    return make_cart().total()"),
  },
  call: { src: "use.py:checkout", dst: "cart.py:Cart.total" },
};

test("Python, by Pyrefly", () => proves("Python Pyrefly", { ...PYTHON, tool: "Pyrefly", env: { CODE_GRAPH_PYTHON_TOOL: "pyrefly" } }));

// The command installs its pinned ty when the machine has none.
test("Python, by ty", () => proves("Python ty", { ...PYTHON, tool: "ty", env: { CODE_GRAPH_PYTHON_TOOL: "ty" } }));

test("Go, by its type checker", () =>
  proves("Go", {
    files: {
      "go.mod": lines("module example.com/shop", "", "go 1.24"),
      "cart/cart.go": lines("package cart", "", "type Cart struct{}", "", "func (c Cart) Total() int { return 1 }", "", "func Make() Cart { return Cart{} }"),
      "main.go": lines("package main", "", 'import "example.com/shop/cart"', "", "func checkout() int { return cart.Make().Total() }", "", "func main() { checkout() }"),
    },
    tool: "Go's type checker (go/types)",
    call: { src: "main.go:checkout", dst: "cart/cart.go:Cart.Total" },
  }));

test("Java, by javac", () =>
  proves("Java", {
    files: {
      "src/main/java/shop/Cart.java": lines("package shop;", "", "public class Cart {", "  public int total() { return 1; }", "", "  public static Cart make() { return new Cart(); }", "}"),
      "src/main/java/shop/Use.java": lines("package shop;", "", "class Use {", "  int checkout() { return Cart.make().total(); }", "}"),
    },
    tool: "javac",
    call: { src: "src/main/java/shop/Use.java:Use.checkout", dst: "src/main/java/shop/Cart.java:Cart.total" },
  }));

test("Rust, by rust-analyzer", () =>
  proves("Rust", {
    files: {
      "Cargo.toml": lines("[package]", 'name = "shop"', 'version = "0.1.0"', 'edition = "2021"'),
      "Cargo.lock": lines("version = 3", "", "[[package]]", 'name = "shop"', 'version = "0.1.0"'),
      "src/lib.rs": lines("pub mod cart;", "", "pub fn checkout() -> i32 {", "    cart::make().total()", "}"),
      "src/cart.rs": lines("pub struct Cart;", "", "impl Cart {", "    pub fn total(&self) -> i32 {", "        1", "    }", "}", "", "pub fn make() -> Cart {", "    Cart", "}"),
    },
    tool: "rust-analyzer",
    call: { src: "src/lib.rs:checkout", dst: "src/cart.rs:Cart.total" },
  }));

/** A compile database in build/ as CMake writes one, each path absolute as this system writes it. */
const compiledBy = (driver: string, standard: string, ...files: string[]) => (repo: string): Record<string, string> => ({
  "build/compile_commands.json": JSON.stringify(files.map((file) => ({ directory: path.join(repo, "build"), arguments: [driver, standard, "-c", path.join(repo, file), "-o", `${path.basename(file)}.o`], file: path.join(repo, file) }))),
});

// Neither sample includes a system header, so clangd needs no compiler installed.
test("C, by clangd", () =>
  proves("C", {
    files: {
      "src/cart.h": lines("#ifndef CART_H", "#define CART_H", "int total(int items);", "#endif"),
      "src/cart.c": lines('#include "cart.h"', "", "int total(int items) {", "  return items * 2;", "}"),
      "src/use.c": lines('#include "cart.h"', "", "int checkout(void) {", "  return total(3);", "}"),
    },
    untracked: compiledBy("cc", "-std=c11", "src/cart.c", "src/use.c"),
    tool: "clangd",
    call: { src: "src/use.c:checkout", dst: "src/cart.c:total" },
  }));

test("C++, by clangd", () =>
  proves("C++", {
    files: {
      "src/cart.hpp": lines("#pragma once", "namespace shop {", "class Cart {", " public:", "  int total() const;", "};", "Cart make();", "}  // namespace shop"),
      "src/cart.cpp": lines('#include "cart.hpp"', "", "namespace shop {", "int Cart::total() const { return 1; }", "Cart make() { return Cart(); }", "}  // namespace shop"),
      "src/use.cpp": lines('#include "cart.hpp"', "", "int checkout() {", "  return shop::make().total();", "}"),
    },
    untracked: compiledBy("c++", "-std=c++17", "src/cart.cpp", "src/use.cpp"),
    tool: "clangd",
    call: { src: "src/use.cpp:checkout", dst: "src/cart.cpp:shop.Cart.total" },
  }));
