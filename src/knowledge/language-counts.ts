// The files of a layer per language (CODE_GRAPH.md, "What is not read, and a file's language";
// trustmybot/tmb#389): every file the graph keeps, read or not, by the language Linguist names it.
import type { Database } from "bun:sqlite";

/** How many files of a layer are in one language; `language` is null for the files with none. */
export type LanguageCount = { language: string | null; files: number };

/** The layer's files per language: most files first, ties by name, the files with no language together and last. */
export function languageCounts(db: Database, layer: string): LanguageCount[] {
  return db
    .query("SELECT language, COUNT(*) AS files FROM files WHERE layer = ? GROUP BY language ORDER BY language IS NULL, files DESC, language")
    .all(layer) as LanguageCount[];
}
