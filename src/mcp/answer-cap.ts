// The cap on each tool's answer: an answer over it reaches the agent cut at an item or line
// boundary, with a note that says what was left out and how to get the rest (as tmb 2ac0641,
// src/engine/tools/answer-cap.ts).

/** The most characters (JavaScript string length) a tool's answer may hold, its note included. */
export const TOOL_ANSWER_CAP = 20_000;

/** The field a cut JSON object answer carries its note in. */
export const ANSWER_CUT_FIELD = "answer_cut";

/** Input fields that let an agent page through a tool's answer or ask for fewer items. */
const PAGING_FIELDS = ["offset", "limit", "k"] as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Step = string | number;

/** The answer fields a paged handler writes for the next page: its offset, and its hint that more are left. */
const NEXT_OFFSET_FIELD = "nextOffset";
const MORE_FIELD = "more";

/**
 * The answer as the agent receives it: unchanged at or under the cap, else cut to fit it with a note.
 * `inputFields` are the tool's input field names, so the note can point at its paging or limit field;
 * `input` is the call's input, so a cut page's next offset follows from the offset it was asked at.
 */
export function capAnswer(
  text: string,
  inputFields: readonly string[] = [],
  cap: number = TOOL_ANSWER_CAP,
  input: Readonly<Record<string, unknown>> = {},
): string {
  if (text.length <= cap) return text;
  const howToRest = restAdvice(inputFields);
  const pageOffset = inputFields.includes("offset") ? (typeof input.offset === "number" ? input.offset : 0) : null;
  let root: Json;
  try {
    root = JSON.parse(text) as Json;
  } catch {
    return cutPlainText(text, howToRest, cap);
  }
  return cutArray(root, howToRest, pageOffset, cap) ?? cutString(root, howToRest, cap) ?? cutPlainText(text, howToRest, cap);
}

function restAdvice(inputFields: readonly string[]): string {
  const paging = PAGING_FIELDS.filter((field) => inputFields.includes(field));
  if (paging.includes("offset")) return "Ask again with a higher offset to read the rest, or narrow the query.";
  if (paging.length > 0) return `Narrow the query, or lower ${paging[0]}, to read the rest.`;
  return "Narrow the query to read the rest.";
}

function header(cap: number): string {
  return `Answer cut to fit ${cap.toLocaleString("en-US")} characters:`;
}

function fieldName(path: readonly Step[]): string {
  if (path.length === 0) return "the answer";
  const name = path.map((step, index) => (typeof step === "number" ? `[${step}]` : index === 0 ? step : `.${step}`)).join("");
  return `"${name}"`;
}

/** The answer with `value` at `path` and the note added: a field of an object answer, else a trailing line. */
function render(root: Json, path: readonly Step[], value: Json, note: string): string {
  const replaced = replaceAt(root, path, value);
  if (replaced !== null && typeof replaced === "object" && !Array.isArray(replaced)) {
    return JSON.stringify({ ...replaced, [ANSWER_CUT_FIELD]: note });
  }
  return `${JSON.stringify(replaced)}\n${note}`;
}

function replaceAt(root: Json, path: readonly Step[], value: Json): Json {
  if (path.length === 0) return value;
  const [step, ...rest] = path;
  if (Array.isArray(root)) {
    const copy = root.slice();
    copy[step as number] = replaceAt(root[step as number] as Json, rest, value);
    return copy;
  }
  const object = root as { [key: string]: Json };
  return { ...object, [step as string]: replaceAt(object[step as string] as Json, rest, value) };
}

/** Every value of the given kind in the answer, with its path. */
function* walk(value: Json, path: Step[] = []): Generator<{ path: Step[]; value: Json }> {
  yield { path, value };
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) yield* walk(value[index] as Json, [...path, index]);
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) yield* walk(child, [...path, key]);
  }
}

/** The largest count in [0, high] for which `fits` holds, given it holds for every smaller count; -1 when none. */
function largestFitting(high: number, fits: (count: number) => boolean): number {
  let low = 0;
  let best = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** True when the array at `path` is the answer's page: the answer itself, or a top-level field of an object answer. */
function isPageList(root: Json, path: readonly Step[]): boolean {
  return path.length === 0 || (path.length === 1 && root !== null && typeof root === "object" && !Array.isArray(root));
}

/**
 * The object answer's paging fields corrected for a page that now ends at `next`: nextOffset is set,
 * a boolean more becomes true, and a string more names the new offset and, with a total, the count left.
 */
function correctPaging(root: Json, next: number): Json {
  if (root === null || typeof root !== "object" || Array.isArray(root)) return root;
  const corrected: { [key: string]: Json } = { ...root, [NEXT_OFFSET_FIELD]: next };
  const more = root[MORE_FIELD];
  if (typeof more === "boolean") corrected[MORE_FIELD] = true;
  if (typeof more === "string") {
    const total = root.total;
    const counted = typeof total === "number" ? more.replace(/^\d+(?= more\b)/, String(total - next)) : more;
    corrected[MORE_FIELD] = counted.replace(/\boffset \d+/g, `offset ${next}`);
  }
  return corrected;
}

/** Drops items from the end of the answer's largest array until it fits; null when no cut of it fits. */
function cutArray(root: Json, howToRest: string, pageOffset: number | null, cap: number): string | null {
  let largest: { path: Step[]; items: Json[]; size: number } | null = null;
  for (const { path, value } of walk(root)) {
    if (!Array.isArray(value) || value.length === 0) continue;
    const size = JSON.stringify(value).length;
    if (largest === null || size > largest.size) largest = { path, items: value, size };
  }
  if (largest === null) return null;
  const { path, items } = largest;
  const paged = pageOffset !== null && isPageList(root, path);
  const attempt = (kept: number): string => {
    const next = paged ? pageOffset + kept : 0;
    const rest = paged ? `Ask again with offset ${next} to read the rest, or narrow the query.` : howToRest;
    const note = `${header(cap)} left out the last ${items.length - kept} of ${items.length} items of ${fieldName(path)}. ${rest}`;
    return render(paged ? correctPaging(root, next) : root, path, items.slice(0, kept), note);
  };
  const kept = largestFitting(items.length - 1, (count) => attempt(count).length <= cap);
  if (kept === 0 && paged) return cutFirstItem(root, path, items, pageOffset, cap);
  return kept < 0 ? null : attempt(kept);
}

/**
 * A page whose first item alone passes the cap: that item is kept with its longest string cut, so the
 * next offset still moves past it and a pager never asks for the same page again. When even that cut
 * does not fit, the page is answered empty with the item skipped; null when not even that fits.
 */
function cutFirstItem(root: Json, path: readonly Step[], items: Json[], pageOffset: number, cap: number): string | null {
  const first = items[0] as Json;
  const longest = longestString(first);
  if (longest === null) return skipFirstItem(root, path, items, pageOffset, cap);
  const { text } = longest;
  const next = pageOffset + 1;
  const page = replaceAt(correctPaging(root, next), path, [first]);
  const stringPath = [...path, 0, ...longest.path];
  const leftItems = items.length - 1;
  const itemsCut = leftItems > 0 ? `left out the last ${leftItems} of ${items.length} items of ${fieldName(path)}, and ` : "";
  const attempt = (end: number): string => {
    const note = `${header(cap)} ${itemsCut}cut ${fieldName(stringPath)} after ${end} of ${text.length} characters, leaving out ${text.length - end} characters. Read the cut text by narrowing the query or by reading that item on its own; ask again with offset ${next} to read the next items.`;
    return render(page, stringPath, text.slice(0, end), note);
  };
  const end = cutPoint(text, (candidate) => attempt(candidate).length <= cap);
  return end < 0 ? skipFirstItem(root, path, items, pageOffset, cap) : attempt(end);
}

/** An empty page whose next offset moves past the first item, which passes the cap however it is cut; null when it does not fit. */
function skipFirstItem(root: Json, path: readonly Step[], items: Json[], pageOffset: number, cap: number): string | null {
  const next = pageOffset + 1;
  const note = `${header(cap)} left out the last ${items.length} of ${items.length} items of ${fieldName(path)}: the item at offset ${pageOffset} alone passes the cap. Read that item by narrowing the query or by reading it with its own tool; ask again with offset ${next} to read the next items.`;
  const answer = render(correctPaging(root, next), path, [], note);
  return answer.length <= cap ? answer : null;
}

/** Cuts the answer's longest string at a line boundary until it fits; null when no cut of it fits. */
function cutString(root: Json, howToRest: string, cap: number): string | null {
  const longest = longestString(root);
  if (longest === null) return null;
  const { path, text } = longest;
  const attempt = (end: number): string => render(root, path, text.slice(0, end), stringNote(text, end, path, howToRest, cap));
  const end = cutPoint(text, (candidate) => attempt(candidate).length <= cap);
  return end < 0 ? null : attempt(end);
}

/** The longest string in `value`, with its path from `value`; the first in walk order on a tie, null when none. */
function longestString(value: Json): { path: Step[]; text: string } | null {
  let longest: { path: Step[]; text: string } | null = null;
  for (const found of walk(value)) {
    if (typeof found.value === "string" && (longest === null || found.value.length > longest.text.length)) longest = { path: found.path, text: found.value };
  }
  return longest;
}

function stringNote(text: string, end: number, path: readonly Step[], howToRest: string, cap: number): string {
  const total = lineCount(text);
  const left = total - lineCount(text.slice(0, end)) + (end > 0 && text[end - 1] !== "\n" ? 1 : 0);
  return `${header(cap)} cut ${fieldName(path)} after ${end} of ${text.length} characters, leaving out ${left} of ${total} lines. ${howToRest}`;
}

/** A plain-text answer cut at a line boundary, with the note as its last line. */
function cutPlainText(text: string, howToRest: string, cap: number): string {
  const attempt = (end: number): string => {
    const kept = text.slice(0, end);
    const left = lineCount(text) - lineCount(kept) + (end > 0 && text[end - 1] !== "\n" ? 1 : 0);
    const note = `${header(cap)} left out the last ${left} of ${lineCount(text)} lines (${text.length - end} characters). ${howToRest}`;
    return kept.endsWith("\n") || kept === "" ? `${kept}${note}` : `${kept}\n${note}`;
  };
  const end = cutPoint(text, (candidate) => attempt(candidate).length <= cap);
  return attempt(Math.max(end, 0));
}

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * The longest prefix length of `text` that fits: just after a line break when one fits, else at a
 * character (never inside a surrogate pair) when even the first line does not; -1 when nothing fits.
 */
function cutPoint(text: string, fits: (end: number) => boolean): number {
  const breaks: number[] = [];
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) breaks.push(index + 1);
  const atLine = largestFitting(breaks.length - 1, (count) => fits(breaks[count] as number));
  if (atLine >= 0) return breaks[atLine] as number;
  const atCharacter = largestFitting(text.length, (end) => fits(safeEnd(text, end)));
  return atCharacter < 0 ? -1 : safeEnd(text, atCharacter);
}

function safeEnd(text: string, end: number): number {
  const code = text.charCodeAt(end - 1);
  return end > 0 && code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}
