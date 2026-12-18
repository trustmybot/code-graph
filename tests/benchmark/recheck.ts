// Re-check after an edit: how long each Python tool takes to give new answers after one file of
// the repo changes (docs/RUST_MIGRATION.md, "Step 6"). code-graph has no path that keeps a tool
// running between two builds, so this harness times the two tools as code-graph asks them:
// - Pyrefly: its batch export, `pyrefly check --report-pysa`, run again on the whole repo, with the
//   settings code-graph gives it (rust/tools/src/pyrefly.rs);
// - ty: one `ty server` kept running, with the settings code-graph gives it (rust/tools/src/ty.rs),
//   given the edit by `didChange`, then asked again at each call: the definition and the type's
//   definition, first of the edited file's calls alone, then of every call of the repo.
// The edit appends a def that calls the file's first top-level def or class. No environment is
// chosen: each tool finds the first Python on the PATH.
//
// bun tests/benchmark/recheck.ts <repo folder> <commit> <test file> <source file>
// with PYREFLY and TY naming the programs. Prints one JSON line per tool and edit.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FileSink } from "bun";
import { extractFileNative } from "../../src/native/index.ts";
import { listTree, readBlobs } from "./git-tree.ts";

const MAX_IN_FLIGHT = 64;

type Message = { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };

/** A JSON-RPC client over a language server's standard input and output, framed as LSP frames it. */
class Client {
  private next = 1;
  private pending = new Map<number, (v: unknown) => void>();
  private buffer = Buffer.alloc(0);
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly stdin: FileSink;
  requests = 0;

  constructor(argv: string[], cwd: string, private readonly settings: unknown) {
    this.proc = Bun.spawn(argv, { cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.stdin = this.proc.stdin as FileSink;
    void this.read();
  }

  private async read(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      this.buffer = Buffer.concat([this.buffer, Buffer.from(value)]);
      for (;;) {
        const head = this.buffer.indexOf("\r\n\r\n");
        if (head < 0) break;
        const length = Number(/Content-Length: *(\d+)/i.exec(this.buffer.subarray(0, head).toString("ascii"))?.[1] ?? NaN);
        if (this.buffer.length < head + 4 + length) break;
        const m = JSON.parse(this.buffer.subarray(head + 4, head + 4 + length).toString("utf8")) as Message;
        this.buffer = this.buffer.subarray(head + 4 + length);
        if (m.method !== undefined && m.id !== undefined) {
          const items = m.method === "workspace/configuration" ? ((m.params as { items: unknown[] }).items ?? []) : null;
          this.send({ id: m.id, result: items === null ? null : items.map(() => this.settings) });
        } else if (m.id !== undefined) {
          this.pending.get(m.id)?.(m.error === undefined ? m.result : null);
          this.pending.delete(m.id);
        }
      }
    }
  }

  private send(m: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m }), "utf8");
    this.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.stdin.write(body);
    this.stdin.flush();
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.next++;
    this.requests++;
    const done = new Promise<unknown>((resolve) => this.pending.set(id, resolve));
    this.send({ id, method, params });
    return done;
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  /** Sends the requests, at most MAX_IN_FLIGHT unanswered at a time; their answers in order. */
  async all(requests: [string, unknown][]): Promise<unknown[]> {
    const answers: unknown[] = new Array(requests.length);
    let i = 0;
    const lane = async () => {
      while (i < requests.length) {
        const k = i++;
        answers[k] = await this.request(requests[k]![0], requests[k]![1]);
      }
    };
    await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, lane));
    return answers;
  }

  async close(): Promise<void> {
    await this.request("shutdown", null);
    this.notify("exit", null);
    await this.proc.exited;
  }
}

/** The LSP position of a UTF-16 offset in a text. */
function position(text: string, offset: number): { line: number; character: number } {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, character: offset - (before.lastIndexOf("\n") + 1) };
}

/** Each call's position in a file, as the built-in parser finds it. */
function callsOf(file: string, text: string): { line: number; character: number }[] {
  return extractFileNative("python", file, text)
    .edges.filter((e) => e.call === 1 && e.pos !== undefined)
    .map((e) => position(text, e.pos!));
}

/** The text with a def appended that calls its first top-level def or class. */
function edited(text: string): string {
  const first = /^(?:async +)?(?:def|class) +([A-Za-z_]\w*)/m.exec(text)?.[1] ?? "print";
  return `${text}${text.endsWith("\n") ? "" : "\n"}\n\ndef _recheck_probe():\n    return ${first}()\n`;
}

function ms(start: number): number {
  return Math.round(performance.now() - start);
}

const [folder, commit, ...changed] = process.argv.slice(2);
if (folder === undefined || commit === undefined || changed.length === 0) throw new Error("usage: recheck.ts <repo folder> <commit> <file>...");
const pyrefly = process.env.PYREFLY ?? "pyrefly";
const ty = process.env.TY ?? "ty";
const entries = listTree(folder, commit).filter((e) => e.path.endsWith(".py") || e.path === "pyproject.toml");
const blobs = readBlobs(folder, entries.map((e) => e.blob));
const texts = new Map(entries.map((e) => [e.path, blobs.get(e.blob)!]));
const python = [...texts.keys()].filter((f) => f.endsWith(".py"));
const scratch = mkdtempSync(path.join(tmpdir(), "recheck-"));
const repo = path.join(scratch, "repo");
for (const [file, text] of texts) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}
const name = path.basename(folder);

// Pyrefly: the batch export on the commit, then again after each edit, the file restored after.
function check(): number {
  const start = performance.now();
  const out = path.join(scratch, "pysa");
  rmSync(out, { recursive: true, force: true });
  const run = Bun.spawnSync(
    [pyrefly, "check", ...python, "--report-pysa", out, "--report-pysa-format", "json", "--output-format", "omit-errors", "--progress-bar", "no", "--check-unannotated-defs=true", "--infer-return-types=checked"],
    { cwd: repo, stdout: "ignore", stderr: "ignore" },
  );
  if (!Bun.file(path.join(out, "pyrefly.pysa.json")).size) throw new Error(`pyrefly check failed: ${run.exitCode}`);
  return ms(start);
}
const pyreflyFirst = check();
for (const file of changed) {
  writeFileSync(path.join(repo, file), edited(texts.get(file)!));
  console.log(JSON.stringify({ repo: name, tool: "pyrefly", file, first_ms: pyreflyFirst, recheck_ms: check() }));
  writeFileSync(path.join(repo, file), texts.get(file)!);
}

// ty: one server, asked at every call, then given each edit by didChange and asked again.
const settings = { diagnosticMode: "off", configuration: { analysis: { "return-type-inference": "always" }, environment: {} } };
const root = `file://${repo}`;
const uri = (file: string) => `${root}/${file}`;
const client = new Client([ty, "server"], repo, settings);
let start = performance.now();
await client.request("initialize", {
  processId: null,
  rootUri: root,
  workspaceFolders: [{ uri: root, name: "repo" }],
  initializationOptions: settings,
  capabilities: { workspace: { configuration: true }, textDocument: { definition: { linkSupport: true }, typeDefinition: { linkSupport: true } }, general: { positionEncodings: ["utf-16"] } },
});
client.notify("initialized", {});
const asks = (file: string, text: string): [string, unknown][] =>
  callsOf(file, text).flatMap((at) => [
    ["textDocument/definition", { textDocument: { uri: uri(file) }, position: at }],
    ["textDocument/typeDefinition", { textDocument: { uri: uri(file) }, position: at }],
  ]);
const everyAsk = (current: Map<string, string>) => python.flatMap((f) => asks(f, current.get(f)!));
await client.all(everyAsk(texts));
const tyFirst = ms(start);
let version = 1;
for (const file of changed) {
  const text = edited(texts.get(file)!);
  client.notify("textDocument/didOpen", { textDocument: { uri: uri(file), languageId: "python", version: version++, text: texts.get(file)! } });
  const requestsBefore = client.requests;
  start = performance.now();
  client.notify("textDocument/didChange", { textDocument: { uri: uri(file), version: version++ }, contentChanges: [{ text }] });
  await client.all(asks(file, text));
  const fileMs = ms(start);
  const fileRequests = client.requests - requestsBefore;
  start = performance.now();
  await client.all(everyAsk(new Map([...texts, [file, text]])));
  const repoMs = ms(start);
  console.log(JSON.stringify({ repo: name, tool: "ty", file, first_ms: tyFirst, recheck_file_ms: fileMs, file_requests: fileRequests, recheck_repo_ms: fileMs + repoMs, repo_requests: client.requests - requestsBefore }));
  client.notify("textDocument/didChange", { textDocument: { uri: uri(file), version: version++ }, contentChanges: [{ text: texts.get(file)! }] });
  client.notify("textDocument/didClose", { textDocument: { uri: uri(file) } });
}
await client.close();
rmSync(scratch, { recursive: true, force: true });
