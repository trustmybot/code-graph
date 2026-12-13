// The extraction of one file by the Rust core, for the unit tests that read a file's symbols and
// edges without building a graph. It keeps the call shape of the deleted src/extract.ts's
// `extractFile(parsers, file, language, text)`, so those tests read as before; the Rust core needs
// no parsers loaded first, so `loadParsers` answers null.
import { extractFileNative } from "../../../src/native/index.ts";
import { nativeFileChoice } from "../../unit/native/file-choice.ts";

/** A file's extraction: its symbols and edges, and what the language module adds. */
export type Extraction = ReturnType<typeof extractFileNative>;

/** The parsers the deleted TypeScript loader loaded; the Rust core loads its own. */
export type Parsers = null;

/** Nothing to load: the Rust core holds every grammar. */
export async function loadParsers(_languages?: readonly string[]): Promise<Parsers> {
  return null;
}

/** The extraction of the file at `file` with `text`, read as `language`, by the Rust core. */
export function extractFile(_parsers: Parsers, file: string, language: string, text: string): Extraction {
  return extractFileNative(language, file, text);
}

/**
 * The git-tracked files of `repo` at HEAD that the build reads with one of `modules`, as the Rust
 * file choice decides (no rule leaves them out): what the deleted `inSymbolScope` and the TypeScript
 * coverage check's `coveredLanguage` chose together.
 */
export function filesReadAs(repo: string, modules: readonly string[]): string[] {
  return nativeFileChoice(repo, "HEAD")
    .files.filter((file) => file.leftOut === null && file.module !== null && modules.includes(file.module))
    .map((file) => file.path);
}
