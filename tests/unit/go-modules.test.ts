// A repo of several Go modules: type-based resolution lays each one out as the go command does in the
// module's folder, in the workspace of a go.work that uses it, else on its own ("Workspaces", in the Go
// Modules Reference; src/languages/go/README.md, "Several modules"). The repos are small made-up ones,
// the module cache is empty and nothing is downloaded.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, openGraphDb } from "../../src/index.ts";
import { restoreEnv, setEnv } from "../lib/env.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE, writeFiles } from "../lib/project.ts";

setDefaultTimeout(60_000);

const HAS_GO = spawnSync("go", ["version"]).status === 0;
if (!HAS_GO) console.warn("skipped: go-modules.test.ts: no go on PATH");

let scratch: string;
let project: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-go-modules-")));
  project = path.join(scratch, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  mkdirSync(path.join(scratch, "modules"));
  setEnv("GOMODCACHE", path.join(scratch, "modules"));
});

afterEach(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
});

const work = (...uses: string[]): string => `go 1.22\n\n${uses.map((use) => `use ${use}\n`).join("")}`;
const mod = (name: string, ...rest: string[]): string => `module example.test/${name}\n\ngo 1.22\n${rest.map((line) => `\n${line}\n`).join("")}`;
const NEEDS_LOOM = "require example.test/loom v1.0.0";

/** The module loom: a type with a method, which only its own types give. */
const loom = (goMod = mod("loom")): Record<string, string> => ({
  "loom/go.mod": goMod,
  "loom/loom.go": "package loom\n\ntype Loom struct{}\n\nfunc New() Loom { return thread() }\n\nfunc thread() Loom { return Loom{} }\n\nfunc (Loom) Weave() {}\n",
});
/** A module whose Run calls into loom, and a method of its own that only its types name. */
const user = (name: string, goMod = mod(name, NEEDS_LOOM)): Record<string, string> => ({
  [`${name}/go.mod`]: goMod,
  [`${name}/run.go`]: `package ${name}\n\nimport "example.test/loom"\n\ntype Own struct{}\n\nfunc (Own) Spin() {}\n\nfunc Run() {\n\tloom.New().Weave()\n\tOwn{}.Spin()\n}\n`,
});
const WOVEN = ["New resolved loom/loom.go:New", "Weave resolved loom/loom.go:Loom.Weave"];
const LOOMS = "thread resolved loom/loom.go:thread";
const spun = (name: string): string => `Spin resolved ${name}/run.go:Own.Spin`;

/** Puts version v1.0.0 of a module in the module cache, its go.mod alone when it has no files, and returns its go.sum lines. */
function cached(name: string, goMod: string, files?: Record<string, string>): string {
  const cache = path.join(scratch, "modules");
  const version = path.join(cache, "cache", "download", "example.test", name, "@v", "v1.0.0");
  const sha256 = (text: string, as: "hex" | "base64"): string => new Bun.CryptoHasher("sha256").update(text).digest(as);
  // The checksum of one file, "Go checksum files" in the Go Modules Reference.
  const modSum = `h1:${sha256(`${sha256(goMod, "hex")}  go.mod\n`, "base64")}`;
  const zipSum = `h1:${sha256(name, "base64")}`;
  mkdirSync(path.dirname(version), { recursive: true });
  writeFileSync(`${version}.mod`, goMod);
  writeFileSync(`${version}.info`, '{"Version":"v1.0.0"}');
  if (files === undefined) return "";
  writeFileSync(`${version}.ziphash`, zipSum);
  writeFiles(path.join(cache, "example.test", `${name}@v1.0.0`), { "go.mod": goMod, ...files });
  return `example.test/${name} v1.0.0 ${zipSum}\nexample.test/${name} v1.0.0/go.mod ${modSum}\n`;
}

/** Indexes a commit of the files: the calls of each file in the order written, each with its state and target, and the note. */
async function indexed(files: Record<string, string>): Promise<{ calls: Record<string, string[]>; note: string | null }> {
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...files });
  const db = openGraphDb(project, null);
  try {
    const { strategyNote } = await buildLayer(db, project, sha, "b", { strategy: "type-based" });
    const rows = db
      .query(
        `SELECT s.path, e.dst_name || ' ' || e.call_state || coalesce(' ' || d.path || ':' || d.qualified_name, '') AS answer
           FROM edges e JOIN symbols s ON s.id = e.src_id LEFT JOIN symbols d ON d.id = e.dst_id
          WHERE e.layer = 'b' AND e.call_state IS NOT NULL ORDER BY s.path, e.pos`,
      )
      .all() as { path: string; answer: string }[];
    const calls: Record<string, string[]> = {};
    for (const row of rows) (calls[row.path] ??= []).push(row.answer);
    return { calls, note: strategyNote };
  } finally {
    db.close();
  }
}

describe.skipIf(!HAS_GO)("a repo of several Go modules", () => {
  test("in a workspace with no module at the root, a call into another module it uses resolves", async () => {
    const files = { "go.work": work("./loom", "./mill"), ...loom(), ...user("mill") };
    expect(await indexed(files)).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/run.go": [...WOVEN, spun("mill")] }, note: null });
  });

  test("a module the go.work does not use is laid out on its own: its own calls resolve, those into a module it cannot find do not", async () => {
    const files = { "go.work": work(".", "./loom"), "go.mod": mod("root"), ...loom(), ...user("mill") };
    const { calls, note } = await indexed(files);
    expect({ calls, note }).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/run.go": ["New unresolved", "Weave unresolved", spun("mill")] }, note: null });
  });

  test("with no go.work, a `replace` to a folder of the repo resolves the call", async () => {
    const files = { ...loom(), ...user("mill", mod("mill", NEEDS_LOOM, "replace example.test/loom => ../loom")) };
    expect(await indexed(files)).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/run.go": [...WOVEN, spun("mill")] }, note: null });
  });

  test("a call into another copy of a module the repo holds too is external", async () => {
    // The go command reads the vendored copy, not the folder of the same module path.
    writeFiles(path.join(scratch, "elsewhere"), loom());
    writeFiles(project, user("mill", mod("mill", NEEDS_LOOM, "replace example.test/loom => ../../elsewhere/loom")));
    const vendor = spawnSync("go", ["mod", "vendor"], { cwd: path.join(project, "mill"), encoding: "utf8", env: { ...process.env, GOPROXY: "off", GOTOOLCHAIN: "local", GOFLAGS: "" } });
    expect(vendor.stderr).toBe("");
    const { calls, note } = await indexed(loom());
    expect({ calls, note }).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/run.go": ["New external", "Weave external", spun("mill")] }, note: null });
  });

  test("the nearest go.work above a module is the one that counts", async () => {
    const files = { "shop/go.work": work("./loom", "./mill"), ...Object.fromEntries(Object.entries({ ...loom(), ...user("mill") }).map(([file, text]) => [`shop/${file}`, text])) };
    const { calls } = await indexed(files);
    expect(calls["shop/mill/run.go"]).toEqual([...WOVEN, spun("mill")].map((call) => call.replace(/ (loom|mill)\//, " shop/$1/")));
  });

  test("a file in the testdata folder of a workspace's module imports what the module does", async () => {
    const probe = 'package probe\n\nimport "example.test/loom"\n\nfunc Probe() { loom.New() }\n';
    const { calls } = await indexed({ "go.work": work("./loom", "./mill"), ...loom(), ...user("mill"), "mill/testdata/probe.go": probe });
    expect(calls["mill/testdata/probe.go"]).toEqual([WOVEN[0]!]);
  });

  test("a module with no Go file still has its go.mod read", async () => {
    const files = { "go.work": work("./loom", "./mill", "./bare"), "bare/go.mod": mod("bare"), ...loom(), ...user("mill") };
    expect(await indexed(files)).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/run.go": [...WOVEN, spun("mill")] }, note: null });
  });

  test("a package that embeds a file, which the go command does not find beside the code, still answers", async () => {
    const embeds = 'package loom\n\nimport _ "embed"\n\n//go:embed label.txt\nvar label string\n\nfunc Label() string { return label + tag() }\n\nfunc tag() string { return label }\n';
    const files = { "go.work": work("./loom", "./mill"), ...loom(), "loom/label.go": embeds, "loom/label.txt": "loom\n", ...user("mill") };
    expect(await indexed(files)).toEqual({ calls: { "loom/label.go": ["tag resolved loom/label.go:tag"], "loom/loom.go": [LOOMS], "mill/run.go": [...WOVEN, spun("mill")] }, note: null });
  });

  test("a workspace whose checksums are not committed: a call into a module of the module cache is external", async () => {
    // The go command reads the released go.mod of each module that another requires, here loom's, and
    // the workspace's go.work.sum is where its checksum goes. No go.sum of the repo holds it.
    cached("loom", mod("loom"));
    const dye = { sum: cached("dye", mod("dye"), { "dye.go": "package dye\n\nfunc Red() {}\n" }), needs: "require example.test/dye v1.0.0" };
    const files = {
      "go.work": work("./loom", "./mill"),
      ...loom(),
      ...user("mill", mod("mill", NEEDS_LOOM, dye.needs)),
      "mill/go.sum": dye.sum,
      "mill/red.go": 'package mill\n\nimport "example.test/dye"\n\nfunc Red() { dye.Red() }\n',
    };
    expect(await indexed(files)).toEqual({ calls: { "loom/loom.go": [LOOMS], "mill/red.go": ["Red external"], "mill/run.go": [...WOVEN, spun("mill")] }, note: null });
  });

  test("a module the go command cannot list costs its own calls, and the note names it", async () => {
    const files = { ...loom(), ...user("mill", mod("mill").replace("1.22", "1.999")) };
    const { calls, note } = await indexed(files);
    expect(calls).toEqual({ "loom/loom.go": [LOOMS], "mill/run.go": ["New unresolved", "Weave unresolved", "Spin unresolved"] });
    expect(note).toContain("could not check the module at mill: ");
    expect(note).not.toContain("name-based");
  });

  test("a workspace the go command cannot load leaves each of its modules on its own, and the note names what failed", async () => {
    const files = { "go.work": work("./loom", "./mill", "./late"), "late/go.mod": mod("late").replace("1.22", "1.999"), "late/late.go": "package late\n\nfunc F() { F() }\n", ...loom(), ...user("mill") };
    const { calls, note } = await indexed(files);
    expect(calls).toEqual({ "late/late.go": ["F unresolved"], "loom/loom.go": [LOOMS], "mill/run.go": ["New unresolved", "Weave unresolved", spun("mill")] });
    expect(note).toContain("the workspace at ., so each of its modules is checked on its own: ");
    expect(note).toContain("the module at late: ");
  });
});
