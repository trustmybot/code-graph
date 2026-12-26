// capAnswer from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): for every answer
// it gives exactly what capAnswer in the deleted src/mcp/answer-cap.ts gave, but for a row that alone passes
// the cap, whose own lists are cut, and an object no row of which fits, answered by its note; frozen in
// tests/fixtures/expected/unit/native/answer-cap.json (tests/lib/frozen.ts), under the cap, just over it and far
// over it, for JSON answers cut at an item or a string and for text answers cut at a line or a
// character. Lengths count UTF-16 code units, so text outside the Basic Multilingual Plane is cut
// where JavaScript cuts it, never inside a surrogate pair. Each case also asserts the cut it names.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { capAnswerNative } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { ensureNativeAddon } from "./parity.ts";

/** The field a cut JSON answer names its cut in (ANSWER_CUT_FIELD of the deleted src/mcp/answer-cap.ts). */
const ANSWER_CUT_FIELD = "answer_cut";
/** The most characters a tool answers with (TOOL_ANSWER_CAP of the deleted src/mcp/answer-cap.ts). */
const TOOL_ANSWER_CAP = 20_000;

const frozen = frozenAnswers(import.meta.path);

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

beforeAll(() => {
  ensureNativeAddon();
});

type Input = Readonly<Record<string, unknown>>;

/** Asserts the native answer for `text` at `cap` is the TypeScript one, frozen as `name`, and returns it. */
function capParity(name: string, text: string, inputFields: readonly string[], cap: number, input: Input = {}): string {
  const answer = capAnswerNative(text, inputFields, cap, input);
  frozen.expect(`${name} at cap ${cap}`, answer);
  return answer;
}

/** Asserts parity at the answer's length (unchanged), one under it (just over the cap) and at `far` (far over it); returns the three answers. */
function capsParity(name: string, text: string, inputFields: readonly string[], far: number, input: Input = {}): { at: string; justOver: string; farOver: string } {
  const at = capParity(name, text, inputFields, text.length, input);
  expect(at).toBe(text);
  return { at, justOver: capParity(name, text, inputFields, text.length - 1, input), farOver: capParity(name, text, inputFields, far, input) };
}

const row = (i: number) => ({ id: i, name: `item ${i}`, path: `src/f${i}.ts`, line: i + 1 });
const emojiRow = (i: number) => ({ id: i, name: `😀 item ${i} 𝄞`, note: "é".repeat(i % 7) });

describe("capAnswer from the Rust addon on JSON answers", () => {
  test("an answer at the cap is unchanged, and one under the default cap too", () => {
    const text = JSON.stringify({ rows: [row(1)] });
    expect(capParity("one row", text, [], TOOL_ANSWER_CAP)).toBe(text);
    expect(capAnswerNative(text)).toBe(text);
  });

  test("a page cut at an item, its paging fields corrected from the offset it was asked at", () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(i));
    const text = JSON.stringify({ total: 200, offset: 40, rows, more: "160 more; ask again with offset 100", nextOffset: 100 });
    const { justOver, farOver } = capsParity("a page at offset 40", text, ["offset", "limit"], 900, { offset: 40 });
    for (const cut of [justOver, farOver]) {
      const answer = JSON.parse(cut) as Record<string, unknown>;
      expect(answer[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit [\d,]+ characters: left out the last \d+ of 60 items of "rows"\. Ask again with offset \d+ to read the rest/);
      expect(answer.more).toBe(`${200 - (answer.nextOffset as number)} more; ask again with offset ${answer.nextOffset}`);
    }
  });

  test("a page with a boolean more and no offset asked, and a page whose tool has no offset", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => emojiRow(i)), more: false });
    const paged = JSON.parse(capsParity("a page with a boolean more", text, ["offset"], 700).farOver) as Record<string, unknown>;
    expect(paged.more).toBe(true);
    expect(paged.nextOffset).toBeGreaterThan(0);
    const limited = JSON.parse(capsParity("a page with a boolean more, no offset", text, ["k"], 700).farOver) as Record<string, unknown>;
    expect(limited[ANSWER_CUT_FIELD]).toEndWith("Narrow the query, or lower k, to read the rest.");
    expect(limited.more).toBe(false);
  });

  test("a page with a count of the rows after it counts those the cut leaves out too", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => row(i)), offset: 5, limit: 40, more: 12 });
    const cut = JSON.parse(capsParity("a page with a count of the rows after it", text, ["offset", "limit"], 700, { offset: 5 }).farOver) as { rows: unknown[]; more: number; nextOffset: number };
    expect(cut.rows.length).toBeLessThan(40);
    expect(cut.more).toBe(5 + 40 + 12 - cut.nextOffset);
    expect(cut.nextOffset).toBe(5 + cut.rows.length);
  });

  test("an array answer and a nested list, which are not pages", () => {
    const array = JSON.stringify(Array.from({ length: 50 }, (_, i) => row(i)));
    expect(capsParity("an array answer", array, [], 600).farOver).toMatch(/\nAnswer cut to fit 600 characters: left out the last \d+ of 50 items of the answer\. Narrow the query to read the rest\.$/);
    const nested = JSON.stringify({ "2": "two", group: { "10": 1, "1": 2, rows: Array.from({ length: 50 }, (_, i) => row(i)) }, n: 1.5e21 });
    const cut = JSON.parse(capsParity("a nested list", nested, ["offset", "limit"], 600, { offset: 5 }).farOver) as Record<string, unknown>;
    expect(cut[ANSWER_CUT_FIELD]).toContain(' items of "group.rows". Ask again with a higher offset to read the rest');
    expect("nextOffset" in cut).toBe(false);
  });

  test("an answer whose longest string is cut at a line, and at a character outside the BMP", () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line ${i} 😀 ${"x".repeat(i % 13)}`).join("\n");
    const atLine = JSON.parse(capsParity("a long body of lines", JSON.stringify({ name: "doc", body: lines }), ["limit"], 900).farOver) as Record<string, unknown>;
    expect(atLine[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit 900 characters: cut "body" after \d+ of \d+ characters, leaving out \d+ of 80 lines\. Narrow the query, or lower limit, to read the rest\.$/);
    for (const far of [400, 401, 402, 403]) {
      const oneLine = capParity("a body of one line outside the BMP", JSON.stringify({ body: "😀𝄞".repeat(300) }), [], far);
      expect(JSON.parse(oneLine)[ANSWER_CUT_FIELD]).toContain("leaving out 1 of 1 lines");
    }
    expect(capsParity("a JSON string answer", JSON.stringify("a\nb\n".repeat(200)), [], 300).farOver).toMatch(/\nAnswer cut to fit 300 characters: cut the answer after \d+ of 800 characters/);
  });

  test("a page whose first item alone passes the cap keeps it with its longest string cut", () => {
    const items = [{ id: 0, body: "😀 a long line\n".repeat(200) }, row(1), row(2)];
    const cut = JSON.parse(capsParity("a page whose first item passes the cap", JSON.stringify({ items, offset: 7 }), ["offset"], 800, { offset: 7 }).farOver) as Record<string, unknown>;
    expect(cut[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit 800 characters: left out the last 2 of 3 items of "items", and cut "items\[0\]\.body" after \d+ of 3000 characters/);
    expect(cut.nextOffset).toBe(8);
    const alone = JSON.parse(capParity("that first item alone", JSON.stringify({ items: [items[0]] }), ["offset"], 600)) as Record<string, unknown>;
    expect(alone[ANSWER_CUT_FIELD]).toStartWith('Answer cut to fit 600 characters: cut "items[0].body" after ');
  });

  test("a page whose first item is a list too long for the cap keeps it with its own rows cut, and a cap too small for any row gives the note alone", () => {
    const numbers = Array.from({ length: 400 }, (_, i) => i);
    const text = JSON.stringify({ items: [numbers, numbers] });
    const cut = JSON.parse(capParity("two lists of numbers at offset 3", text, ["offset"], 450, { offset: 3 })) as { items: number[][]; nextOffset: number; answer_cut: string };
    expect(cut.items).toHaveLength(1);
    expect(cut.items[0]!.length).toBeGreaterThan(10);
    expect(cut.nextOffset).toBe(4);
    expect(cut.answer_cut).toContain('left out the last 1 of 2 items of "items" and the last ');
    const tooSmall = JSON.parse(capParity("two lists of numbers at offset 3", text, ["offset"], 120, { offset: 3 })) as Record<string, unknown>;
    expect(Object.keys(tooSmall)).toEqual([ANSWER_CUT_FIELD]);
    expect(tooSmall[ANSWER_CUT_FIELD]).toStartWith("Answer cut to fit 120 characters: ");
  });

  test("a page whose first item passes the cap however it is cut is answered empty", () => {
    const fields = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field ${i}`, i]));
    const skipped = JSON.parse(capParity("two items of many numbers at offset 3", JSON.stringify({ items: [fields, fields] }), ["offset"], 450, { offset: 3 })) as Record<string, unknown>;
    expect(skipped[ANSWER_CUT_FIELD]).toContain("the item at offset 3 alone passes the cap");
    expect(skipped.items).toEqual([]);
    expect(skipped.nextOffset).toBe(4);
  });

  test("an answer over the default cap names it with grouped digits", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => row(i)) });
    expect(text.length).toBeGreaterThan(TOOL_ANSWER_CAP);
    const cut = capAnswerNative(text, ["limit"]);
    frozen.expect("2000 rows at the default cap", cut);
    expect(cut).toContain("Answer cut to fit 20,000 characters:");
  });
});

describe("capAnswer from the Rust addon on text answers", () => {
  test("text cut at a line, with and without a trailing line break", () => {
    const text = Array.from({ length: 120 }, (_, i) => `  function    name${i}  src/f${i}.ts:${i}`).join("\n");
    const { justOver, farOver } = capsParity("120 lines of text", text, [], 500);
    expect(justOver).toMatch(/\nAnswer cut to fit [\d,]+ characters: left out the last \d+ of 120 lines \(\d+ characters\)\. Narrow the query to read the rest\.$/);
    expect(farOver).toContain("Answer cut to fit 500 characters: left out the last ");
    capsParity("120 lines of text and a line break", `${text}\n`, ["offset"], 500);
  });

  test("text outside the BMP cut at a line and at a character, never inside a surrogate pair", () => {
    const lines = Array.from({ length: 60 }, (_, i) => `${"😀".repeat(i % 5)} line ${i} 𝄞`).join("\n");
    capsParity("60 lines outside the BMP", lines, ["k"], 300);
    const oneLine = "😀".repeat(500);
    for (const far of [200, 201, 202, 203]) {
      const cut = capParity("one line outside the BMP", oneLine, [], far);
      expect(cut).toMatch(/\nAnswer cut to fit \d+ characters: left out the last 1 of 1 lines/);
      expect(cut.split("\n")[0]!.length % 2).toBe(0);
    }
  });

  test("text whose note alone passes the cap is the note alone", () => {
    expect(capParity("text whose note alone passes the cap", "a\nb\nc\n".repeat(20), [], 10)).toStartWith("Answer cut to fit 10 characters:");
  });
});
