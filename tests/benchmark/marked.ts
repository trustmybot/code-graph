// Reads the lines a helper of type-based resolution marks as its answers (rust/tools/src/marked.rs):
// each starts with a mark the benchmark gives the run, and any other line is skipped. The benchmark
// judges every call, so a run that failed at one place or file is no judge: it throws.
import { randomUUID } from "node:crypto";

/** What a line may hold; see gotypes.go and javac_links.java. */
type Line<Call, End> = { file?: string; calls?: Call[]; lost?: string; unread?: string; may?: string; error?: string; cannotCheck?: string; failed?: string; end?: End };

export const newMark = (): string => `code-graph-${randomUUID()}`;

/** The calls of every file, the last line's facts, and what the type checker could not check at all. */
export function readMarked<Call extends { error?: string }, End>(stdout: string, mark: string): { calls: Call[]; end: End; cannotCheck: string[] } {
  const calls: Call[] = [];
  const cannotCheck: string[] = [];
  let end: End | undefined;
  for (const text of stdout.split("\n")) {
    if (!text.startsWith(`${mark} `)) continue;
    const line = JSON.parse(text.slice(mark.length + 1)) as Line<Call, End>;
    const failed = line.failed ?? line.lost ?? line.error ?? line.calls?.find((call) => call.error !== undefined)?.error;
    if (failed !== undefined) throw new Error(`the helper failed at ${line.file ?? line.unread ?? line.may ?? "every file"}: ${failed}`);
    for (const call of line.calls ?? []) calls.push(call);
    if (line.cannotCheck !== undefined) cannotCheck.push(line.cannotCheck);
    end ??= line.end;
  }
  if (end === undefined) throw new Error("the helper ended before its last line");
  return { calls, end, cannotCheck };
}
