// The Java benchmark's judge of edges: javac, run through the adapter type-based resolution carries
// (src/languages/java/javac_links.java, which rust/tools/src/java.rs runs). The benchmark runs the
// same adapter the same way: the commit's Java files but module declarations, written to a scratch
// folder, with an empty class path. It answers every call, not only the graph's, so the judge needs
// its raw output rather than type-based resolution's answers.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { newMark, readMarked } from "./marked.ts";

/** The adapter's source, which the Rust build includes too. */
const ADAPTER = readFileSync(path.join(import.meta.dir, "..", "..", "src", "languages", "java", "javac_links.java"), "utf8");

/** The file name the adapter is run from: `java` runs a source file by its name. */
const ADAPTER_FILE = "javac_links.java";

/** A module declaration, which the adapter is not given (rust/tools/src/java.rs, MODULE_DECLARATION). */
const MODULE_DECLARATION = "module-info.java";

const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

/** A declaration in the repo: its file, its simple name, and its first and last lines. */
export type Declaration = { file: string; name: string; start: number; end: number };

/** The adapter's answer for one call; see javac_links.java. */
export type AdapterCall = {
  file: string;
  pos: number;
  line: number;
  name: string;
  callee: "name" | "qualified" | "creation" | "this" | "super";
  answer: { repo?: Declaration; external?: string; unresolved?: string };
  /** The repo's methods that may run instead of the one javac names: dispatch to an override. */
  may?: Declaration[];
  /** What the adapter failed with at this call. */
  error?: string;
};

/** The adapter's last line. */
type AdapterEnd = { java: string; errors: number; firstErrors: string[] };

export type AdapterOutput = AdapterEnd & { calls: AdapterCall[] };

/** Runs the adapter on the Java files `files`, written to a scratch folder, and returns its answer. */
export function runAdapter(input: { files: ReadonlyMap<string, string> }, program = "java"): AdapterOutput {
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-javac-"));
  try {
    const repo = path.join(scratch, "repo");
    for (const [rel, text] of input.files) {
      if (!rel.endsWith(".java") || path.posix.basename(rel) === MODULE_DECLARATION) continue;
      const file = path.join(repo, ...rel.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    mkdirSync(repo, { recursive: true });
    // The class path: an empty folder.
    const classes = path.join(scratch, "classes");
    mkdirSync(classes);
    const adapter = path.join(scratch, "adapter");
    mkdirSync(adapter);
    writeFileSync(path.join(adapter, ADAPTER_FILE), ADAPTER);
    const mark = newMark();
    const run = spawnSync(program, [path.join(adapter, ADAPTER_FILE), repo, classes, mark], { cwd: adapter, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES });
    if (run.error !== undefined || run.status !== 0) throw new Error(`the javac adapter failed: ${run.error?.message ?? run.stderr.trim()}`);
    const { calls, end } = readMarked<AdapterCall, AdapterEnd>(run.stdout, mark);
    return { ...end, calls };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
