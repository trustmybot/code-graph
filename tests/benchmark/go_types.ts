// The Go benchmark's judge of edges: Go's type checker, go/types, run through the helper type-based
// resolution carries (src/languages/go/gotypes.go, which rust/tools/src/go.rs builds and runs). The
// benchmark builds the same source with the same flags into a scratch folder, once per process, and
// runs it on the commit's Go files and the module settings files of every folder that holds them,
// with the settings rust/tools/src/go.rs runs it with. It answers every call, not only the graph's,
// so the judge needs its raw output rather than type-based resolution's answers.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UnresolvedReason } from "../../src/languages/contract.ts";
import { foldersOf } from "../../src/languages/kit.ts";
import { newMark, readMarked } from "./marked.ts";

/** The helper's source, which the Rust build includes too. */
const GOTYPES = readFileSync(path.join(import.meta.dir, "..", "..", "src", "languages", "go", "gotypes.go"), "utf8");

/** The module settings files the helper's `go list` reads (rust/tools/src/go.rs, SETTINGS_FILES). */
const SETTINGS_FILES = ["go.mod", "go.sum", "go.work", "go.work.sum", "vendor/modules.txt"] as const;

/** The settings the helper runs with: it downloads nothing (rust/tools/src/go.rs, HELPER_ENV). */
const HELPER_ENV = { GOPROXY: "off", GOTOOLCHAIN: "local", CGO_ENABLED: "0", GOWORK: "off" } as const;

/** How the helper is built (rust/tools/src/go.rs, BUILD_GO_MOD, BUILD_FLAGS and BUILD_ENV). */
const BUILD_GO_MOD = "module code-graph.invalid/gotypes\n\ngo 1.22\n";
const BUILD_FLAGS = ["-trimpath", "-buildvcs=false"] as const;
const BUILD_ENV = { GOENV: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOWORK: "off", CGO_ENABLED: "0", GOFLAGS: "" } as const;

const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

/** The declarations of the repo a call's answer may name that are nodes of the graph. */
export const NODE_DECLARATIONS: ReadonlySet<string> = new Set(["func", "method", "interface method", "type", "var", "const"]);

/** A place in the repo the helper names: its file, the line of its name, its name and what it declares. */
export type HelperPlace = { file: string; line: number; name: string; what: string };

/** One call the helper answers, as gotypes.go writes it. */
export type HelperCall = {
  file: string;
  pos: number;
  off: number;
  line: number;
  name: string;
  /** How the callee is written: a name (`f`), through a package's name (`pkg.F`), a selector (`x.f`), or other. */
  callee: "name" | "pkgname" | "selector" | "other";
  kind: "call" | "conversion" | "builtin";
  answer: { repo?: HelperPlace; external?: string; own?: boolean; unresolved?: string; reason?: UnresolvedReason };
  may?: HelperPlace[];
  /** What the helper failed with at this call. */
  error?: string;
};

/** The helper's last line. */
type HelperEnd = { go: string; modules: string[]; errors: number; firstErrors: string[]; loaded: string[] };

export type HelperOutput = HelperEnd & { calls: HelperCall[] };

let built: { helper: string; folder: string } | undefined;

/** The helper, built by `go` once per process into a scratch folder. */
function helper(go: string): string {
  if (built !== undefined) return built.helper;
  const folder = mkdtempSync(path.join(tmpdir(), "code-graph-benchmark-gotypes-"));
  writeFileSync(path.join(folder, "gotypes.go"), GOTYPES);
  writeFileSync(path.join(folder, "go.mod"), BUILD_GO_MOD);
  const out = path.join(folder, process.platform === "win32" ? "gotypes.exe" : "gotypes");
  const run = spawnSync(go, ["build", ...BUILD_FLAGS, "-o", out, "."], { cwd: folder, encoding: "utf8", env: { ...process.env, ...BUILD_ENV } });
  if (run.error !== undefined || run.status !== 0) {
    rmSync(folder, { recursive: true, force: true });
    throw new Error(`the Go helper could not be built: ${run.error?.message ?? (run.stderr ?? "").trim()}`);
  }
  built = { helper: out, folder };
  process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
  return out;
}

/**
 * Runs the helper on the Go files `files`, written to a scratch folder with the module settings
 * files `read` gives for every folder that holds Go code, and returns its answer. A package it
 * could not check at all makes the whole answer no answer: it throws why.
 */
export function runHelper(input: { files: ReadonlyMap<string, string>; read: (path: string) => string | undefined }, go = "go"): HelperOutput {
  const program = helper(go);
  const scratch = mkdtempSync(path.join(tmpdir(), "code-graph-gotypes-"));
  try {
    const repo = path.join(scratch, "repo");
    const write = (rel: string, text: string) => {
      const file = path.join(repo, ...rel.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    for (const [rel, text] of input.files) if (rel.endsWith(".go")) write(rel, text);
    for (const dir of foldersOf(input.files.keys())) {
      for (const name of SETTINGS_FILES) {
        const rel = dir === "." ? name : `${dir}/${name}`;
        const text = input.read(rel);
        if (text !== undefined) write(rel, text);
      }
    }
    const mark = newMark();
    const run = spawnSync(program, [go, repo, mark], { cwd: scratch, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, env: { ...process.env, ...HELPER_ENV } });
    if (run.error !== undefined || run.status !== 0) throw new Error(`the Go helper failed: ${run.error?.message ?? run.stderr.trim()}`);
    const { calls, end, cannotCheck } = readMarked<HelperCall, HelperEnd>(run.stdout, mark);
    if (cannotCheck.length > 0) throw new Error(`go/types could not check ${cannotCheck.join("; ")}`);
    return { ...end, calls };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
