// Indexing a project names each file's language from Linguist's list (trustmybot/tmb#154).
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

  // Written in two parts, so GitHub does not take this file for a Qt translation file.
  const TS_TAG = `${"<"}TS`;

  // Each text matches the rule by which Linguist takes a file with its ending for XML.
  const TAG_INSIDE_CODE = {
    "src/visit.ts": `const seen = new Map${TS_TAG}.Node, string>();\nexport function visit() { return seen; }\n`,
    "web/feed.tsx": "export const head = `\n<?xml version=\"1.0\"?>\n`;\nexport function Feed() { return <p>{head}</p>; }\n",
    "src/feed.rs": "const HEAD: &str = \"\n<?xml version='1.0'?>\n\";\n\nasync fn feed() -> &'static str {\n    HEAD\n}\n",
  };

  test("code that holds a tag inside is parsed in its ending's language, unless a linguist-language line names another", async () => {
    const { langs, symbols } = await indexed({
      ...TAG_INSIDE_CODE,
      ".gitattributes": "src/named.ts linguist-language=XML\n",
      "src/named.ts": TAG_INSIDE_CODE["src/visit.ts"],
    });
    expect(langs).toMatchObject({ "src/visit.ts": "typescript", "web/feed.tsx": "tsx", "src/feed.rs": "rust", "src/named.ts": null });
    for (const file of Object.keys(TAG_INSIDE_CODE)) expect(symbols[file], file).toBeGreaterThan(0);
    expect(symbols["src/named.ts"]).toBeUndefined();
  });

  test("an XML file with a code ending is kept with no symbols, whatever stands before its first tag", async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE TS>\n${TS_TAG} version="2.1" language="de"></TS>\n`;
    const files: Record<string, string> = { "i18n/bare.ts": `${TS_TAG} version="2.1"></TS>\n` };
    for (const ending of ["ts", "tsx", "rs"]) {
      files[`i18n/plain.${ending}`] = xml;
      files[`i18n/mark.${ending}`] = `\ufeff${xml}`;
      files[`i18n/blank.${ending}`] = `\n\n${xml}`;
      files[`i18n/both.${ending}`] = `\ufeff\r\n  ${xml}`;
    }
    const { langs, symbols, notRead } = await indexed(files);
    for (const file of Object.keys(files)) {
      expect(langs[file], file).toBeNull();
      expect(symbols[file], file).toBeUndefined();
    }
    expect(notRead).toEqual([]);
  });

  test("a `.pyi` stub is Python, kept as a file with no symbols (trustmybot/tmb#390)", async () => {
    const { langs, symbols, notRead } = await indexed({
      "pkg/meter.py": "def reading():\n    return 1\n",
      "pkg/meter.pyi": "def reading() -> int: ...\n",
    });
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
