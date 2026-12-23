// What the TypeScript compiler failed at while it answered (tool.ts): each error costs the place it
// was thrown at, and only what cannot go on without it. A place keeps its reason `tool-error`; a file
// the compiler cannot parse or bind is left out of every program; a project whose program cannot be
// made has no answer; a question that only adds to an answer, the reason of an unresolved call or a
// may edge, leaves the answer as it was.
//
// Most errors make the programs anew, a fresh start, and a compiler that fails everywhere would do so
// for every place of a repo. So every fresh start of a run, whatever asked for it, counts against one
// bound, FRESH_STARTS. Past it nothing more is asked: the answers given stand, and the calls and
// member reads left are unresolved, `tool-error`. Below it each kind of question has a limit of its own:
// - calls and member reads: per file and per project;
// - the reasons of unresolved calls: per file and for the run;
// - the may edge rules: for the run.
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
/** How many places of one project may fail before the rest of the project is not asked about. */
const FAILED_PLACES_PER_PROJECT = 10;
/** How many reasons of one file's unresolved calls may fail before the rest of the file's are not asked. */
const FAILED_REASONS_PER_FILE = 2;
/** How many reasons may fail in the run before no more are asked. */
const FAILED_REASONS = 10;
/** How many questions of the may edge rules may fail before no more are asked. */
const FAILED_RULE_QUESTIONS = 5;
/** The longest error kept in the note. */
const ERROR_MAX = 160;

/** An error as the note gives it: its kind and its message, on one line. */
export const errorText = (error: unknown): string => clip(oneLine(error instanceof Error ? `${error.name}: ${error.message}` : String(error)), ERROR_MAX);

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
  private readonly inProject = new Map<string | null, { failed: number; error: string }>();
  private ruleQuestions = 0;
  /** Whether the rule question that is failing has said the place it failed at. */
  private placeSaid = false;
  /** How many reasons failed in each file, and in all, with the first. */
  private readonly reasonsInFile = new Map<string, number>();
  private readonly reasons = { failed: 0, notAsked: 0, first: "" };
  private freshStarts = 0;
  private lastError = "";

  /** Counts one fresh start, and the error that asked for it. */
  startedOver(error: unknown): void {
    this.freshStarts++;
    this.lastError = errorText(error);
  }

  /** Whether the run made its programs anew as often as it may: nothing more is asked. */
  get stopped(): boolean {
    return this.freshStarts >= FRESH_STARTS;
  }

  /** The error the run stopped at, or that its last project failed with. */
  get last(): string {
    return [...this.projects.values()].at(-1) ?? this.lastError;
  }

  /** Records that the compiler failed at a place of a file, a key of tool.ts's `placeKey`. */
  placeFailed(file: string, project: string | null, key: string, error: unknown): void {
    const text = errorText(error);
    const here = this.places.get(file) ?? new Map<string, string>();
    this.places.set(file, here.set(key, text));
    this.inProject.set(project, { failed: (this.inProject.get(project)?.failed ?? 0) + 1, error: text });
  }

  /** The error a place got no answer for: its own, its file's or its project's; undefined when it is to be asked. */
  errorAt(file: string, project: string | null, key: string): string | undefined {
    const unread = this.files.get(file) ?? this.projects.get(project);
    if (unread !== undefined) return unread;
    const here = this.places.get(file);
    const own = here?.get(key);
    if (own !== undefined) return own;
    if (here !== undefined && here.size >= FAILED_PLACES_PER_FILE) return [...here.values()].at(-1);
    const all = this.inProject.get(project);
    if (all !== undefined && all.failed >= FAILED_PLACES_PER_PROJECT) return all.error;
    return this.stopped ? this.lastError : undefined;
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
    return parts.length === 0 ? null : `the compiler failed at some places, and the rest keep their type-based answers: ${parts.join("; ")}`;
  }
}
