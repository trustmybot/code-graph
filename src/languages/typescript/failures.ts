// What the TypeScript compiler failed at while it answered (tool.ts): each error costs the place it
// was thrown at, and only what cannot go on without it. A place keeps its reason `tool-error`; a file
// the compiler cannot parse or bind is left out of every program; a project whose program cannot be
// made has no answer. Each error makes the programs anew, so the bounds below keep a compiler that
// fails everywhere from doing so for every place of a repo. What was lost is told in one note.
import type { ToolCall } from "../contract.ts";
import { clip, oneLine } from "../kit.ts";

/** How many places of one file may fail before the rest of the file is not asked about. */
const FAILED_PLACES_PER_FILE = 5;
/** How many places of one project may fail before the rest of the project is not asked about. */
const FAILED_PLACES_PER_PROJECT = 10;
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
  private readonly seen = new Set<unknown>();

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
    return all !== undefined && all.failed >= FAILED_PLACES_PER_PROJECT ? all.error : undefined;
  }

  /** Records the place a rule was reading when the compiler threw `error`, the innermost one when several say so. */
  rulePlaceFailed(place: string, shown: string, error: unknown): void {
    if (this.seen.has(error)) return;
    this.seen.add(error);
    this.rulePlaces.set(place, { shown, error: errorText(error) });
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
    if (this.seen.has(error)) return this.asksRules();
    this.rulePlaceFailed(call, shown, error);
    return false;
  }

  /** Whether the may edge rules are still asked. */
  asksRules(): boolean {
    return this.ruleQuestions < FAILED_RULE_QUESTIONS;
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
    const [place] = this.rulePlaces.values();
    if (place !== undefined) parts.push(`${this.asksRules() ? "" : "not every call was read for may edges, and "}${counted(this.rulePlaces.size, "place", "places")} could not be read for may edges, such as ${place.shown} (${place.error})`);
    return parts.length === 0 ? null : `the compiler failed at some places, and the rest keep their type-based answers: ${parts.join("; ")}`;
  }
}
