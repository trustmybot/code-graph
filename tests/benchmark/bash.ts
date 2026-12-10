// The ground truth for bash's functions (trustmybot/tmb#141): shfmt, the shell parser of mvdan/sh, written
// apart from the code graph's bash rules and tree-sitter's grammar. `shfmt --to-json` only parses the text it
// is given on stdin and prints its syntax tree; it never runs it. Each `FuncDecl` node is a function definition.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

/** shfmt's answer for each file: its function definitions as `name@start line`, or why it could not parse the file. */
type FileAnswer = { functions: string[] } | { error: string };
export type BashGroundTruth = { version: string; files: Record<string, FileAnswer> };

/** True when a `shfmt` runs from PATH. */
export function shfmtFound(shfmt = "shfmt"): boolean {
  return spawnSync(shfmt, ["--version"], { encoding: "utf8" }).status === 0;
}

type SyntaxNode = { Type?: string; Name?: { Value?: string }; Pos?: { Line?: number } };

// Every FuncDecl in shfmt's tree, at any depth: one inside a function, an if, a loop or a subshell too.
function funcDecls(node: unknown, out: string[]): string[] {
  if (Array.isArray(node)) {
    for (const child of node) funcDecls(child, out);
  } else if (node !== null && typeof node === "object") {
    const n = node as SyntaxNode;
    if (n.Type === "FuncDecl" && n.Name?.Value !== undefined && n.Pos?.Line !== undefined) out.push(`${n.Name.Value}@${n.Pos.Line}`);
    for (const child of Object.values(node)) funcDecls(child, out);
  }
  return out;
}

/**
 * shfmt's function definitions for the files at `files`, paths relative to `root`, read as bash by the `shfmt`
 * on PATH. A name defined twice in a file is kept at its first definition only, as the code graph keeps it.
 */
export function bashGroundTruth(root: string, files: readonly string[], shfmt = "shfmt"): BashGroundTruth {
  const version = spawnSync(shfmt, ["--version"], { encoding: "utf8" }).stdout.trim();
  const answers: Record<string, FileAnswer> = {};
  for (const file of files) {
    const run = spawnSync(shfmt, ["-ln", "bash", "--to-json"], { input: readFileSync(path.join(root, file)), encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
    if (run.error !== undefined) throw new Error(`${shfmt} --to-json failed on ${file}: ${run.error.message}`);
    if (run.status !== 0) {
      answers[file] = { error: run.stderr.trim() };
      continue;
    }
    const firsts = new Map<string, string>();
    const line = (decl: string): number => Number(decl.slice(decl.lastIndexOf("@") + 1));
    for (const decl of funcDecls(JSON.parse(run.stdout), []).sort((a, b) => line(a) - line(b))) {
      const name = decl.slice(0, decl.lastIndexOf("@"));
      if (!firsts.has(name)) firsts.set(name, decl);
    }
    answers[file] = { functions: [...firsts.values()] };
  }
  return { version, files: answers };
}
