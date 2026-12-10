// A file's language comes from GitHub Linguist's list (trustmybot/tmb#154): Linguist's strategies (file name, extension, interpreter, then its heuristics) name it, and a project's `.gitattributes` wins over them.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { fileLanguages, languageOf, moduleOfLanguages } from "../../../src/extract.ts";
import { LANGUAGES } from "../../../src/languages/registry.ts";
import { GitAttributes } from "../../../src/linguist/gitattributes.ts";
import { interpreterOf } from "../../../src/linguist/index.ts";
import { unreadLanguage } from "../../../src/languages/unread.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

describe("each language a module reads keeps its files", () => {
  test.each([
    ["web/shop.ts", "export const total = 1;\n", "typescript"],
    ["web/Cart.tsx", "export const Cart = () => <div/>;\n", "tsx"],
    ["web/basket.js", "module.exports = {};\n", "javascript"],
    ["web/basket.mjs", "export default 1;\n", "javascript"],
    ["web/basket.cjs", "module.exports = 1;\n", "javascript"],
    ["web/Row.jsx", "export const Row = () => <tr/>;\n", "javascript"],
    ["tools/sorter.py", "def sort_all():\n    pass\n", "python"],
    ["cmd/meter/main.go", "package main\n", "go"],
    ["src/org/acme/Meter.java", "class Meter {}\n", "java"],
    ["crates/meter/src/lib.rs", "pub fn read() {}\n", "rust"],
    ["native/meter.c", "int read(void) { return 0; }\n", "c"],
    ["native/meter.h", "int read(void);\n", "c"],
    ["native/meter_cxx.h", "namespace meter { class Gauge {}; }\n", "cpp"],
    ["native/gauge.cpp", "int main() {}\n", "cpp"],
    ["native/gauge.hpp", "class Gauge {};\n", "cpp"],
    ["ops/deploy.sh", "echo hi\n", "bash"],
    ["ops/deploy", "#!/usr/bin/env bash\necho hi\n", "bash"],
    ["ops/rotate", "#!/bin/sh\nexit 0\n", "bash"],
    ["perl/report.pl", "use strict;\nprint 1;\n", "perl"],
    ["perl/Report.pm", "package Report;\nuse strict;\n1;\n", "perl"],
    ["db/ledger.sql", "CREATE TABLE ledger (id INTEGER);\n", "sql"],
  ])("%s", (file, text, lang) => {
    expect(languageOf(file, () => text)).toBe(lang);
  });
});

describe("files no module reads get their Linguist language", () => {
  test.each([
    ["idl/meter.thrift", "Thrift"],
    ["idl/meter.proto", "Protocol Buffer"],
    ["styles/meter.scss", "SCSS"],
    ["api/meter.graphql", "GraphQL"],
  ])("%s is %s", (file, name) => {
    expect(fileLanguages(file, () => "")).toEqual([name]);
    expect(languageOf(file, () => "")).toBeNull();
  });

  test("a header with Objective-C in it is Objective-C, read by no module", () => {
    const text = "@interface Gauge : NSObject\n@end\n";
    expect(fileLanguages("ios/Gauge.h", () => text)).toEqual(["Objective-C"]);
    expect(languageOf("ios/Gauge.h", () => text)).toBeNull();
  });
});

describe("Linguist's order: file name, interpreter, ending, then the rules for a shared ending", () => {
  test("a name settles a file before anything else", () => {
    expect(fileLanguages("build/Makefile", () => "#!/usr/bin/env python3\n")).toEqual(["Makefile"]);
  });

  test("the interpreter comes before the ending", () => {
    expect(fileLanguages("tools/report.ts", () => "#!/usr/bin/env python3\nprint(1)\n")).toEqual(["Python"]);
    expect(languageOf("tools/report.ts", () => "#!/usr/bin/env python3\nprint(1)\n")).toBe("python");
  });

  test("an interpreter several languages share is narrowed by the ending", () => {
    expect(fileLanguages("tools/serve.ts", () => "#!/usr/bin/env bun\nexport {};\n")).toEqual(["TypeScript"]);
    expect(fileLanguages("tools/serve.js", () => "#!/usr/bin/env bun\nexport {};\n")).toEqual(["JavaScript"]);
  });

  test("with no name and no ending, the interpreter names it", () => {
    expect(languageOf("bin/run", () => "#!/usr/bin/env python3\nprint(1)\n")).toBe("python");
  });

  test("the ending names it, then a shared ending's rules", () => {
    expect(fileLanguages("api/meter.proto", () => "")).toEqual(["Protocol Buffer"]);
    expect(languageOf("legacy/report.pl", () => "use strict;\nprint 1;\n")).toBe("perl");
  });
});

describe("a file Linguist's rules settle nothing for", () => {
  test("is read as the language of a module among its languages", () => {
    const mod = "/*!\nShell completions.\n*/\n\npub(super) mod bash;\npub(super) mod fish;\n";
    expect(fileLanguages("crates/cli/src/complete/mod.rs", () => mod).length).toBeGreaterThan(1);
    expect(languageOf("crates/cli/src/complete/mod.rs", () => mod)).toBe("rust");
    expect(languageOf("legacy/sums.pl", () => "sub total {\n  return 0;\n}\n")).toBe("perl");
  });

  test("whose ending no module names as its own is named as one of its languages and not parsed", () => {
    for (const [file, text] of [
      ["web/header.inc", "x\n"],
      ["pkg/meter.spec", "x\n"],
      ["t/basic.t", "x\n"],
      ["cgi/form.cgi", "x\n"],
    ] as const) {
      const languages = fileLanguages(file, () => text);
      expect(languages.length).toBeGreaterThan(1);
      expect(languageOf(file, () => text)).toBeNull();
      expect(unreadLanguage(languages, file)).toBe(`one of ${languages.join(", ")}`);
    }
  });

  test("is read by the module that names its ending as its own, not by Linguist's first language", () => {
    expect(moduleOfLanguages("native/gauge.h", ["C++", "C"])).toBe("c");
    expect(moduleOfLanguages("native/gauge.hpp", ["C", "C++"])).toBe("cpp");
    expect(moduleOfLanguages("cgi/form.cgi", ["Perl", "Python", "Shell"])).toBeNull();
  });

  test("each ending belongs to one module", () => {
    const owners = new Map<string, string>();
    for (const module of LANGUAGES) {
      for (const ending of module.endings) {
        expect(owners.get(ending)).toBeUndefined();
        owners.set(ending, module.name);
      }
    }
    expect(owners.get(".rs")).toBe("rust");
    expect(owners.get(".ts")).toBe("typescript");
    expect(owners.get(".py")).toBe("python");
  });

  test("with no module among its languages, is named as one of them, never guessed", () => {
    const languages = fileLanguages("lib/facts.ecl", () => "x\n");
    expect(languages).toEqual(["ECL", "ECLiPSe"]);
    expect(languageOf("lib/facts.ecl", () => "x\n")).toBeNull();
    expect(unreadLanguage(languages, "lib/facts.ecl")).toBe("one of ECL, ECLiPSe");
  });
});

describe("a dialect keeps its module", () => {
  test.each([
    ["db/fn.sql", "CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END $$ LANGUAGE plpgsql;\n", "PLpgSQL"],
    ["db/proc.sql", "CREATE PROCEDURE p AS\nGO\n", "TSQL"],
    ["db/seq.sql", "SELECT ledger_seq.nextval FROM dual;\n", "PLSQL"],
    ["db/mod.sql", "ALTER MODULE ledger ADD PROCEDURE p();\n", "SQLPL"],
    ["db/plain.sql", "CREATE TABLE ledger (id INTEGER);\n", "SQL"],
  ])("%s is %s, read by the SQL module", (file, text, name) => {
    expect(fileLanguages(file, () => text)).toEqual([name]);
    expect(languageOf(file, () => text)).toBe("sql");
  });

  test("a dialect's other endings are not read", () => {
    expect(fileLanguages("db/fn.pgsql", () => "")).toEqual(["PLpgSQL"]);
    expect(languageOf("db/fn.pgsql", () => "")).toBeNull();
    expect(languageOf("db/body.pls", () => "")).toBeNull();
  });
});

describe("a file's interpreter", () => {
  test.each([
    ["#!/usr/bin/env bash\n", "bash"],
    ["#!/usr/bin/env -S python3 -u\n", "python3"],
    ["#!/usr/bin/python2.7\n", "python2"],
    ["#!/bin/sh\nexec ruby \"$0\" \"$@\"\n", "ruby"],
    ["echo no shebang\n", null],
  ])("%j", (text, interpreter) => {
    expect(interpreterOf(text)).toBe(interpreter);
  });
});

describe(".gitattributes", () => {
  const attributes = new GitAttributes(
    new Map([
      [".gitattributes", "*.tpl linguist-language=Python\nthird_party/** linguist-vendored\n"],
      ["web/.gitattributes", "*.js linguist-language=TypeScript\n"],
    ]),
  );

  test("linguist-language names a file's language", () => {
    expect(languageOf("views/page.tpl", () => "def page():\n    pass\n", attributes.of("views/page.tpl"))).toBe("python");
    expect(languageOf("web/app.js", () => "", attributes.of("web/app.js"))).toBe("typescript");
    expect(languageOf("app.js", () => "", attributes.of("app.js"))).toBe("javascript");
  });

  test("a deeper file and a later line win", () => {
    const deeper = new GitAttributes(
      new Map([
        [".gitattributes", "*.inc linguist-language=C\n*.inc linguist-language=Perl\n"],
        ["sub/.gitattributes", "*.inc linguist-language=Python\n"],
      ]),
    );
    expect(deeper.of("a.inc")["linguist-language"]).toBe("Perl");
    expect(deeper.of("sub/b.inc")["linguist-language"]).toBe("Python");
  });
});
