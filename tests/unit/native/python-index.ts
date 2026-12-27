// Indexes a small repo with the real Pyrefly or the real ty. Shared by the tests that ask the same of
// both tools: python-scripts, python-constructions, python-narrowing and python-ignored-packages. A test finds each tool
// in its own `describe`, so a machine without one still runs the other's tests.
import path from "node:path";
import { BASE_LAYER, buildLayer, openGraphDb } from "../../../src/index.ts";
import { setEnv } from "../../lib/env.ts";
import { privateStateDir } from "../../lib/private-folder.ts";
import { gitRepo, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";
import { pyrefly } from "./pyrefly-tool.ts";
import { tyProgram } from "./ty-program.ts";

export const PYTHON_TOOLS = ["pyrefly", "ty"] as const;
export type PythonTool = (typeof PYTHON_TOOLS)[number];

const programs: Partial<Record<PythonTool, string>> = {};

/** Finds the tool, else fails naming what is missing. */
export async function findPythonTool(tool: PythonTool): Promise<void> {
  ensureNativeAddon();
  programs[tool] ??= tool === "ty" ? await tyProgram(privateStateDir()) : pyrefly();
}

export interface PythonIndex {
  /** Each call as "file caller > file target:line, strategy", or its state in place of the target; a construction once for each target. */
  calls: string[];
  /** Each target a call reaches by a must edge, as "file caller > file target:line", several for a call of a union. */
  targets: string[];
  /** Each use of a type as "file user > file type". */
  uses: string[];
  actionable: string;
  note: string;
}

/** Indexes a repo of these files with one tool; `ignored` are on disk alone, each in a folder `.gitignore` names. */
export async function indexPython(tool: PythonTool, repo: string, files: Record<string, string>, ignored: Record<string, string> = {}): Promise<PythonIndex> {
  setEnv("CODE_GRAPH_PYTHON_TOOL", tool);
  const folders = new Set(Object.keys(ignored).map((file) => `${file.split("/")[0]}/\n`));
  const commit = gitRepo(repo, { ".gitignore": `${RECORD_IGNORE}${[...folders].join("")}`, ...files });
  writeFiles(repo, ignored);
  const db = openGraphDb(repo, null);
  try {
    const places = { searchPath: path.dirname(programs[tool]!), stateDir: privateStateDir(), program: "code-graph" };
    const stats = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places });
    const rows = db
      .query(
        "SELECT s.path, s.qualified_name AS caller, e.call_state AS state, e.strategy, d.path || ' ' || d.qualified_name || ':' || d.start_line AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id WHERE e.call_state IS NOT NULL OR (e.kind = 'instantiates' AND e.dst_id IS NOT NULL) ORDER BY s.path, e.pos",
      )
      .all() as { path: string; caller: string; state: string; strategy: string; target: string | null }[];
    const targets = db
      .query("SELECT s.path || ' ' || s.qualified_name || ' > ' || d.path || ' ' || d.qualified_name || ':' || d.start_line AS target FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.kind IN ('calls', 'instantiates') ORDER BY target")
      .all() as { target: string }[];
    const uses = db
      .query("SELECT s.path || ' ' || s.qualified_name || ' > ' || d.path || ' ' || d.qualified_name AS used FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.kind = 'uses_type' ORDER BY used")
      .all() as { used: string }[];
    return {
      calls: rows.map((r) => `${r.path} ${r.caller} > ${r.target ?? r.state}, ${r.strategy}`),
      targets: targets.map((r) => r.target),
      uses: uses.map((r) => r.used),
      actionable: stats.actionableNote ?? "",
      note: stats.strategyNote ?? "",
    };
  } finally {
    db.close();
  }
}
