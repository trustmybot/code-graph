// The TypeScript compiler's own process (docs/RUST_MIGRATION.md, "Step 3: the build, by type"):
// type-based resolution for TypeScript and JavaScript stays in a JS process, because the compiler
// has no Rust equivalent. Rust's adapter (rust/tools/src/typescript.rs) runs this script on Node or
// on Bun and talks to it in lines of JSON, one value a line:
// - it writes the request: the compiler's folder (`compiler`), the repo's folder (`repoDir`, where
//   the repo's installed packages are read), the files and settings files of ToolInput as pairs of
//   path and text, and the graph's nodes, calls, fields and accesses of a field;
// - each file of the commit the compiler asks for besides them, the script asks for by `{"read": path}`
//   and is answered `{"text": text}`, or `{}` when the commit has no such file;
// - the script says which file's calls it goes on to answer by `{"answering": path}`, null for none, so
//   that a process that dies is known to have died on that file;
// - the script's last line is its answer: `{ answers, notes, readFrom, accesses }` as tool.ts answers in the
//   build, `accesses` the fields of each access by index, `{ unavailable }` when the compiler cannot run, or `{ error }`, the message tool.ts throws.
// Every line the script writes starts with a mark the adapter makes up for the run and gives as the
// script's argument. Anything else that reaches standard output, from the compiler, a setting of
// the repo's config that makes it print, or the runtime, has no mark and is no answer.
// tool.ts answers here exactly as it does in the build's own process: nothing of it changes.
import { readSync, writeSync } from "node:fs";
import * as nodeModule from "node:module";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ToolAnswer, ToolCall, ToolField, ToolNode } from "../contract.ts";

/** The request Rust's adapter writes. */
type Request = {
  compiler: string;
  repoDir: string;
  files: [string, string][];
  configs: [string, string][];
  nodes: ToolNode[];
  calls: ToolCall[];
  fields: ToolField[];
  accesses: ToolCall[];
};

/** The script's last line. */
type Reply = { answers: ToolAnswer[]; notes: string[]; readFrom: string[]; accesses: (readonly number[])[] } | { unavailable: string } | { error: string };

const STDIN = 0;
const STDOUT = 1;

/** The mark of this run's lines. */
const MARK = process.argv[2];
if (MARK === undefined) throw new Error("the TypeScript compiler's process is started by code-graph, with the mark of its lines");

// What the code run here prints is wanted by no one: it is dropped, not written for the adapter to
// skip. The compiler prints through `process.stdout`, as it does each step of a module's resolution
// for a config that sets `traceResolution`.
Object.defineProperty(process, "stdout", { value: new Writable({ write: (_chunk, _encoding, done) => done() }), configurable: true });

/** The input not yet split into lines. */
let pending = Buffer.alloc(0);

/** The next line of standard input, read as the process waits for it; it throws at the input's end. */
function readLine(): string {
  const chunk = Buffer.alloc(1 << 16);
  for (;;) {
    const end = pending.indexOf(0x0a);
    if (end >= 0) {
      const line = pending.subarray(0, end).toString("utf8");
      pending = pending.subarray(end + 1);
      return line;
    }
    let read: number;
    try {
      read = readSync(STDIN, chunk, 0, chunk.length, null);
    } catch (error) {
      // A pipe opened without waiting: try again until a line arrives.
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw error;
    }
    if (read === 0) throw new Error("the request ended before its line did");
    pending = Buffer.concat([pending, chunk.subarray(0, read)]);
  }
}

/** Writes one value as a marked line of standard output, on a line of its own whatever was written before it. */
function writeLine(value: unknown): void {
  const bytes = Buffer.from(`\n${MARK} ${JSON.stringify(value)}\n`, "utf8");
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(STDOUT, bytes, at, bytes.length - at);
    } catch (error) {
      // A runtime may have set the pipe to not wait, as Bun does once `process.stdout` is touched: a full one is tried again.
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

/** Whether a text is Unicode, with no half of a surrogate pair alone, as a config can write in a path. */
const wellFormed = (text: string): boolean => Buffer.from(text, "utf8").toString("utf8") === text;

/** A file of the commit, asked of Rust's adapter. */
function readOfCommit(rel: string): string | undefined {
  // No file of a commit has such a name, and Rust reads no JSON that holds one.
  if (!wellFormed(rel)) return undefined;
  writeLine({ read: rel });
  const { text } = JSON.parse(readLine()) as { text?: string };
  return text;
}

// Bun reads a module imported `with { type: "file" }` as its file's path; Node has no such import,
// so on Node the import is answered alike: a module whose default export is the file's path.
const FILE_MARK = "code-graph-file";
if (process.versions.bun === undefined) {
  // Bun has no registerHooks, and needs none. A Node without it never gets here: Rust's adapter asks
  // Node for it before this script is loaded, and answers `{ unavailable }` in its place.
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      if (context.importAttributes?.type !== "file") return next(specifier, context);
      const resolved = next(specifier, { ...context, importAttributes: {} });
      return { ...resolved, url: `${resolved.url}?${FILE_MARK}`, importAttributes: {} };
    },
    load(url, context, next) {
      if (!url.endsWith(`?${FILE_MARK}`)) return next(url, context);
      const file = fileURLToPath(url.slice(0, -FILE_MARK.length - 1));
      return { format: "module", source: `export default ${JSON.stringify(file)};`, shortCircuit: true };
    },
  });
}
// load.ts runs the compiler's CommonJS file with the program's `require`, which Node's modules do not have.
(globalThis as { require?: NodeJS.Require }).require ??= nodeModule.createRequire(import.meta.url);

/** tool.ts's answer to the request, as the build's own process gets it. */
async function answer(request: Request): Promise<Reply> {
  // Imported after the hooks above, which it needs on Node.
  const { typescriptCompiler } = await import("./tool.ts");
  const opened = await typescriptCompiler.open(request.repoDir, { whose: "code-graph", path: request.compiler, version: "" }, () => {
    throw new Error("the TypeScript compiler loads no parser");
  });
  if ("unavailable" in opened) return { unavailable: opened.unavailable };
  const notes: string[] = [];
  const readFrom: string[] = [];
  const accesses: (readonly number[])[] = [];
  try {
    const answered = await opened.answer(
      {
        files: new Map(request.files),
        configs: new Map(request.configs),
        read: readOfCommit,
        nodes: request.nodes,
        calls: request.calls,
        fields: request.fields,
        accesses: request.accesses,
        answering: (path) => writeLine({ answering: path }),
      },
      (text) => notes.push(Buffer.from(text, "utf8").toString("utf8")),
      (places) => readFrom.push(...places),
      undefined,
      (given) => {
        for (const { fields } of given) accesses.push(fields);
      },
    );
    if ("unavailable" in answered) return { unavailable: answered.unavailable };
    return { answers: answered, notes, readFrom, accesses };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

writeLine(await answer(JSON.parse(readLine()) as Request));
