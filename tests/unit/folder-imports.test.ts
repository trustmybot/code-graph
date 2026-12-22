// A TypeScript or JavaScript import that names a folder, by a slash at its end or by `.` or `..`
// as its last part, resolves to the folder's index file and never to a file of the folder's name.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, openGraphDb } from "../../src/index.ts";

setDefaultTimeout(30_000);

let project: string;
let db: Database | undefined;

beforeEach(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-folder-imports-")));
  git(project, "init", "-q", "-b", "main");
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(project, { recursive: true, force: true });
});

/** Builds the name-based layer of `files`; the answer reads the targets of a file's edges of one kind, sorted, and the count of unresolved imports. */
async function build(files: Record<string, string>) {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const graph = openGraphDb(project, null);
  db = graph;
  await buildLayer(graph, project, sha, "b", { force: true, strategy: "name-based" });
  const targets = (file: string, kind: string): (string | null)[] =>
    (
      graph
        .query(
          `SELECT CASE WHEN d.path = d.qualified_name THEN d.path ELSE d.path || ':' || d.qualified_name END AS dst
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
           WHERE e.layer = 'b' AND s.path = ? AND e.kind = ? ORDER BY dst`,
        )
        .all(file, kind) as { dst: string | null }[]
    ).map((row) => row.dst);
  const unresolved = (graph.query("SELECT unresolved_imports AS n FROM layers WHERE layer = 'b'").get() as { n: number }).n;
  return { targets, unresolved };
}

/** A folder's index: a function exported by name and a default export. */
const index = (name: string) => `export function ${name}() { return 1; }\nexport default function ${name}Default() { return 2; }\n`;

/** Each specifier with the file it is written in and the folder's index it names, `at` the top, one level and two levels down. */
const FORMS: [spec: string, from: string, target: string, name: string][] = [
  ["./", "use.ts", "index.ts", "top"],
  [".", "use.ts", "index.ts", "top"],
  ["./shop/", "use.ts", "shop/index.ts", "shop"],
  ["./", "shop/use.ts", "shop/index.ts", "shop"],
  [".", "shop/use.ts", "shop/index.ts", "shop"],
  ["../", "shop/use.ts", "index.ts", "top"],
  ["..", "shop/use.ts", "index.ts", "top"],
  ["./cart/", "shop/use.ts", "shop/cart/index.ts", "cart"],
  ["./", "shop/cart/use.ts", "shop/cart/index.ts", "cart"],
  ["../", "shop/cart/use.ts", "shop/index.ts", "shop"],
  ["..", "shop/cart/use.ts", "shop/index.ts", "shop"],
  ["../../", "shop/cart/use.ts", "index.ts", "top"],
  ["../..", "shop/cart/use.ts", "index.ts", "top"],
  ["../../shop/", "shop/cart/use.ts", "shop/index.ts", "shop"],
];

for (const [spec, from, target, name] of FORMS) {
  test(`"${spec}" in ${from} is ${target}, by a named import, a default import and a re-export`, async () => {
    const barrel = path.posix.join(path.posix.dirname(from), "barrel.ts");
    const { targets, unresolved } = await build({
      "index.ts": index("top"),
      "shop/index.ts": index("shop"),
      "shop/cart/index.ts": index("cart"),
      [from]: `import { ${name} } from "${spec}";\nimport Whole from "${spec}";\nexport function use() { ${name}(); Whole(); }\n`,
      [barrel]: `export { ${name} as again } from "${spec}";\n`,
      "reader.ts": `import { again } from "./${barrel.replace(/\.ts$/, "")}";\nexport function read() { again(); }\n`,
    });
    expect(targets(from, "calls")).toEqual([`${target}:${name}`, `${target}:${name}Default`]);
    expect(targets(from, "imports")).toContain(target);
    expect(targets("reader.ts", "calls")).toEqual([`${target}:${name}`]);
    expect(unresolved).toBe(0);
  });
}

test("a slash picks the folder over a file of its name, and so do `.` and `..`; without one the file wins", async () => {
  const { targets } = await build({
    "shop.ts": "export function pay() { return 1; }\n",
    "shop/index.ts": "export function pay() { return 2; }\n",
    "folder.ts": 'import { pay } from "./shop/";\nexport function a() { pay(); }\n',
    "file.ts": 'import { pay } from "./shop";\nexport function b() { pay(); }\n',
    "shop/dot.ts": 'import { pay } from ".";\nexport function c() { pay(); }\n',
    "shop/cart/dots.ts": 'import { pay } from "..";\nexport function d() { pay(); }\n',
  });
  expect(targets("folder.ts", "calls")).toEqual(["shop/index.ts:pay"]);
  expect(targets("file.ts", "calls")).toEqual(["shop.ts:pay"]);
  expect(targets("shop/dot.ts", "calls")).toEqual(["shop/index.ts:pay"]);
  expect(targets("shop/cart/dots.ts", "calls")).toEqual(["shop/index.ts:pay"]);
});

test("a folder with no index file and a path that leaves the repo give no file, and each import counts as unresolved", async () => {
  const { targets, unresolved } = await build({
    "index.ts": index("top"),
    "shop.ts": "export function pay() { return 1; }\n",
    "shop/pay.ts": "export function pay() { return 2; }\n",
    "bare.ts": 'import { pay } from "./shop/";\nexport function a() { pay(); }\n',
    "outside.ts": 'import { top } from "../";\nexport function b() { top(); }\n',
    "shop/outside.ts": 'import { top } from "../../";\nexport function c() { top(); }\n',
  });
  for (const file of ["bare.ts", "outside.ts", "shop/outside.ts"]) {
    expect(targets(file, "imports")).toEqual([null]);
    expect(targets(file, "calls")).toEqual([null]);
  }
  expect(unresolved).toBe(3);
});

test("a path alias that ends in a slash is the folder's index: in the import, in the alias itself, and for the alias's own folder", async () => {
  const { targets, unresolved } = await build({
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"], "#cart/": ["./src/cart/"] } } }),
    "src/index.ts": index("top"),
    "src/shop.ts": "export function shop() { return 0; }\n",
    "src/shop/index.ts": index("shop"),
    "src/cart/index.ts": index("cart"),
    "app/use.ts": 'import { shop } from "@/shop/";\nimport { cart } from "#cart/";\nimport { top } from "@/";\nexport function use() { shop(); cart(); top(); }\n',
    "app/gone.ts": 'import { gone } from "@/gone/";\nexport function none() { gone(); }\n',
  });
  expect(targets("app/use.ts", "calls")).toEqual(["src/cart/index.ts:cart", "src/index.ts:top", "src/shop/index.ts:shop"]);
  expect(targets("app/gone.ts", "calls")).toEqual([null]);
  expect(unresolved).toBe(1);
});
