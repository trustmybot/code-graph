// Type-based resolution for Java (trustmybot/tmb#353): javac makes the edges of the graph's calls. It asks the
// compiler; it does not imitate it. code-graph carries a small adapter (javac_links.java) that uses only
// the JDK's compiler API, and runs it with the user's own `java`. The repo's files are read from the
// commit; javac reads no class path, runs no annotation processor and downloads nothing, so a call
// into a library is unresolved. For each call the built-in parser found, the declaration javac names
// is:
// - resolved, when it is in the repo and one node of the graph fits it by place: in its file, of its
//   name, over its lines; when two fit, the one that starts on its first line;
// - external, when javac reads it from outside the repo: the JDK;
// - unresolved, otherwise: no answer, an answer that rests on an error, a declaration no file
//   writes, or a class two files declare (javac_links.java says each).
// The JDK is the user's, as the find order finds its `java` (tool-copy.ts): code-graph installs a tool,
// never a language. Without it, type-based resolution for Java cannot run, and name-based resolution makes the edges.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ADAPTER from "./javac_links.java" with { type: "text" };
import { atLeast, versionNumbers } from "../tool-kit.ts";
import type { BuiltWith, LanguageTool, MayEdges, ToolAnswer, ToolInput } from "../contract.ts";

/** The longest the adapter's output may be. */
const MAX_OUTPUT_BYTES = 1024 * 1024 * 1024;

/** The file name the adapter is run from: `java` runs a source file by its name. */
const ADAPTER_FILE = "javac_links.java";

/**
 * A module declaration's file (JLS 7.7), which javac is not given: every file is read in the
 * unnamed module, which reads every module of the JDK, and a repo with several modules is read as
 * one.
 */
export const MODULE_DECLARATION = "module-info.java";

const UNRESOLVED: ToolAnswer = { state: "unresolved" };
const EXTERNAL: ToolAnswer = { state: "external" };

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
};

/** A declaration in the repo: its file, its simple name, and its first and last lines. */
export type Declaration = { file: string; name: string; start: number; end: number };

/** The label of a may edge to an override that may run instead of the call's static target (CODE_GRAPH.md, "The first may edges are dispatch to an override"). */
export const OVERRIDE_RULE = "override";

export type AdapterOutput = { java: string; errors: number; firstErrors: string[]; calls: AdapterCall[] };

/** The program type-based resolution for Java runs: the user's JDK's `java`. */
export const JAVA = "java";

/**
 * The lowest JDK code-graph supports: `java` runs the adapter in its source-file mode, which JDK 11 added
 * (JEP 330, "Launch Single-File Source-Code Programs").
 */
export const LOWEST_JDK = "11";

/** `java -version`'s first line: `<vendor> version "<version>"…`; a JDK before 9 numbered itself `1.<feature>`. */
const VERSION_LINE = /\bversion "(\d+(?:\.\d+)*)/;

/** Whether a report is at or above the lowest JDK code-graph supports. */
export function supportedJdk(report: string): boolean {
  const match = VERSION_LINE.exec(report);
  if (match === null) return false;
  const numbers = versionNumbers(match[1]!);
  const feature = numbers[0] === 1 ? numbers.slice(1) : numbers;
  return atLeast(feature, versionNumbers(LOWEST_JDK));
}

/** Runs the adapter on the repo's Java files at the commit, written to a scratch folder, and returns its answer. */
export function runAdapter(input: Pick<ToolInput, "files">, program: string = JAVA): AdapterOutput {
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
    const run = spawnSync(program, [path.join(adapter, ADAPTER_FILE), repo, classes], { cwd: adapter, encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES });
    if (run.error !== undefined || run.status !== 0) throw new Error(`the javac adapter failed: ${run.error?.message ?? run.stderr.trim()}`);
    return JSON.parse(run.stdout) as AdapterOutput;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

type Place = { index: number; name: string; start: number; end: number };

/**
 * The node a declaration in the repo is, by place (CODE_GRAPH.md, "Name-based and type-based resolution"): of
 * its name, in its file, over its lines; when two fit, the one that starts on its first line; or
 * none.
 */
export function nodeOf(nodes: readonly Place[], decl: { name: string; start: number; end: number }): number | undefined {
  const fit = nodes.filter((n) => n.name === decl.name && n.start <= decl.end && n.end >= decl.start);
  if (fit.length === 1) return fit[0]!.index;
  const sameStart = fit.filter((n) => n.start === decl.start);
  return sameStart.length === 1 ? sameStart[0]!.index : undefined;
}

/** The answers for the graph's calls, one per call, in order. */
export function answerCalls(input: ToolInput, out: AdapterOutput): ToolAnswer[] {
  const nodesByFile = new Map<string, Place[]>();
  input.nodes.forEach((node, index) => {
    const here = nodesByFile.get(node.path) ?? [];
    here.push({ index, name: node.name, start: node.start, end: node.end });
    nodesByFile.set(node.path, here);
  });
  const byPlace = new Map<string, AdapterCall>();
  for (const c of out.calls) byPlace.set(`${c.file}\u0000${c.pos}\u0000${c.name}`, c);
  const nodeAt = (decl: Declaration): number | undefined => nodeOf(nodesByFile.get(decl.file) ?? [], decl);
  // The call's may edges: each override that has a node, once, never the call's own must-edge node.
  const mayOf = (c: AdapterCall, must: number | undefined): MayEdges => {
    const nodes = [...new Set((c.may ?? []).map(nodeAt))].filter((n): n is number => n !== undefined && n !== must);
    return nodes.length === 0 ? {} : { may: [{ rule: OVERRIDE_RULE, nodes: [nodes[0]!, ...nodes.slice(1)] }] };
  };
  // A call keeps its state: an external one stays external with its may edges, and an unresolved one has none.
  const answerOf = (c: AdapterCall): ToolAnswer => {
    const { repo, external } = c.answer;
    if (external !== undefined) return { ...EXTERNAL, ...mayOf(c, undefined) };
    if (repo === undefined) return UNRESOLVED;
    const node = nodeAt(repo);
    return node === undefined ? UNRESOLVED : { nodes: [node], ...mayOf(c, node) };
  };
  // A call is answered by javac's call at its position, of its name; a call javac has none at is
  // unresolved.
  return input.calls.map((call) => {
    const c = byPlace.get(`${call.path}\u0000${call.pos}\u0000${call.name}`);
    return c === undefined ? UNRESOLVED : answerOf(c);
  });
}

/** javac, the type-based tool for Java. */
export const javacTool: LanguageTool = {
  name: "javac",
  copy: {
    program: JAVA,
    what: "a JDK",
    versionArgs: ["-version"],
    // The JDK reports its version on standard error.
    report: ({ stdout, stderr }) => `${stdout}${stderr}`.trim(),
    lowest: `JDK ${LOWEST_JDK}`,
    supported: supportedJdk,
    programInstalls: false,
  },
  open(_repoDir, found) {
    const program = found.path ?? JAVA;
    return { answer: (input: ToolInput) => answerCalls(input, runAdapter(input, program)) };
  },
  // javac reads no class path, so its answers rest on no installed package.
  builtWith(): BuiltWith {
    return { packages: "" };
  },
};
