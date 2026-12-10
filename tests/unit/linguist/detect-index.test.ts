// Indexing a project names each file's language from Linguist's list (trustmybot/tmb#154).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileLanguages } from "../../../src/extract.ts";
import { indexProject, openView } from "../../lib/workspace.ts";
import { openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Actor, Store } from "../../lib/workspace.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

describe("indexing a project", () => {
  const HUMAN: Actor = { kind: "human" };
  let project: string;
  let store: Store;

  function git(...args: string[]): void {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: project, encoding: "utf8", timeout: 10_000 });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }

  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-linguist-")));
    git("init", "-q", "-b", "main");
  });

  afterEach(() => {
    store?.close();
    rmSync(project, { recursive: true, force: true });
  });

  /** Commits `files`, indexes the project, and returns each file's module and its count of symbols other than the file's own. */
  async function indexed(files: Record<string, string>): Promise<{ langs: Record<string, string | null>; symbols: Record<string, number>; notRead: { name: string; files: number }[] }> {
    for (const [file, text] of Object.entries({ ".gitignore": ".code-graph/\n", ...files })) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    const opened = openProjectStore(project, { create: true });
    if (!opened.ok) throw opened.error;
    store = opened.store;
    writeSetting(store, HUMAN, "base_branch", "main");
    const stats = await indexProject(project, store, { rebuild: false });
    const view = await openView(project, store);
    try {
      const rows = view.db.query("SELECT path, lang FROM files WHERE layer = ?").all(view.layer) as { path: string; lang: string | null }[];
      const counts = view.db.query("SELECT path, COUNT(*) AS n FROM symbols WHERE layer = ? AND kind != 'file' GROUP BY path").all(view.layer) as { path: string; n: number }[];
      return { langs: Object.fromEntries(rows.map((r) => [r.path, r.lang])), symbols: Object.fromEntries(counts.map((c) => [c.path, c.n])), notRead: stats.notRead.languages };
    } finally {
      view.db.close();
    }
  }

  test("a `.ts` file that holds a Qt `TS` tag is XML, as on GitHub, and a linguist-language line makes it TypeScript", async () => {
    // Written in two parts, so this file does not hold the tag itself and stays TypeScript.
    const qt = `const nodes: Array${"<"}TS.Node> = [];\nexport function walk() { return nodes; }\n`;
    const { langs } = await indexed({
      ".gitattributes": "src/typed.ts linguist-language=TypeScript\n",
      "src/strings.ts": qt,
      "src/typed.ts": qt,
    });
    expect(langs["src/strings.ts"]).toBeNull();
    expect(langs["src/typed.ts"]).toBe("typescript");
  });

  test("a `.pyi` stub is Python, kept as a file with no symbols (trustmybot/tmb#390)", async () => {
    const { langs, symbols, notRead } = await indexed({
      "pkg/meter.py": "def reading():\n    return 1\n",
      "pkg/meter.pyi": "def reading() -> int: ...\n",
    });
    expect(fileLanguages("pkg/meter.pyi", () => "")).toEqual(["Python"]);
    expect(langs["pkg/meter.py"]).toBe("python");
    expect(langs["pkg/meter.pyi"]).toBeNull();
    expect(symbols["pkg/meter.pyi"]).toBeUndefined();
    expect(notRead).toEqual([]);
  });

  test("an undecided file no module reads is counted as one of its languages", async () => {
    const { langs, notRead } = await indexed({ "lib/facts.ecl": "x\n", "lib/main.py": "def main():\n    pass\n" });
    expect(langs["lib/facts.ecl"]).toBeNull();
    expect(notRead).toEqual([{ name: "one of ECL, ECLiPSe", files: 1 }]);
  });

  test("a .gitattributes override changes a file's language and takes a vendored folder out", async () => {
    const files: Record<string, string> = {
      ".gitignore": ".code-graph/\n",
      ".gitattributes": "*.tpl linguist-language=Python\nthird_party/** linguist-vendored\ndist/** -linguist-vendored\n",
      "views/page.tpl": "def render_page():\n    return 1\n",
      "third_party/zlib/inflate.py": "def inflate_block():\n    return 2\n",
      "dist/bundle.py": "def bundled_entry():\n    return 3\n",
      "app/main.py": "def run_app():\n    return 4\n",
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    const opened = openProjectStore(project, { create: true });
    if (!opened.ok) throw opened.error;
    store = opened.store;
    writeSetting(store, HUMAN, "base_branch", "main");
    await indexProject(project, store, { rebuild: false });
    const view = await openView(project, store);
    try {
      const rows = view.db.query("SELECT path, lang FROM files WHERE layer = ? ORDER BY path").all(view.layer) as { path: string; lang: string }[];
      const langs = Object.fromEntries(rows.map((r) => [r.path, r.lang]));
      expect(langs["views/page.tpl"]).toBe("python");
      expect(langs["app/main.py"]).toBe("python");
      expect(langs["dist/bundle.py"]).toBe("python");
      expect(langs["third_party/zlib/inflate.py"]).toBeUndefined();
    } finally {
      view.db.close();
    }
  });
});
