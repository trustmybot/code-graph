// A Python def's parameter annotations and return annotation are evaluated where the def is
// written, in the scope around it, never in the function's own body (Python's reference, "Function
// definitions"; trustmybot/tmb#141). A call written in one belongs to the code around the def: the
// file's module for a top-level def, the class for a method, the outer function for a nested def.
// `from __future__ import annotations` only defers when, or whether, an annotation runs, not where it
// is written, so the owner stays the same. Every expectation is read off those rules, not off the graph.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile } from "../../src/extract.ts";
import { loadParsers, type Parsers } from "../../src/loader.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["python"]);
});

const BODY = [
  "def top(", // 1
  "    x: make(),", // 2: make is the module's
  ") -> build():", // 3: build is the module's
  "    return work()", // 4: work is top's
  "", // 5
  "async def later(y: make()) -> build():", // 6: both the module's
  "    return work()", // 7
  "", // 8
  "class Shelf:", // 9
  "    def put(", // 10
  "        self,", // 11
  "        item: make(),", // 12: make is Shelf's
  "    ) -> build():", // 13: build is Shelf's
  "        return work()", // 14: work is Shelf.put's
  "", // 15
  "def outer():", // 16
  "    def inner(z: make()) -> build():", // 17: both outer's
  "        return work()", // 18: work is inner's
  "    return inner", // 19
  "",
];

type Owners = (line: number) => Record<string, string>;

function ownersOf(src: string): Owners {
  const ex = extractFile(parsers, "ann.py", "python", src);
  const label = (i: number): string => {
    const s = ex.symbols[i]!;
    return s.kind === "file" ? "(file)" : `${s.qualified_name}@${s.start_line}`;
  };
  return (line) =>
    Object.fromEntries(ex.edges.filter((e) => e.line === line && (e.kind === "calls" || e.kind === "instantiates")).map((e) => [e.dst_name, label(e.src)]));
}

// The same file twice: as written, and with the future import on a line of its own before it, so
// each line of the body moves down by one.
const variants: [string, string, number][] = [
  ["as written", BODY.join("\n"), 0],
  ["with `from __future__ import annotations`", ["from __future__ import annotations", ...BODY].join("\n"), 1],
];

describe.each(variants)("a call in a Python annotation belongs to the code around the def (%s)", (_name, src, shift) => {
  const owners = (line: number) => ownersOf(src)(line + shift);
  const at = (name: string, line: number) => `${name}@${line + shift}`;

  test("a parameter annotation of a top-level def is the module's", () => {
    expect(owners(2)).toEqual({ make: "(file)" });
  });

  test("a return annotation of a top-level def is the module's", () => {
    expect(owners(3)).toEqual({ build: "(file)" });
  });

  test("both annotations on a one-line async def are the module's, and its body is its own", () => {
    expect(owners(6)).toEqual({ make: "(file)", build: "(file)" });
    expect(owners(7)).toEqual({ work: at("later", 6) });
  });

  test("a parameter annotation and a return annotation of a method are the class's", () => {
    expect(owners(12)).toEqual({ make: at("Shelf", 9) });
    expect(owners(13)).toEqual({ build: at("Shelf", 9) });
  });

  test("the annotations of a def nested in a function are the outer function's", () => {
    expect(owners(17)).toEqual({ make: at("outer", 16), build: at("outer", 16) });
  });

  test("a call in the def's body stays the def's own", () => {
    expect(owners(4)).toEqual({ work: at("top", 1) });
    expect(owners(14)).toEqual({ work: at("Shelf.put", 10) });
    expect(owners(18)).toEqual({ work: at("inner", 17) });
  });
});
