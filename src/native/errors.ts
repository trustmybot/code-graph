// The package's error classes (docs/RUST_MIGRATION.md, "Step 4: the rest, and the switch"): a caller
// checks `instanceof` on them, so the Rust core's refusal, which crosses the addon as a plain Error in
// the TypeScript's words, is wrapped in the class those words name. Each class keeps its TypeScript
// twin's constructor, fields and message.
import { DUPLICATE_KINDS, EXTRACTOR_VERSION, UNRESOLVED_CALL_REASONS } from "./constants.ts";

export class UnknownAreaError extends Error {
  constructor(
    readonly area: string,
    readonly known: string[],
  ) {
    super(`no area ${area} in the code graph; the areas are ${known.join(", ")}`);
  }
}

export class UnknownDatabaseError extends Error {
  constructor(
    readonly database: string,
    readonly known: string[],
  ) {
    super(`no database ${database} in the code graph; ${known.length === 0 ? "none is named yet" : `the databases are ${known.join(", ")}`}`);
  }
}

export class UnknownReasonError extends Error {
  constructor(readonly reason: string) {
    super(`no reason ${reason} for an unresolved call; the reasons are ${UNRESOLVED_CALL_REASONS.join(", ")}`);
  }
}

export class UnknownKindError extends Error {
  constructor(readonly kind: string) {
    super(`no symbol kind ${kind}; pass one of ${DUPLICATE_KINDS.join(", ")}`);
  }
}

export class OlderExtractorError extends Error {
  constructor(
    readonly layer: string,
    readonly extractor: number,
  ) {
    super(`the code graph's layer ${layer} was built by an older extractor (${extractor}, now ${EXTRACTOR_VERSION}), so the dead-code listing would be wrong; \`code-graph index\` rebuilds it`);
  }
}

/**
 * The native addon could not be loaded: the file ADDON_ENV names is not there or did not load, the
 * platform package is not installed, or the platform has no build. A host tells it apart by the class
 * or by `code`, never by the message, which says what to do.
 */
export class AddonMissingError extends Error {
  readonly code = "CODE_GRAPH_ADDON_MISSING";
  constructor(message: string) {
    super(message);
    this.name = "AddonMissingError";
  }
}

const list = (text: string): string[] => (text === "" ? [] : text.split(", "));

/** Each refusal's words, and the class made from them. */
const REFUSALS: [RegExp, (match: RegExpMatchArray) => Error][] = [
  [/^no area (.+?) in the code graph; the areas are (.*)$/s, (m) => new UnknownAreaError(m[1]!, list(m[2]!))],
  [/^no database (.+?) in the code graph; none is named yet$/s, (m) => new UnknownDatabaseError(m[1]!, [])],
  [/^no database (.+?) in the code graph; the databases are (.*)$/s, (m) => new UnknownDatabaseError(m[1]!, list(m[2]!))],
  [/^no reason (.+?) for an unresolved call; the reasons are /s, (m) => new UnknownReasonError(m[1]!)],
  [/^no symbol kind (.+?); pass one of /s, (m) => new UnknownKindError(m[1]!)],
  [/^the code graph's layer (.+?) was built by an older extractor \((\d+), now \d+\)/s, (m) => new OlderExtractorError(m[1]!, Number(m[2]))],
];

/** The error the addon threw as its class, when its words name one; any other error as it is. */
export function classified(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  for (const [words, make] of REFUSALS) {
    const match = error.message.match(words);
    if (match) {
      const made = make(match);
      // The Rust message is the one the caller reads: it may say more than the class's own words.
      made.message = error.message;
      return made;
    }
  }
  return error;
}

/** Runs `call`, throwing what it throws as the class its words name. */
export function classifying<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw classified(error);
  }
}
