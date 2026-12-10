// The installed packages a TypeScript project could not find are named in the layer's note
// (missing.ts; README.md beside the TypeScript rules, "Installed packages the compiler could not
// find"; trustmybot/tmb#728). The note comes from the compiler's own module resolution results:
// - a type definition the tsconfig asks for by `types` that resolves to no file;
// - an imported package, not relative, not a path alias, not one of the repo's own packages, that
//   resolves to no file and to no module declared in code; a built-in module of the runtime that
//   no installed type package declares is one;
// - one note per project, naming its tsconfig's folder; nothing missing writes no note;
// - once the packages are on disk, the next read rebuilds the layer and the note is gone.
// Every package name here is made up.
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer } from "../../../src/build.ts";
import { BASE_LAYER, layerNoteText, layerRow, openGraphDb } from "../../../src/database/db.ts";
import { openProjectStore, writeSetting } from "../../lib/workspace.ts";
import type { Store } from "../../lib/workspace.ts";
import { openView } from "../../lib/workspace.ts";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../../lib/project.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

// Type-based resolution loads the TypeScript compiler from code-graph's tools folder; the setup installs code-graph's pinned copy.
beforeAll(installPinnedTools);

const lines = (...l: string[]) => [...l, ""].join("\n");
const IGNORE = { ".gitignore": `${RECORD_IGNORE}node_modules/\n` };
const PREFIX = "typescript, tsx, javascript: the TypeScript compiler: ";

let project: string | undefined;
let store: Store | undefined;

afterEach(() => {
  store?.close();
  store = undefined;
  if (project !== undefined) rmSync(project, { recursive: true, force: true });
  project = undefined;
});

/** A repo of the committed files, with the installed ones written beside them, untracked. */
function repo(files: Record<string, string>, installed: Record<string, string> = {}): { dir: string; sha: string } {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-ts-missing-")));
  project = dir;
  git(dir, "init", "-q", "-b", "main");
  writeFiles(dir, installed);
  return { dir, sha: commitFiles(dir, { ...IGNORE, ...files }) };
}

type CallRow = { src: string; dst: string; call_state: string; reason: string | null };

/** The layer's note and its call rows, built by type-based resolution. */
async function built(files: Record<string, string>, installed: Record<string, string> = {}): Promise<{ note: string | null; calls: CallRow[] }> {
  const { dir, sha } = repo(files, installed);
  const db = openGraphDb(dir, null);
  try {
    const stats = await buildLayer(db, dir, sha, "b", { force: true, strategy: "type-based" });
    const calls = db
      .query(
        `SELECT s.qualified_name AS src, e.dst_name AS dst, e.call_state, e.reason FROM edges e JOIN symbols s ON s.id = e.src_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.pos`,
      )
      .all() as CallRow[];
    return { note: stats.strategyNote, calls };
  } finally {
    db.close();
  }
}

const TSCONFIG = (options: Record<string, unknown> = {}) => JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true, ...options }, include: ["src"] });
const typesPackage = (name: string) => ({
  [`node_modules/@types/${name}/package.json`]: JSON.stringify({ name: `@types/${name}`, version: "1.0.0", types: "index.d.ts" }),
  [`node_modules/@types/${name}/index.d.ts`]: "declare function ghostlyGlobal(): void;\n",
});
const typedPackage = (name: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", types: "index.d.ts" }),
  [`node_modules/${name}/index.d.ts`]: "export declare function spin(n: number): number;\n",
});
const untypedPackage = (name: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  [`node_modules/${name}/index.js`]: "exports.spin = (n) => n;\n",
});
const callsSpin = (specifier: string) => lines(`import { spin } from "${specifier}";`, "export function turn(): number {", "  return spin(1);", "}");

describe("type-based resolution, TypeScript: the installed packages a project could not find", () => {
  test("a type definition the tsconfig names that is not on disk is named, with the project and the install", async () => {
    const { note } = await built({ "tsconfig.json": TSCONFIG({ types: ["phantom-env"] }), "src/a.ts": lines("export function go(): void {", "  ghostlyGlobal();", "}") });
    expect(note).toBe(
      `${PREFIX}the project in the repo's top folder (tsconfig.json): 1 type definition (phantom-env) its config asks for could not be found, so calls into them are stored unresolved until the project's dependencies are installed`,
    );
  });

  test("an imported package that is not on disk is named, with its project's folder", async () => {
    const { note } = await built({ "web/tsconfig.json": TSCONFIG(), "web/src/a.ts": callsSpin("spinner-kit/deep") });
    expect(note).toBe(
      `${PREFIX}the project in web (web/tsconfig.json): 1 imported package (spinner-kit) could not be found, so calls into them are stored unresolved until the project's dependencies are installed`,
    );
  });

  test("several missing names: the first few are listed and the rest counted, both kinds in one note per project", async () => {
    const imports = ["@fog/alpha", "fog-beta", "fog-gamma", "fog-delta"].map((name, i) => `import { spin as s${i} } from "${name}";`);
    const { note } = await built({
      "tsconfig.json": TSCONFIG({ types: ["phantom-env", "phantom-test"] }),
      "src/a.ts": lines(...imports, "export function go(): number {", "  return s0(1) + s1(1) + s2(1) + s3(1);", "}"),
    });
    expect(note).toBe(
      `${PREFIX}the project in the repo's top folder (tsconfig.json): 2 type definitions (phantom-env, phantom-test) its config asks for and 4 imported packages (@fog/alpha, fog-beta, fog-delta and 1 more) could not be found, so calls into them are stored unresolved until the project's dependencies are installed`,
    );
  });

  test("a built-in module of the runtime that no installed type package declares counts as not found", async () => {
    const { note } = await built({ "tsconfig.json": TSCONFIG(), "src/a.ts": lines('import { readFileSync } from "node:fs";', "export function go(): string {", '  return readFileSync("x", "utf8");', "}") });
    expect(note).toContain("1 imported package (node:fs) could not be found");
  });

  test("two projects missing packages write one note each", async () => {
    const { note } = await built({ "one/tsconfig.json": TSCONFIG(), "one/src/a.ts": callsSpin("spin-one"), "two/tsconfig.json": TSCONFIG(), "two/src/a.ts": callsSpin("spin-two") });
    const parts = (note ?? "").split("; ").filter((part) => part.startsWith(PREFIX));
    expect(parts).toHaveLength(2);
    expect(parts.find((part) => part.includes("the project in one (one/tsconfig.json): 1 imported package (spin-one)"))).toBeDefined();
    expect(parts.find((part) => part.includes("the project in two (two/tsconfig.json): 1 imported package (spin-two)"))).toBeDefined();
  });

  test("a missing package changes no call: its call stays unresolved with the reason it had", async () => {
    const { calls } = await built({ "tsconfig.json": TSCONFIG(), "src/a.ts": callsSpin("spinner-kit") });
    expect(calls).toEqual([{ src: "turn", dst: "spin", call_state: "unresolved", reason: "no-declaration" }]);
  });
});

describe("type-based resolution, TypeScript: nothing missing writes no note", () => {
  test("the type definitions and the packages are installed", async () => {
    const { note, calls } = await built(
      { "tsconfig.json": TSCONFIG({ types: ["phantom-env"] }), "src/a.ts": callsSpin("spinner-kit") },
      { ...typesPackage("phantom-env"), ...typedPackage("spinner-kit") },
    );
    expect(note).toBeNull();
    expect(calls).toEqual([{ src: "turn", dst: "spin", call_state: "external", reason: null }]);
  });

  test("a package installed without types is found, so it is not missing", async () => {
    const { note } = await built({ "tsconfig.json": TSCONFIG(), "src/a.ts": callsSpin("plain-spinner") }, untypedPackage("plain-spinner"));
    expect(note).toBeNull();
  });

  test("a path alias of the project is no package, whether or not it resolves", async () => {
    const { note } = await built({
      "tsconfig.json": TSCONFIG({ paths: { "@here/*": ["./src/*"], "~gone": ["./src/nowhere.ts"] } }),
      "src/spin.ts": lines("export function spin(n: number): number {", "  return n;", "}"),
      "src/a.ts": lines('import { spin } from "@here/spin";', 'import { other } from "~gone";', "export function turn(): number {", "  return spin(1) + other();", "}"),
    });
    expect(note).toBeNull();
  });

  test("an import of the repo's own package, not linked into node_modules, is no missing package", async () => {
    const { note } = await built({
      "package.json": JSON.stringify({ name: "spin-root", private: true, workspaces: ["packages/*"] }),
      "packages/core/package.json": JSON.stringify({ name: "@spinworks/core", version: "1.0.0", types: "src/index.ts" }),
      "packages/core/src/index.ts": lines("export function spin(n: number): number {", "  return n;", "}"),
      "packages/app/tsconfig.json": TSCONFIG(),
      "packages/app/package.json": JSON.stringify({ name: "@spinworks/app", version: "1.0.0" }),
      "packages/app/src/a.ts": callsSpin("@spinworks/core"),
    });
    expect(note).toBeNull();
  });

  test("a module declared in the repo's own code is found by the checker, so it is not missing", async () => {
    const { note } = await built({
      "tsconfig.json": TSCONFIG(),
      "src/shims.d.ts": lines('declare module "spinner-shim" {', "  export function spin(n: number): number;", "}"),
      "src/a.ts": callsSpin("spinner-shim"),
    });
    expect(note).toBeNull();
  });
});

describe("type-based resolution, TypeScript: installing the packages drops the note", () => {
  test("after the missing packages are put on disk, the next read rebuilds the layer with no note", async () => {
    const { dir } = repo({ "tsconfig.json": TSCONFIG({ types: ["phantom-env"] }), "src/a.ts": callsSpin("spinner-kit") });
    const opened = openProjectStore(dir, { create: true });
    if (!opened.ok) throw opened.error;
    store = opened.store;
    writeSetting(store, { kind: "human" }, "base_branch", "main");
    writeSetting(store, { kind: "human" }, "graph_resolution", "type-based");
    const noteNow = async (): Promise<string | null> => {
      const view = await openView(dir, store!);
      try {
        return layerNoteText(layerRow(view.db, BASE_LAYER)?.strategy_note ?? null);
      } finally {
        view.db.close();
      }
    };
    const before = await noteNow();
    expect(before).toContain("1 type definition (phantom-env)");
    expect(before).toContain("1 imported package (spinner-kit)");
    writeFiles(dir, { ...typesPackage("phantom-env"), ...typedPackage("spinner-kit") });
    expect(await noteNow()).toBeNull();
  });
});
