// capAnswer from the Rust addon (docs/RUST_MIGRATION.md, "Step 1: the read side"): for every answer
// it gives exactly what capAnswer in src/mcp/answer-cap.ts gives, under the cap, just over it and far
// over it, for JSON answers cut at an item or a string and for text answers cut at a line or a
// character. Lengths count UTF-16 code units, so text outside the Basic Multilingual Plane is cut
// where JavaScript cuts it, never inside a surrogate pair. Each case also asserts the cut it names.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ANSWER_CUT_FIELD, capAnswer, TOOL_ANSWER_CAP } from "../../../src/mcp/answer-cap.ts";
import { capAnswerNative } from "../../../src/native/index.ts";
import { ensureNativeAddon } from "./parity.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(60_000);

beforeAll(() => {
  ensureNativeAddon();
});

type Input = Readonly<Record<string, unknown>>;

/** Asserts both sides give the same answer for `text` at `cap`, and returns it. */
function capParity(text: string, inputFields: readonly string[], cap: number, input: Input = {}): string {
  const expected = capAnswer(text, inputFields, cap, input);
  expect(capAnswerNative(text, inputFields, cap, input)).toBe(expected);
  return expected;
}

/** Asserts parity at the answer's length (unchanged), one under it (just over the cap) and at `far` (far over it); returns the three answers. */
function capsParity(text: string, inputFields: readonly string[], far: number, input: Input = {}): { at: string; justOver: string; farOver: string } {
  const at = capParity(text, inputFields, text.length, input);
  expect(at).toBe(text);
  return { at, justOver: capParity(text, inputFields, text.length - 1, input), farOver: capParity(text, inputFields, far, input) };
}

const row = (i: number) => ({ id: i, name: `item ${i}`, path: `src/f${i}.ts`, line: i + 1 });
const emojiRow = (i: number) => ({ id: i, name: `😀 item ${i} 𝄞`, note: "é".repeat(i % 7) });

describe("capAnswer from the Rust addon on JSON answers", () => {
  test("an answer at the cap is unchanged, and one under the default cap too", () => {
    const text = JSON.stringify({ rows: [row(1)] });
    expect(capParity(text, [], TOOL_ANSWER_CAP)).toBe(text);
    expect(capAnswerNative(text)).toBe(capAnswer(text));
  });

  test("a page cut at an item, its paging fields corrected from the offset it was asked at", () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(i));
    const text = JSON.stringify({ total: 200, offset: 40, rows, more: "160 more; ask again with offset 100", nextOffset: 100 });
    const { justOver, farOver } = capsParity(text, ["offset", "limit"], 900, { offset: 40 });
    for (const cut of [justOver, farOver]) {
      const answer = JSON.parse(cut) as Record<string, unknown>;
      expect(answer[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit [\d,]+ characters: left out the last \d+ of 60 items of "rows"\. Ask again with offset \d+ to read the rest/);
      expect(answer.more).toBe(`${200 - (answer.nextOffset as number)} more; ask again with offset ${answer.nextOffset}`);
    }
  });

  test("a page with a boolean more and no offset asked, and a page whose tool has no offset", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => emojiRow(i)), more: false });
    const paged = JSON.parse(capsParity(text, ["offset"], 700).farOver) as Record<string, unknown>;
    expect(paged.more).toBe(true);
    expect(paged.nextOffset).toBeGreaterThan(0);
    const limited = JSON.parse(capsParity(text, ["k"], 700).farOver) as Record<string, unknown>;
    expect(limited[ANSWER_CUT_FIELD]).toEndWith("Narrow the query, or lower k, to read the rest.");
    expect(limited.more).toBe(false);
  });

  test("an array answer and a nested list, which are not pages", () => {
    const array = JSON.stringify(Array.from({ length: 50 }, (_, i) => row(i)));
    expect(capsParity(array, [], 600).farOver).toMatch(/\nAnswer cut to fit 600 characters: left out the last \d+ of 50 items of the answer\. Narrow the query to read the rest\.$/);
    const nested = JSON.stringify({ "2": "two", group: { "10": 1, "1": 2, rows: Array.from({ length: 50 }, (_, i) => row(i)) }, n: 1.5e21 });
    const cut = JSON.parse(capsParity(nested, ["offset", "limit"], 600, { offset: 5 }).farOver) as Record<string, unknown>;
    expect(cut[ANSWER_CUT_FIELD]).toContain(' items of "group.rows". Ask again with a higher offset to read the rest');
    expect("nextOffset" in cut).toBe(false);
  });

  test("an answer whose longest string is cut at a line, and at a character outside the BMP", () => {
    const lines = Array.from({ length: 80 }, (_, i) => `line ${i} 😀 ${"x".repeat(i % 13)}`).join("\n");
    const atLine = JSON.parse(capsParity(JSON.stringify({ name: "doc", body: lines }), ["limit"], 900).farOver) as Record<string, unknown>;
    expect(atLine[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit 900 characters: cut "body" after \d+ of \d+ characters, leaving out \d+ of 80 lines\. Narrow the query, or lower limit, to read the rest\.$/);
    for (const far of [400, 401, 402, 403]) {
      const oneLine = capParity(JSON.stringify({ body: "😀𝄞".repeat(300) }), [], far);
      expect(JSON.parse(oneLine)[ANSWER_CUT_FIELD]).toContain("leaving out 1 of 1 lines");
    }
    expect(capsParity(JSON.stringify("a\nb\n".repeat(200)), [], 300).farOver).toMatch(/\nAnswer cut to fit 300 characters: cut the answer after \d+ of 800 characters/);
  });

  test("a page whose first item alone passes the cap keeps it with its longest string cut", () => {
    const items = [{ id: 0, body: "😀 a long line\n".repeat(200) }, row(1), row(2)];
    const cut = JSON.parse(capsParity(JSON.stringify({ items, offset: 7 }), ["offset"], 800, { offset: 7 }).farOver) as Record<string, unknown>;
    expect(cut[ANSWER_CUT_FIELD]).toMatch(/^Answer cut to fit 800 characters: left out the last 2 of 3 items of "items", and cut "items\[0\]\.body" after \d+ of 3000 characters/);
    expect(cut.nextOffset).toBe(8);
    const alone = JSON.parse(capParity(JSON.stringify({ items: [items[0]] }), ["offset"], 600)) as Record<string, unknown>;
    expect(alone[ANSWER_CUT_FIELD]).toStartWith('Answer cut to fit 600 characters: cut "items[0].body" after ');
  });

  test("a page whose first item passes the cap however it is cut is answered empty, and one too long for that note falls back", () => {
    const numbers = Array.from({ length: 400 }, (_, i) => i);
    const skipped = JSON.parse(capParity(JSON.stringify({ items: [numbers, numbers] }), ["offset"], 450, { offset: 3 })) as Record<string, unknown>;
    expect(skipped[ANSWER_CUT_FIELD]).toContain("the item at offset 3 alone passes the cap");
    expect(skipped.items).toEqual([]);
    const tooSmall = capParity(JSON.stringify({ items: [numbers, numbers] }), ["offset"], 120, { offset: 3 });
    expect(tooSmall).toMatch(/Answer cut to fit 120 characters: left out the last \d+ of \d+ lines/);
  });

  test("an answer over the default cap names it with grouped digits", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => row(i)) });
    expect(text.length).toBeGreaterThan(TOOL_ANSWER_CAP);
    expect(capAnswerNative(text, ["limit"])).toBe(capAnswer(text, ["limit"]));
    expect(capAnswer(text, ["limit"])).toContain("Answer cut to fit 20,000 characters:");
  });
});

describe("capAnswer from the Rust addon on text answers", () => {
  test("text cut at a line, with and without a trailing line break", () => {
    const text = Array.from({ length: 120 }, (_, i) => `  function    name${i}  src/f${i}.ts:${i}`).join("\n");
    const { justOver, farOver } = capsParity(text, [], 500);
    expect(justOver).toMatch(/\nAnswer cut to fit [\d,]+ characters: left out the last \d+ of 120 lines \(\d+ characters\)\. Narrow the query to read the rest\.$/);
    expect(farOver).toContain("Answer cut to fit 500 characters: left out the last ");
    capsParity(`${text}\n`, ["offset"], 500);
  });

  test("text outside the BMP cut at a line and at a character, never inside a surrogate pair", () => {
    const lines = Array.from({ length: 60 }, (_, i) => `${"😀".repeat(i % 5)} line ${i} 𝄞`).join("\n");
    capsParity(lines, ["k"], 300);
    const oneLine = "😀".repeat(500);
    for (const far of [200, 201, 202, 203]) {
      const cut = capParity(oneLine, [], far);
      expect(cut).toMatch(/\nAnswer cut to fit \d+ characters: left out the last 1 of 1 lines/);
      expect(cut.split("\n")[0]!.length % 2).toBe(0);
    }
  });

  test("text whose note alone passes the cap is the note alone", () => {
    expect(capParity("a\nb\nc\n".repeat(20), [], 10)).toStartWith("Answer cut to fit 10 characters:");
  });
});
