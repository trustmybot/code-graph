// An answer with the values that change from run to run named by placeholders, so it can be compared
// with an answer frozen in an earlier run (tests/lib/frozen.ts): a commit's hash, a row's ULID and a
// time. Each distinct commit or ULID gets its own numbered placeholder in the order it first appears, so
// an answer that repeats one value, such as an id read back, keeps saying so. Every time is the same
// <time>: whether two writes fall in the same millisecond changes from run to run.
import { frozenAnswers } from "../../lib/frozen.ts";

const VOLATILE: [RegExp, string][] = [
  [/\b[0-9a-f]{40}\b/g, "commit"],
  [/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "ulid"],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "time"],
];

/** A commit's hash shortened to 12 characters, as messages name it. */
const SHORT_COMMIT = /\b[0-9a-f]{12}\b/g;

/** `answer` as JSON with each volatile value replaced by a placeholder such as <commit 1>; a short hash of a commit in it is <commit 1 short>. */
export function stableAnswer(answer: unknown): unknown {
  let text =
    JSON.stringify(answer, (_key, value: unknown) => {
      if (value instanceof Map) return { $map: [...value.entries()] };
      if (value instanceof Set) return { $set: [...value.values()] };
      if (value instanceof Error) return { $error: value.name, message: value.message };
      return value;
    }) ?? "null";
  const commits: string[] = [];
  for (const [pattern, kind] of VOLATILE) {
    const seen = new Map<string, string>();
    text = text.replace(pattern, (value) => {
      if (kind === "time") return "<time>";
      let name = seen.get(value);
      if (name === undefined) {
        seen.set(value, (name = `<${kind} ${seen.size + 1}>`));
        if (kind === "commit") commits.push(value);
      }
      return name;
    });
  }
  text = text.replace(SHORT_COMMIT, (value) => {
    const index = commits.findIndex((commit) => commit.startsWith(value));
    return index < 0 ? value : `<commit ${index + 1} short>`;
  });
  return JSON.parse(text);
}

/**
 * The frozen answers of a test file whose answers hold volatile values: `same` asserts that `native`,
 * its volatile values named, is the frozen answer of case `name`, and returns `native` itself.
 * `typeScript` gives the deleted twin's answer, called only while freezing.
 */
export function stableFrozen(testFile: string): <T>(name: string, native: T, typeScript?: () => unknown) => T {
  const frozen = frozenAnswers(testFile);
  return (name, native, typeScript) => {
    frozen.expect(name, stableAnswer(native), typeScript && (() => stableAnswer(typeScript())));
    return native;
  };
}
