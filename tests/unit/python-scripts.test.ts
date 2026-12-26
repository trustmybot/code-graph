// Python files with no `.py` ending, found by their `#!` line (rust/tools/src/python_scripts.rs;
// docs/CODE_GRAPH.md, "Which environment", edge case 11), by the real Pyrefly and the real ty: a
// script gets type-based answers, alone in a repo and beside `.py` files, with its own path and lines
// in the graph; no import finds it; and one beside a module of its name keeps name-based resolution,
// which the note says and asks nothing of the user.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BASE_LAYER, buildLayer, openGraphDb } from "../../src/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { privateStateDir } from "../lib/private-folder.ts";
import { gitRepo, RECORD_IGNORE } from "../lib/project.ts";
import { ensureNativeAddon } from "./native/parity.ts";
import { pyrefly } from "./native/pyrefly-tool.ts";
import { tyProgram } from "./native/ty-program.ts";

setDefaultTimeout(300_000);

const programs: Record<string, string> = {};
beforeAll(async () => {
  ensureNativeAddon();
  programs.pyrefly = pyrefly();
  programs.ty = await tyProgram(privateStateDir());
});

let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-scripts-")));
});
afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

/** Only its type tells which `ring` a till's call runs. */
const till = (first: string): string => `${first}class Bell:\n    def ring(self):\n        return 1\n\n\nclass Till:\n    def ring(self):\n        return 2\n\n\ndef sell(till: Till):\n    return till.ring()\n`;
const SCRIPT = till("#!/usr/bin/env python3\n");

/** Indexes a repo of these files with one tool: each call as "file caller > file target:line, strategy", or its state, and the note's two kinds. */
async function index(tool: string, files: Record<string, string>): Promise<{ calls: string[]; actionable: string; note: string }> {
  setEnv("CODE_GRAPH_PYTHON_TOOL", tool);
  const repo = path.join(scratch, "repo");
  const commit = gitRepo(repo, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(repo, null);
  try {
    const places = { searchPath: path.dirname(programs[tool]!), stateDir: privateStateDir(), program: "code-graph" };
    const stats = await buildLayer(db, repo, commit, BASE_LAYER, { strategy: "type-based", places });
    const rows = db
      .query(
        "SELECT s.path, s.qualified_name AS caller, e.call_state AS state, e.strategy, d.path || ' ' || d.qualified_name || ':' || d.start_line AS target FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id WHERE e.call_state IS NOT NULL ORDER BY s.path, e.pos",
      )
      .all() as { path: string; caller: string; state: string; strategy: string; target: string | null }[];
    return { calls: rows.map((r) => `${r.path} ${r.caller} > ${r.target ?? r.state}, ${r.strategy}`), actionable: stats.actionableNote ?? "", note: stats.strategyNote ?? "" };
  } finally {
    db.close();
  }
}

/** The parts of a note for the user to act on, but for the environment this test sets none of. */
const asked = (actionable: string): string[] => actionable.split("; python: ").filter((part) => part !== "" && !part.includes("no Python environment found"));

for (const tool of ["pyrefly", "ty"]) {
  describe(tool, () => {
    test("a script alone in a repo is answered by type", async () => {
      const { calls, actionable, note } = await index(tool, { "bin/sell": SCRIPT });
      expect(calls).toEqual(["bin/sell sell > bin/sell Till.ring:8, type-based"]);
      expect(asked(actionable)).toEqual([]);
      expect(note).toContain("so type-based resolution");
      expect(note).not.toContain("script-");
    });

    test("so is one beside .py files, whose module it imports, and no import finds the script", async () => {
      const { calls, actionable } = await index(tool, {
        "bin/sell": "#!/usr/bin/env python3\nimport shop\n\n\ndef open_shop():\n    return shop.make().ring()\n",
        "bin/shop.py": "class Bell:\n    def ring(self):\n        return 1\n\n\nclass Till:\n    def ring(self):\n        return 2\n\n\ndef make() -> Till:\n    return Till()\n",
        "bin/other.py": "import sell\n\n\ndef again():\n    return sell.open_shop()\n",
      });
      expect(calls.filter((call) => call.startsWith("bin/sell"))).toEqual(["bin/sell open_shop > bin/shop.py make:11, type-based", "bin/sell open_shop > bin/shop.py Till.ring:7, type-based"]);
      expect(calls.filter((call) => call.startsWith("bin/other.py"))).toEqual(["bin/other.py again > unresolved, type-based"]);
      expect(asked(actionable)).toEqual([]);
    });

    test("one beside a module of its name keeps name-based resolution, and the note only informs", async () => {
      const { calls, actionable, note } = await index(tool, { sell: "#!/usr/bin/env python3\ndef go():\n    return stop()\n\n\ndef stop():\n    return 1\n", "sell.py": till("") });
      expect(calls).toEqual(["sell go > sell stop:6, name-based", "sell.py sell > sell.py Till.ring:7, type-based"]);
      expect(note).toContain("1 script with no .py ending, such as sell, is beside a module of the same name, so name-based resolution");
      expect(asked(actionable)).toEqual([]);
    });
  });
}
