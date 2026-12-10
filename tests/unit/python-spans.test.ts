// A Python function's, method's and class's lines end at its last statement, the line Python's own
// parser gives as `end_lineno`: a comment after the last statement, however it is indented, is no
// part of it. Every expectation is read off that rule, not off the graph.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile } from "../../src/extract.ts";
import { loadParsers, type Parsers } from "../../src/loader.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers(["python"]);
});

const PY = [
  "def plain():", // 1
  "    x = 1", // 2
  "    return x", // 3: plain's last statement
  "    # a trailing comment in the body", // 4
  "        # deeper", // 5
  "", // 6
  "def nested():", // 7
  "    if True:", // 8
  "        y = (", // 9
  "            2", // 10
  "        )", // 11: nested's last statement ends here
  "        # inside the if", // 12
  "    # after the if", // 13
  "", // 14
  "class Cart:", // 15
  "    def add(self):", // 16
  "        return 1", // 17: add's last statement
  "        # after add", // 18
  "", // 19
  "    @property", // 20
  "    def size(self):", // 21
  "        return 2", // 22: size's last statement, and the class's
  "        # after size", // 23
  "    # after the class body", // 24
  "", // 25
  "def kept():", // 26
  "    return 3  # a comment on the last line", // 27
  "", // 28
  "# a module comment", // 29
  "",
].join("\n");

const spans = (src: string): Record<string, [number, number]> =>
  Object.fromEntries(extractFile(parsers, "spans.py", "python", src).symbols.map((s) => [s.qualified_name, [s.start_line, s.end_line]]));

describe("a Python definition ends at its last statement", () => {
  test("a trailing indented comment is no part of a function, a method or a class", () => {
    const got = spans(PY);
    expect(got["plain"]).toEqual([1, 3]);
    expect(got["nested"]).toEqual([7, 11]);
    expect(got["Cart"]).toEqual([15, 22]);
    expect(got["Cart.add"]).toEqual([16, 17]);
    expect(got["Cart.size"]).toEqual([20, 22]);
  });

  test("a comment on the last statement's own line keeps the span on that line", () => {
    expect(spans(PY)["kept"]).toEqual([26, 27]);
  });

  test("overload stubs that are one node together end at the last stub's last statement", () => {
    const src = [
      "from typing import overload", // 1
      "", // 2
      "@overload", // 3
      "def f(x: int) -> int: ...", // 4
      "@overload", // 5
      "def f(x: str) -> str:", // 6
      "    ...", // 7: the last stub's last statement
      "    # after the stub", // 8
      "",
    ].join("\n");
    expect(spans(src)["f"]).toEqual([3, 7]);
  });
});
