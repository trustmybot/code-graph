// What a refreeze does (tests/lib/frozen.ts): without CODE_GRAPH_FREEZE=1 a case whose Rust answer
// moved fails against its saved answer and the file stays; with it the file is rewritten to the new
// answer and the case passes, so the next plain run passes too.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DIGEST_OVER, frozenAnswers } from "../../lib/frozen.ts";

/** A test file under tests/ whose saved answers live in the scratch folder, never in tests/fixtures. */
const TEST_FILE = path.join(import.meta.dir, "frozen-subject.test.ts");

let scratch: string;
let file: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "code-graph-frozen-"));
  file = path.join(scratch, "unit", "native", "frozen-subject.json");
  mkdirSync(path.dirname(file), { recursive: true });
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

/** The subject's answers as a plain run reads them. */
const reading = () => frozenAnswers(TEST_FILE, { expectedDir: scratch, freezing: false });

/** The subject's answers as a run with CODE_GRAPH_FREEZE=1 sees them. */
const freezing = () => frozenAnswers(TEST_FILE, { expectedDir: scratch, freezing: true });

describe("frozenAnswers", () => {
  test("a case whose answer moved fails without the flag, and its file stays", () => {
    const before = `{\n  "a case": {"count":1}\n}\n`;
    writeFileSync(file, before);
    expect(() => reading().expect("a case", { count: 2 })).toThrow();
    expect(reading().expect("a case", { count: 1 })).toEqual({ count: 1 });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a case with no saved answer fails without the flag", () => {
    expect(() => reading().expect("new case", 1)).toThrow(/no frozen answer for case "new case"/);
  });

  test("with the flag the file is rewritten to the new answer and the run passes", () => {
    writeFileSync(file, `{\n  "a case": {"count":1},\n  "b case": "kept"\n}\n`);
    expect(freezing().expect("a case", { count: 2 })).toEqual({ count: 2 });
    // Sorted, one case a line; a case this run did not reach keeps its answer.
    expect(readFileSync(file, "utf8")).toBe(`{\n  "a case": {"count":2},\n  "b case": "kept"\n}\n`);
    expect(reading().expect("a case", { count: 2 })).toEqual({ count: 2 });
  });

  test("with the flag a new case is added in its sorted place", () => {
    writeFileSync(file, `{\n  "b case": 2\n}\n`);
    freezing().expect("a case", 1);
    expect(readFileSync(file, "utf8")).toBe(`{\n  "a case": 1,\n  "b case": 2\n}\n`);
  });

  test("a long answer is saved as its digest and length, and compared by them", () => {
    const long = "x".repeat(DIGEST_OVER + 1);
    freezing().expect("long", long);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, { $sha256: string; $length: number }>;
    expect(saved.long!.$length).toBe(DIGEST_OVER + 3);
    expect(saved.long!.$sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(reading().expect("long", long)).toBe(long);
    expect(() => reading().expect("long", `${long}y`)).toThrow();
  });

  test("freezing one case twice with different answers is refused", () => {
    const answers = freezing();
    answers.expect("twice", 1);
    expect(() => answers.expect("twice", 2)).toThrow(/frozen twice with different answers/);
  });

  test("a value is only read, also when freezing", () => {
    const before = `{\n  "a pin": "1.2.3"\n}\n`;
    writeFileSync(file, before);
    expect(freezing().value<string>("a pin")).toBe("1.2.3");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(() => freezing().value("missing")).toThrow(/no frozen answer/);
  });
});
