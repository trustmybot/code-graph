// What the TypeScript compiler failed at while it answered (tool.ts): each error costs the place it
// was thrown at, and only what cannot go on without it. A place keeps its reason `tool-error`; a file
// the compiler cannot parse or bind is left out of every program; a project whose program cannot be
// made has no answer; a question that only adds to an answer, the reason of an unresolved call or a
// may edge, leaves the answer as it was.
//
// Most errors make the programs anew, a fresh start, and a compiler that fails everywhere would do so
// for every place of a repo. So every fresh start of a run, whatever asked for it, counts against one
// bound, FRESH_STARTS. A healthy file never pays for a failing one: a file is set aside at its first
// failed place, and finished once every other file has its answers. Past the bound no program is made
// again. When only files set aside are left, the answers given stand, and what those files lack is
// unresolved, `tool-error`. When a file that never failed still lacks answers, the tool gives up, and
// the whole repo is resolved by name. Below the bound each kind of question has a limit of its own:
// - calls and member reads: per file;
// - the reasons of unresolved calls: per file and for the run;
// - the may edge rules: for the run;
// - the accesses of a field: per file and for the run.
// An error is kept as text: the error object holds the stack's functions, and with them the checker
// it was thrown in and every syntax tree of its program. What was lost is told in one note.
import type { ToolCall } from "../contract.ts";
import { clip, oneLine } from "../kit.ts";

/**
 * How many times one run may make its programs anew. One takes 1 to 4 seconds on a repo of 330 files,
 * so all of them stay a small part of the 600 seconds the process has (rust/tools/src/typescript.rs).
 */
const FRESH_STARTS = 30;
/** How many places of one file may fail before the rest of the file is not asked about. */
const FAILED_PLACES_PER_FILE = 5;
/** How many reasons of one file's unresolved calls may fail before the rest of the file's are not asked. */
const FAILED_REASONS_PER_FILE = 2;
/** How many reasons may fail in the run before no more are asked. */
const FAILED_REASONS = 10;
/** How many questions of the may edge rules may fail before no more are asked. */
const FAILED_RULE_QUESTIONS = 5;
/** In how many files an access of a field may fail, the rest of that file's then not asked, before no more are asked. */
const FILES_OF_FAILED_ACCESSES = 5;
/** The longest error kept in the note. */
const ERROR_MAX = 160;

/** How much of ERROR_MAX one path uses at most, so a long folder never pushes the reason out (as PATH_UNITS in rust/tools/src/quoted.rs). */
const PATH_UNITS = 20;
/** A path in quotes, which may hold spaces, or a word that holds a separator. */
const WRITTEN_PATH = /(['"`])[^'"`]*[\\/][^'"`]*\1|[^\s'"`]*[\\/][^\s'"`]*/g;

/** An error as the note gives it: its kind and its message, on one line. */
export function errorText(error: unknown): string {
  const text = oneLine(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  const uncounted = [...text.matchAll(WRITTEN_PATH)].reduce((sum, [found]) => sum + Math.max(0, found.length - PATH_UNITS), 0);
  return clip(text, ERROR_MAX + uncounted);
}

/** "1 file", "3 files". */
const counted = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** A call or a member read that got no answer, and the error. */
export type LostPlace = { call: ToolCall; error: string };

export class Failures {
  /** The files the compiler could not parse or bind, by path, each with the error. */
  readonly files = new Map<string, string>();
  /** The settings files it could not read, by path, each with the error. */
  readonly configs = new Map<string, string>();
  /** The projects it could make no program of, by their config (null: the files no config owns), each with the error. */
  readonly projects = new Map<string | null, string>();
  /** The places it failed at while a rule read them, each as the note names it, with the error. */
  private readonly rulePlaces = new Map<string, { shown: string; error: string }>();
  private readonly places = new Map<string, Map<string, string>>();
  private ruleQuestions = 0;
  /** Whether the rule question that is failing has said the place it failed at. */
  private placeSaid = false;
  /** How many reasons failed in each file, and in all, with the first. */
  private readonly reasonsInFile = new Map<string, number>();
  private readonly reasons = { failed: 0, notAsked: 0, first: "" };
  /** Each file an access of a field failed in, with that access and its error. */
  private readonly accesses = new Map<string, string>();
  private freshStarts = 0;
  private lastError = "";

  /** Counts one fresh start, and the error that asked for it. */
  startedOver(error: unknown): void {
    this.freshStarts++;
    this.lastError = errorText(error);
  }

  /** Whether the run made its programs anew as often as it may: no program is made again for a question. */
  get stopped(): boolean {
    return this.freshStarts >= FRESH_STARTS;
  }

  /** The error the run stopped at, or that its last project failed with. */
  get last(): string {
    return [...this.projects.values()].at(-1) ?? this.lastError;
  }

  /** Records that the compiler failed at a place of a file, a key of tool.ts's `placeKey`. */
  placeFailed(file: string, key: string, error: unknown): void {
    const here = this.places.get(file) ?? new Map<string, string>();
    this.places.set(file, here.set(key, errorText(error)));
  }

  /** Whether the compiler failed at a place of a file, which is finished after the files it never failed at. */
  setAside(file: string): boolean {
    return this.places.has(file);
  }

  /**
   * The error a place got no answer for: its own, its file's, its project's, or, in a file set aside,
   * the one the run stopped at; undefined when it is to be asked. With no key, the file's alone.
   */
  errorAt(file: string, project: string | null, key?: string): string | undefined {
    const unread = this.files.get(file) ?? this.projects.get(project);
    if (unread !== undefined) return unread;
    const here = this.places.get(file);
    if (here === undefined) return undefined;
    const own = key === undefined ? undefined : here.get(key);
    if (own !== undefined) return own;
    if (here.size >= FAILED_PLACES_PER_FILE) return [...here.values()].at(-1);
    return this.stopped ? this.lastError : undefined;
  }

  /** Why the tool gives up, for the layer's note, at a file it never failed at and can no longer ask about. */
  gaveUp(file: string): string {
    return `it started over ${this.freshStarts} times, the most a run may, with files it never failed at still unanswered, such as ${file}; last error: ${this.lastError}`;
  }

  /** Whether the reason of an unresolved call of a file is still asked; one that is not is counted. */
  asksReason(file: string): boolean {
    const asks = !this.stopped && this.reasons.failed < FAILED_REASONS && (this.reasonsInFile.get(file) ?? 0) < FAILED_REASONS_PER_FILE;
    if (!asks) this.reasons.notAsked++;
    return asks;
  }

  /** Records that the reason of a file's unresolved call could not be read. */
  reasonFailed(file: string, shown: string, error: unknown): void {
    if (this.reasons.failed === 0) this.reasons.first = `${shown} (${errorText(error)})`;
    this.reasons.failed++;
    this.reasonsInFile.set(file, (this.reasonsInFile.get(file) ?? 0) + 1);
  }

  /** Records the place a rule was reading when the compiler threw `error`: of one question, the first to say so, the innermost. */
  rulePlaceFailed(place: string, shown: string, error: unknown): void {
    if (this.placeSaid) return;
    this.rulePlaces.set(place, { shown, error: errorText(error) });
    this.placeSaid = true;
  }

  /** Whether a rule leaves a place out, since the compiler failed at it before. */
  leavesOut(place: () => string): boolean {
    return this.rulePlaces.size > 0 && this.rulePlaces.has(place());
  }

  /**
   * Records that a rule's question about a call failed: true when it is to be asked again, the place
   * it failed at now left out; else the call is that place.
   */
  ruleQuestionFailed(call: string, shown: string, error: unknown): boolean {
    this.ruleQuestions++;
    const again = this.placeSaid;
    this.rulePlaceFailed(call, shown, error);
    this.placeSaid = false;
    return again && this.asksRules();
  }

  /** Whether the may edge rules are still asked. */
  asksRules(): boolean {
    return !this.stopped && this.ruleQuestions < FAILED_RULE_QUESTIONS;
  }

  /** Whether the accesses of a field in a file are still asked. */
  asksAccesses(file: string): boolean {
    return !this.stopped && this.accesses.size < FILES_OF_FAILED_ACCESSES && !this.accesses.has(file);
  }

  /** Records that the compiler failed at an access of a field. */
  accessFailed(file: string, shown: string, error: unknown): void {
    this.accesses.set(file, `${shown} (${errorText(error)})`);
  }

  /** What was lost, for the layer's note; null when nothing was. */
  note(lost: readonly LostPlace[], lineAt: (call: ToolCall) => number): string | null {
    const parts: string[] = [];
    const first = lost[0];
    if (first !== undefined) {
      const { call, error } = first;
      const files = new Set(lost.map((place) => place.call.path)).size;
      parts.push(`${counted(lost.length, "call or member read", "calls and member reads")} in ${counted(files, "file", "files")} got no answer and ${lost.length === 1 ? "is" : "are"} stored unresolved, such as \`${call.name}\` at ${call.path}:${lineAt(call)} (${error})`);
    }
    const unread = (held: ReadonlyMap<string, string>, one: string, many: string): void => {
      const [example] = held;
      if (example !== undefined) parts.push(`${counted(held.size, one, many)} could not be read, such as ${example[0]} (${example[1]})`);
    };
    unread(this.files, "file", "files");
    unread(this.configs, "settings file", "settings files");
    const { failed, notAsked, first: example } = this.reasons;
    if (failed > 0) parts.push(`the reason of ${counted(failed, "unresolved call", "unresolved calls")} could not be read, such as ${example}`);
    if (notAsked > 0) parts.push(`${counted(notAsked, "unresolved call was", "unresolved calls were")} not asked whether outside code produced what ${notAsked === 1 ? "it calls" : "they call"}`);
    if (!this.asksRules()) parts.push("not every call was read for may edges");
    const [place] = this.rulePlaces.values();
    if (place !== undefined) parts.push(`${counted(this.rulePlaces.size, "place", "places")} could not be read for may edges, such as ${place.shown} (${place.error})`);
    const [access] = this.accesses.values();
    if (access !== undefined) parts.push(`not every read and write of a field was read in ${this.accesses.size < FILES_OF_FAILED_ACCESSES ? counted(this.accesses.size, "file", "files") : "the repo"}, such as ${access}`);
    return parts.length === 0 ? null : `the compiler failed at some places, and the rest keep their type-based answers: ${parts.join("; ")}`;
  }
}
