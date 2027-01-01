// Every field of TypeScript, TSX and JavaScript in the code graph (trustmybot/tmb#312): each is
// one `field` node held by its class, its interface, its alias or its namespace and named through it, matched one to one against the
// TypeScript compiler on fixtures and on tmb's own repo. A field whose value is a function stays a
// method and is no field.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractFile, filesReadAs, loadParsers, type Parsers } from "../helpers/extract-native.ts";
import { type ExtractedSymbol } from "../../../src/languages/contract.ts";
import { compilerFields, compilerFunctions, coveredLanguage, graphFields, graphFunctions, surplus } from "../helpers/coverage.ts";
import { git } from "../../lib/git.ts";
import { pinnedTmbSource } from "../../lib/pinned-repo.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { buildLayer, openGraphDb } from "../../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers();
});

const TS = `function log(_t: unknown, _k: string) {}
class User {}

export class Cart {
  items = [];
  static count = 0;
  #secret = "s";
  readonly id: string;
  declare owner2: User;
  total;
  private note?: string;
  @log
  tagged = 1;
  /** documented */
  public static readonly limit: number = make();
  onChange = () => {};
  handler = (function () {}) as () => void;
  [key: string]: unknown;
  constructor(private owner: User, readonly at: number, plain: string) {
    this.id = plain;
  }
  get size(): number {
    return this.items.length;
  }
}

function make(): number {
  return 3;
}

export const Anon = class {
  hidden = 1;
};

interface Shape {
  width: number;
}
type Box = { height: number };
const literal = { notAField: 1 };
`;

const JS = `export class Stock {
  items = [];
  static count = 0;
  #secret;
  onChange = () => {};
  run() {
    return this.#secret;
  }
}

const Nested = class Named {
  depth = 2;
};
`;

const syms = (file: string, text: string): ExtractedSymbol[] => {
  const lang = coveredLanguage(file);
  if (lang === null) throw new Error(file);
  return extractFile(parsers, file, lang, text).symbols;
};
const fields = (all: ExtractedSymbol[]): string[] => all.filter((s) => s.kind === "field").map((s) => s.qualified_name).sort();
const named = (all: ExtractedSymbol[], name: string): ExtractedSymbol => {
  const hit = all.find((s) => s.qualified_name === name);
  if (!hit) throw new Error(`no symbol ${name} in ${all.map((s) => s.qualified_name).join(", ")}`);
  return hit;
};

describe("every class field is a node", () => {
  for (const [file, text] of [
    ["src/cart.ts", TS],
    ["src/cart.tsx", TS],
    ["web/stock.js", JS],
  ] as const) {
    test(`${file} matches the TypeScript compiler one to one`, () => {
      const want = compilerFields(file, text);
      const have = graphFields(parsers, file, text);
      expect({ missing: surplus(want, have), extra: surplus(have, want) }).toEqual({ missing: [], extra: [] });
      expect(want.length).toBeGreaterThan(3);
    });
  }

  test("each kind of TS field is one field node inside its class, named through it", () => {
    const all = syms("src/cart.ts", TS);
    expect(fields(all)).toEqual(
      ["Cart.#secret", "Cart.at", "Cart.count", "Cart.id", "Cart.items", "Cart.limit", "Cart.note", "Cart.owner", "Cart.owner2", "Cart.tagged", "Cart.total", "hidden", "Shape.width", "Box.height"].sort(),
    );
    const cart = all.indexOf(named(all, "Cart"));
    for (const s of all.filter((x) => x.kind === "field" && x.qualified_name.startsWith("Cart."))) expect(s.parent).toBe(cart);
  });

  test("each kind of JS field is one field node, a class expression's included", () => {
    const all = syms("web/stock.js", JS);
    expect(fields(all)).toEqual(["Stock.#secret", "Stock.count", "Stock.items", "depth"]);
    const stock = all.indexOf(named(all, "Stock"));
    expect(named(all, "Stock.items").parent).toBe(stock);
  });

  test("a field whose value is a function stays one callable node and is no field", () => {
    const all = syms("src/cart.ts", TS);
    expect(all.filter((s) => s.qualified_name === "Cart.onChange").map((s) => s.kind)).toEqual(["method"]);
    expect(all.filter((s) => s.qualified_name === "Cart.handler").map((s) => s.kind)).toEqual(["method"]);
    const js = syms("web/stock.js", JS);
    expect(js.filter((s) => s.qualified_name === "Stock.onChange").map((s) => s.kind)).toEqual(["method"]);
  });

  test("a constructor's parameter property is a field spanning the parameter; a plain parameter is none", () => {
    const all = syms("src/cart.ts", TS);
    const line = TS.split("\n").findIndex((l) => l.includes("constructor(")) + 1;
    expect([named(all, "Cart.owner").start_line, named(all, "Cart.owner").end_line]).toEqual([line, line]);
    expect(all.some((s) => s.qualified_name === "Cart.plain")).toBe(false);
  });

  test("a field's lines start at its first decorator, else its first modifier, else its name", () => {
    const all = syms("src/cart.ts", TS);
    const lineOf = (text: string) => TS.split("\n").findIndex((l) => l.trim().startsWith(text)) + 1;
    expect(named(all, "Cart.tagged").start_line).toBe(lineOf("@log"));
    expect(named(all, "Cart.tagged").end_line).toBe(lineOf("tagged = 1"));
    expect(named(all, "Cart.limit").start_line).toBe(lineOf("public static readonly limit"));
    expect(named(all, "Cart.items").start_line).toBe(lineOf("items = []"));
  });

  test("a property of an interface or of an alias of an object type is a field of it, a merged interface's once", () => {
    const text = "interface Shape { width: number }\ninterface Shape { width: number; deep: { far: number } }\nclass Merged { own = 1; }\ninterface Merged { own: number; added: number }\ntype Box = { height: number };\ntype Pair = [{ first: number }];\n";
    for (const file of ["src/shape.ts", "src/shape.tsx"]) {
      const all = syms(file, text);
      expect(all.filter((s) => s.kind === "field").map((s) => `${s.qualified_name}@${s.start_line} in ${all[s.parent!]!.qualified_name}`)).toEqual([
        "Shape.width@1 in Shape",
        "Shape.deep@2 in Shape",
        "Merged.own@3 in Merged",
        "Merged.added@4 in Merged",
        "Box.height@5 in Box",
      ]);
      const want = compilerFields(file, text);
      expect(graphFields(parsers, file, text)).toEqual(want);
    }
  });

  test("a namespace's variables are its fields, exported or not, and a function stays a function", () => {
    const text = "namespace A.B {\n  export const x = 1, y = 2;\n  let { z } = { z: 1 };\n  const f = () => 1;\n  if (x) { var deep = 1; let local = 2; }\n  for (var i of []) {}\n  function g() { var own = 1; }\n}\nclass C {}\nnamespace C { export const made = 1; }\ndeclare module \"m\" { const no: number; }\n";
    const all = syms("src/names.ts", text);
    expect(all.filter((s) => s.kind === "field").map((s) => `${s.qualified_name}@${s.start_line} in ${all[s.parent!]!.qualified_name}`)).toEqual([
      "A.B.x@2 in A.B",
      "A.B.y@2 in A.B",
      "A.B.z@3 in A.B",
      "A.B.deep@5 in A.B",
      "A.B.i@6 in A.B",
      "C.made@10 in C",
    ]);
    expect(all.filter((s) => s.kind === "type").map((s) => s.qualified_name)).toEqual(["A", "A.B", "C"]);
    expect(named(all, "f").kind).toBe("function");
    expect(graphFields(parsers, "src/names.ts", text)).toEqual(compilerFields("src/names.ts", text));
  });

  test("a nested type literal's properties, object-literal keys and index signatures are no fields", () => {
    const all = syms("src/cart.ts", TS);
    for (const name of ["width", "height", "notAField", "key", "Cart.key"]) {
      expect(all.some((s) => s.kind === "field" && s.qualified_name === name)).toBe(false);
    }
  });

  test("fields change no function and no call", () => {
    for (const [file, text] of [
      ["src/cart.ts", TS],
      ["web/stock.js", JS],
    ] as const) {
      const want = compilerFunctions(file, text);
      expect(surplus(graphFunctions(parsers, file, text), want)).toEqual([]);
      const lang = coveredLanguage(file)!;
      const { symbols, edges } = extractFile(parsers, file, lang, text);
      const fieldRows = new Set(symbols.flatMap((s, i) => (s.kind === "field" ? [i] : [])));
      expect(edges.filter((e) => fieldRows.has(e.src))).toEqual([]);
    }
    // The call in a field's value belongs to its class.
    const { symbols, edges } = extractFile(parsers, "src/cart.ts", "typescript", TS);
    const call = edges.find((e) => e.kind === "calls" && e.dst_name === "make");
    expect(call?.src).toBe(symbols.indexOf(named(symbols, "Cart")));
  });
});

// A modifier alone on its line (trustmybot/code-graph#9). The TypeScript compiler joins a lone
// `static` to the member below it, which then starts at the `static` line; every other modifier
// ends at the newline and is a field of its own name. So `static\n readonly\n j` is a static field
// named `readonly` starting at the `static` line, then a field `j` on its own line.
const LONE_MODIFIERS = `class Lone {
  static
  a = 1;
  static
  m() {}
  private
  p;
  static
  readonly
  j;
  static;
  static
  static
  q;
}
`;

describe("a modifier alone on its line", () => {
  for (const file of ["src/lone.ts", "src/lone.tsx", "web/lone.js"]) {
    test(`${file}: the fields match the TypeScript compiler one to one`, () => {
      const want = compilerFields(file, LONE_MODIFIERS);
      const have = graphFields(parsers, file, LONE_MODIFIERS);
      expect({ missing: surplus(want, have), extra: surplus(have, want) }).toEqual({ missing: [], extra: [] });
    });

    test(`${file}: the functions match the TypeScript compiler one to one`, () => {
      const want = compilerFunctions(file, LONE_MODIFIERS);
      const have = graphFunctions(parsers, file, LONE_MODIFIERS);
      expect({ missing: surplus(want, have), extra: surplus(have, want) }).toEqual({ missing: [], extra: [] });
    });

    test(`${file}: a lone static is no field, and the member below starts at its line`, () => {
      const all = syms(file, LONE_MODIFIERS);
      const at = (name: string) => [named(all, name).kind, named(all, name).start_line];
      expect(at("Lone.a")).toEqual(["field", 2]);
      expect(at("Lone.m")).toEqual(["method", 4]);
      // Another modifier ends at the newline: `private` is a field, and `p` one more.
      expect(at("Lone.private")).toEqual(["field", 6]);
      expect(at("Lone.p")).toEqual(["field", 7]);
      // `static` joins `readonly`, the name of a static field; `j` starts on its own line.
      expect(at("Lone.readonly")).toEqual(["field", 8]);
      expect(at("Lone.j")).toEqual(["field", 10]);
      // `static;` is a field named static, and so is the second of two lone statics.
      expect(all.filter((s) => s.qualified_name === "Lone.static").map((s) => s.start_line)).toEqual([11, 12]);
      expect(at("Lone.q")).toEqual(["field", 14]);
      expect(fields(all)).toEqual(["Lone.a", "Lone.j", "Lone.p", "Lone.private", "Lone.q", "Lone.readonly", "Lone.static", "Lone.static"]);
    });
  }
});

describe("a field is never a name of its file's top level", () => {
  // The state of the one `parseInt` call `run` makes, built with name-based resolution.
  async function parseIntState(holder: string): Promise<string | null> {
    const project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-fields-")));
    try {
      git(project, "init", "-q", "-b", "main");
      const sha = commitFiles(project, {
        ".gitignore": `${RECORD_IGNORE}node_modules/\n`,
        "src/a.ts": 'export function run() { return String(parseInt("3")); }\n',
        "src/b.ts": holder,
      });
      const db = openGraphDb(project, null);
      try {
        await buildLayer(db, project, sha, "g", { force: true, strategy: "name-based" });
        const states = db
          .query(
            `SELECT e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id
              WHERE e.layer = 'g' AND e.kind = 'calls' AND e.dst_name = 'parseInt' AND s.path = 'src/a.ts' AND s.qualified_name = 'run' AND e.call_state IS NOT NULL`,
          )
          .all() as { state: string }[];
        expect(states.length).toBe(1);
        return states[0]!.state;
      } finally {
        db.close();
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }

  test("a class expression's field named like a built-in leaves the built-in's calls outside", async () => {
    expect(await parseIntState("export const Holder = class { parseInt = 1; };\n")).toBe("external");
  });

  test("a named class's field named like a built-in leaves the built-in's calls outside", async () => {
    expect(await parseIntState("export class Cart { parseInt = 1; }\n")).toBe("external");
  });

  test("a class expression's field is a member", () => {
    const all = syms("src/b.ts", "export const Holder = class { parseInt = 1; };\n");
    expect(named(all, "parseInt").reach).toBe("member");
  });
});

// tmb's own repo at the commit the code graph was copied from, fetched as the pinned repos are; the
// test is skipped, saying why, when it is not.
describe("the field coverage test on tmb's own repo, pinned", () => {
  const own = pinnedTmbSource();
  const name = "every TypeScript and JavaScript field of the repo is one field node, and no node is more";
  if ("skip" in own) {
    console.warn(`skipped: ${name}: ${own.skip}`);
    test.skip(`${name} (skipped: ${own.skip})`, () => {});
    return;
  }
  test(name, () => {
    if ("error" in own) throw new Error(own.error);
    const REPO_ROOT = own.folder;
    const files = filesReadAs(REPO_ROOT, ["typescript", "tsx", "javascript"]);
    let total = 0;
    const misses: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(path.join(REPO_ROOT, file), "utf8");
      } catch {
        continue; // deleted in the working folder, not yet committed
      }
      const want = compilerFields(file, text);
      const have = graphFields(parsers, file, text);
      total += want.length;
      for (const lines of surplus(want, have)) misses.push(`missing ${file}:${lines}`);
      for (const lines of surplus(have, want)) misses.push(`extra ${file}:${lines}`);
    }
    expect(misses).toEqual([]);
    expect(total).toBeGreaterThan(200);
  });
});
