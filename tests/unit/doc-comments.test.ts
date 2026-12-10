// A decorated symbol's doc comment sits above its first decorator (trustmybot/tmb#319), in every
// language that has decorators: the graph finds it there for a class and for a method, and a
// comment inside a class before its first statement belongs to that statement, not to the
// class's signature.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { extractFile } from "../../src/extract.ts";
import { loadParsers, type Parsers } from "../../src/loader.ts";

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
