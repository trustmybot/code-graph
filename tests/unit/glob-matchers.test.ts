// A path pattern is compiled into a matcher once: globMatcher keeps one matcher per pattern string,
// so working out the areas of many paths against several areas compiles each pattern once.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { type Area, areasByPattern } from "../../src/knowledge/areas.ts";
import { globMatcher, globPatternsCompiled } from "../../src/knowledge/glob.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

function area(name: string, include: string[], exclude: string[] = []): Area {
  return { id: name, name, purpose: "", parent: null, include, exclude, placements: [], builtin: false, status: "ok", statusReason: null, files: 0, filesWhenWritten: 0, checkedSha: null, updatedAt: "" };
}

describe("globMatcher", () => {
  test("returns the same matcher function for the same pattern string", () => {
    expect(globMatcher("cache-same/**/*.ts")).toBe(globMatcher("cache-same/**/*.ts"));
  });

  test("matchers of different patterns answer by their own pattern", () => {
    const ts = globMatcher("cache-own/**/*.ts");
    const md = globMatcher("cache-own/**/*.md");
    expect(ts).not.toBe(md);
    expect(ts("cache-own/a/b.ts")).toBe(true);
    expect(ts("cache-own/a/b.md")).toBe(false);
    expect(md("cache-own/a/b.md")).toBe(true);
    expect(md("cache-own/a/b.ts")).toBe(false);
    // Asking again after another pattern still answers by the first.
    expect(globMatcher("cache-own/**/*.ts")("cache-own/x.ts")).toBe(true);
    expect(globMatcher("cache-own/**/*.ts")("cache-own/x.md")).toBe(false);
  });

  test("a new pattern is compiled once, however often it is asked for", () => {
    const before = globPatternsCompiled();
    for (let i = 0; i < 10; i++) globMatcher("cache-once/*.ts");
    expect(globPatternsCompiled() - before).toBe(1);
  });
});

describe("areasByPattern", () => {
  test("working out the areas of many paths against several areas compiles each pattern once", () => {
    const areas = [area("billing", ["count-billing", "count-shared/*.ts"], ["count-billing/legacy"]), area("login", ["count-login/**"]), area("docs", ["count-docs/*.md"])];
    const paths = Array.from({ length: 50 }, (_, i) => [`count-billing/f${i}.ts`, `count-billing/legacy/f${i}.ts`, `count-login/a/f${i}.ts`, `count-docs/f${i}.md`, `count-shared/f${i}.ts`]).flat();
    const patterns = new Set(areas.flatMap((a) => [...a.include, ...a.exclude]));
    const before = globPatternsCompiled();
    const out = areasByPattern(areas, paths);
    expect(globPatternsCompiled() - before).toBe(patterns.size);
    // A second pass compiles nothing more.
    areasByPattern(areas, paths);
    expect(globPatternsCompiled() - before).toBe(patterns.size);
    expect(out.get("count-billing/f1.ts")).toEqual(["billing"]);
    expect(out.get("count-billing/legacy/f1.ts")).toEqual([]);
    expect(out.get("count-login/a/f1.ts")).toEqual(["login"]);
    expect(out.get("count-docs/f1.md")).toEqual(["docs"]);
    expect(out.get("count-shared/f1.ts")).toEqual(["billing"]);
  });
});
