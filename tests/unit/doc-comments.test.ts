// A decorated symbol's doc comment sits above its first decorator (trustmybot/tmb#319), in every
// language that has decorators: the graph finds it there for a class and for a method, and a
// comment inside a class before its first statement belongs to that statement, not to the
// class's signature.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile, loadParsers, type Parsers } from "./helpers/extract-native.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

let parsers: Parsers;
beforeAll(async () => {
  parsers = await loadParsers();
});

const lines = (...l: string[]) => `${l.join("\n")}\n`;

/** Each symbol's doc and signature, by its qualified name. */
function docs(file: string, lang: string, src: string): Record<string, { doc: string; signature: string }> {
  const out: Record<string, { doc: string; signature: string }> = {};
  for (const s of extractFile(parsers, file, lang, src).symbols) out[s.qualified_name] = { doc: s.doc, signature: s.signature };
  return out;
}

describe("a doc comment above the first decorator", () => {
  test("TypeScript: a decorated class and a decorated method", () => {
    const got = docs(
      "src/box.ts",
      "typescript",
      lines(
        "/** A form. */",
        "@comp()",
        "export class Form {}",
        "",
        "class Box {",
        "  /** The total of the box. */",
        "  @cache()",
        "  @logged",
        "  total(): number {",
        "    return 1;",
        "  }",
        "",
        "  /** Not this one. */",
        "",
        "  @cache()",
        "  spaced(): number {",
        "    return 2;",
        "  }",
        "}",
      ),
    );
    expect(got.Form).toEqual({ doc: "A form.", signature: "class Form" });
    expect(got["Box.total"]).toEqual({ doc: "The total of the box.", signature: "total(): number" });
    // A blank line between the comment and the first decorator still means no doc.
    expect(got["Box.spaced"]!.doc).toBe("");
  });

  test("JavaScript: a decorated class and a decorated method", () => {
    const got = docs(
      "src/box.js",
      "javascript",
      lines(
        "/** A form. */",
        "@comp()",
        "export class Form {}",
        "",
        "class Box {",
        "  /** The total of the box. */",
        "  @cache()",
        "  total() {",
        "    return 1;",
        "  }",
        "}",
      ),
    );
    expect(got.Form).toEqual({ doc: "A form.", signature: "class Form" });
    expect(got["Box.total"]).toEqual({ doc: "The total of the box.", signature: "@cache() total()" });
  });

  test("Python: a decorated class and decorated methods, a docstring still winning", () => {
    const got = docs(
      "tools/box.py",
      "python",
      lines(
        "# A box.",
        "@dataclass",
        "class Box:",
        "    # The total.",
        "    @cache",
        "    @logged",
        "    def total(self):",
        "        return 1",
        "",
        "    # Not the doc.",
        "    @cache",
        "    def second(self):",
        '        """The docstring."""',
        "        return 2",
        "",
        "    # Not this one.",
        "",
        "    @cache",
        "    def spaced(self):",
        "        return 3",
      ),
    );
    expect(got.Box).toEqual({ doc: "A box.", signature: "class Box:" });
    expect(got["Box.total"]).toEqual({ doc: "The total.", signature: "def total(self):" });
    expect(got["Box.second"]).toEqual({ doc: "The docstring.", signature: "def second(self):" });
    expect(got["Box.spaced"]!.doc).toBe("");
  });

  test("Java: a decorated class and a decorated method", () => {
    const got = docs(
      "src/A.java",
      "java",
      lines(
        "/** An entity. */",
        "@Entity",
        "class A {",
        "  /** Runs it. */",
        "  @Override",
        "  public void run() {}",
        "}",
      ),
    );
    expect(got.A).toEqual({ doc: "An entity.", signature: "@Entity class A" });
    expect(got["A.run"]).toEqual({ doc: "Runs it.", signature: "@Override public void run()" });
  });
});

// A comment at the end of a line that holds code is a note on that line, never the doc of the
// symbol on the next line (trustmybot/code-graph#10); a comment alone on its line still is.
describe("a trailing comment on a line of code is no doc", () => {
  test("Python: after a class header and after a statement", () => {
    const got = docs(
      "src/a.py",
      "python",
      lines(
        "class A(Base):  # pragma: no cover",
        "    def f(self):",
        "        return 1",
        "",
        "x = 1  # note",
        "def g():",
        "    return 2",
        "",
        "# The h function.",
        "def h():",
        "    return 3",
      ),
    );
    expect(got["A.f"]!.doc).toBe("");
    expect(got.g!.doc).toBe("");
    expect(got.h!.doc).toBe("The h function.");
  });

  test("TypeScript: after a statement and after a class field", () => {
    const got = docs(
      "src/a.ts",
      "typescript",
      lines(
        "const x = 1; // note",
        "function g() {}",
        "",
        "class K {",
        "  a = 1; // trail",
        "  m() {}",
        "  // The n method.",
        "  n() {}",
        "}",
        "",
        "// The h function,",
        "// on two lines.",
        "function h() {}",
      ),
    );
    expect(got.g!.doc).toBe("");
    expect(got["K.m"]!.doc).toBe("");
    expect(got["K.n"]!.doc).toBe("The n method.");
    expect(got.h!.doc).toBe("The h function, on two lines.");
  });

  test("Go: after a statement", () => {
    const got = docs(
      "src/a.go",
      "go",
      lines(
        "package a",
        "",
        "var x = 1 // note",
        "func G() {}",
        "",
        "// H does it.",
        "func H() {}",
      ),
    );
    expect(got["a.G"]?.doc ?? got.G!.doc).toBe("");
    expect(got["a.H"]?.doc ?? got.H!.doc).toBe("H does it.");
  });

  test("Java: after a field", () => {
    const got = docs(
      "src/K.java",
      "java",
      lines(
        "class K {",
        "  int a = 1; // trail",
        "  void m() {}",
        "  /** Runs n. */",
        "  void n() {}",
        "}",
      ),
    );
    expect(got["K.m"]!.doc).toBe("");
    expect(got["K.n"]!.doc).toBe("Runs n.");
  });

  test("bash: after a command", () => {
    const got = docs(
      "src/a.sh",
      "bash",
      lines(
        "x=1 # note",
        "g() { echo; }",
        "",
        "# The h function.",
        "h() { echo; }",
      ),
    );
    expect(got.g!.doc).toBe("");
    expect(got.h!.doc).toBe("The h function.");
  });

  test("C: after a declaration", () => {
    const got = docs(
      "src/a.c",
      "c",
      lines(
        "int x = 1; // note",
        "void g(void) {}",
        "",
        "/* The h function. */",
        "void h(void) {}",
      ),
    );
    expect(got.g!.doc).toBe("");
    expect(got.h!.doc).toBe("The h function.");
  });
});
