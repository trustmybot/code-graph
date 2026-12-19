// What name-based resolution count as a call ("What a call is", CODE_GRAPH.md). An import type in a
// type position names a module's types and runs nothing (trustmybot/tmb#334); a dynamic import in
// an expression runs. `use<import("m").T>(a)`, which tree-sitter misreads as comparisons, is a call
// of `use` (trustmybot/tmb#429). A name in parentheses is that name, so `(f)()` calls `f`
// (trustmybot/tmb#331). Every expectation is written from those rules, by hand.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile, loadParsers, type Parsers } from "../helpers/extract-native.ts";
import type { ExtractedEdge } from "../../../src/languages/contract.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const SOURCE = `import { use } from "./use";
import * as tools from "./tools";

const store = { save(n: number) { return n; } };
function run() {}

export function typed(a: import("m").T): import("m").U {
  let x: import("m").T;
  const y = a as import("m").T;
  return y;
}

export async function loads() {
  return await import("m");
}

export function generic(a: number) {
  use<import("node:http").Server>(a);
  tools.use<import("m").T>(a);
}

export function wrapped() {
  (run)();
  (store.save)(1);
  ((run))();
}

export function plain() {
  run();
  store.save(1);
  run();
}
`;

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers();
});

function callsOf(lang: "typescript" | "tsx", from: string): ExtractedEdge[] {
  const { symbols, edges } = extractFile(parsers, `src/calls.${lang === "tsx" ? "tsx" : "ts"}`, lang, SOURCE);
  const src = symbols.findIndex((s) => s.qualified_name === from && s.kind === "function");
  if (src < 0) throw new Error(`no function ${from}`);
  return edges.filter((e) => e.src === src && e.call === 1);
}

const names = (lang: "typescript" | "tsx", from: string) => callsOf(lang, from).map((e) => e.dst_name);

// The same text in each language: TypeScript reads type arguments, JavaScript has none, so there
// it is two comparisons and a dynamic import (trustmybot/code-graph#11).
const COMPARED = `export function compared(a, b) {
  return a < import('m').x > (b);
}
`;

const COMPARED_FILES = { typescript: "src/compared.ts", tsx: "src/compared.tsx", javascript: "web/compared.js" } as const;

function compared(lang: keyof typeof COMPARED_FILES): string[] {
  const { symbols, edges } = extractFile(parsers, COMPARED_FILES[lang], lang, COMPARED);
  const src = symbols.findIndex((s) => s.qualified_name === "compared" && s.kind === "function");
  if (src < 0) throw new Error("no function compared");
  return edges.filter((e) => e.src === src && e.call === 1).map((e) => e.dst_name);
}

describe("JavaScript has no type arguments", () => {
  test("javascript: `a < import('m').x > (b)` is a dynamic import, and no call of a", () => {
    expect(compared("javascript")).toEqual(["import"]);
  });
});

describe("what name-based resolution count as a call", () => {
  for (const lang of ["typescript", "tsx"] as const) {
    test(`${lang}: an import type in a variable's, a parameter's, a return or an as type is no call`, () => {
      expect(names(lang, "typed")).toEqual([]);
    });

    test(`${lang}: a dynamic import in an expression is a call of import`, () => {
      expect(names(lang, "loads")).toEqual(["import"]);
    });

    test(`${lang}: a generic call whose type argument is an import type is a call of its callee, and no import`, () => {
      const calls = callsOf(lang, "generic");
      expect(calls.map((e) => e.dst_name)).toEqual(["use", "use"]);
      // Named, hinted and placed where the name is written, as the plain call `use(a)` is.
      expect(calls[0]).toMatchObject({ kind: "calls", line: 18, pos: SOURCE.indexOf("use<import(\"node:http\")") });
      expect(calls[1]).toMatchObject({ kind: "calls", line: 19, hint: "tools", pos: SOURCE.indexOf("tools.use<") + "tools.".length });
    });

    test(`${lang}: \`a < import('m').x > (b)\` is a generic call of a, and no import`, () => {
      expect(compared(lang)).toEqual(["a"]);
    });

    test(`${lang}: a callee in parentheses is the name it holds, recorded as the plain call is`, () => {
      const wrapped = callsOf(lang, "wrapped");
      const plain = callsOf(lang, "plain");
      expect(wrapped.map((e) => e.dst_name)).toEqual(["run", "save", "run"]);
      // Everything but the function it is in, its line and its position, where each name is
      // written, matches the plain form.
      const strip = ({ src: _src, line: _line, pos: _pos, ...rest }: ExtractedEdge) => rest;
      expect(wrapped.map(strip)).toEqual(plain.map(strip));
      expect(wrapped.map((e) => e.pos)).toEqual([SOURCE.indexOf("(run)();") + 1, SOURCE.indexOf("(store.save)") + "(store.".length, SOURCE.indexOf("((run))") + 2]);
    });
  }
});
