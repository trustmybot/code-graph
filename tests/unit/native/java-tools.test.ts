// The parity of rust/tools with src/tooling and src/languages/java/tool.ts (docs/RUST_MIGRATION.md,
// "Step 3: the build, by type"): the Rust tool layer finds the same copy of a tool in the same find
// order, installs a release under the same folder of the same tools folder, writes the same lines of
// `code-graph tools`, and javac's Rust adapter answers each call of a repo as the TypeScript one does,
// in value and in JSON text. The cases: those of the tooling unit tests (tool-copy.test.ts,
// tool-install.test.ts), the Java tool unit tests' fixtures (java-tool.test.ts, java-may-edges.test.ts,
// read from their text), the Java benchmark's ground-truth file, small repos for overloads, interfaces
// with several implementations, inner and anonymous classes, lambdas, generics, a call into the JDK, a
// call into a missing jar and a compile error, and a run with no Java on the PATH. Every Java answer is
// javac's own, run from a real JDK: these tests fail, never skip, without one. Each test asserts its
// case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { buildLayer, isToolNode } from "../../../src/build.ts";
import { BASE_LAYER, graphDbPath, openGraphDb } from "../../../src/database/db.ts";
import { extractFile } from "../../../src/extract.ts";
import { type MayEdgeGroup, mayCandidates, REASON_NOT_STATED, type ToolAnswer, type ToolCall, type ToolCopy, type ToolNode, type ToolRelease, UNRESOLVED_REASONS } from "../../../src/languages/contract.ts";
import { javacTool } from "../../../src/languages/java/tool.ts";
import { atLeast, machinePlaces, TOOLS_FOLDER, versionNumbers } from "../../../src/languages/tool-kit.ts";
import { loadParsers, type Parsers } from "../../../src/loader.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { type CopyPlaces, findCopy, machineKind, TOOL_PATHS_FILE, toolFolder, toolsFolder } from "../../../src/tooling/tool-copy.ts";
import { installTool, missingTools, PLATFORMS } from "../../../src/tooling/tool-install.ts";
import { baseLanguages, toolLine, type ToolRow, toolRows } from "../../../src/tooling/tool-report.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureNativeAddon, expectSameAnswer, fixturesOf, lines, ROOT } from "./parity.ts";

setDefaultTimeout(300_000);

/** The tool layer's exports of the addon. */
type ToolsAddon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsInstall(copy: string, places: string, platform: string | null, status: number, body: Buffer, error: string | null): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
  toolsBaseLanguages(dbFile: string): string[];
  toolsMachinePlaces(env: string, program: string): string;
  toolsFolders(stateDir: string, name: string): string[];
  toolsContract(): string;
  toolsMayCandidates(may: string): number;
  javaSupported(report: string): boolean;
  javaAnswer(input: string, program: string): string;
};

const addon = (): ToolsAddon => createRequire(import.meta.url)(nativeAddonPath()) as ToolsAddon;

let parsers: Parsers;
beforeAll(async () => {
  ensureNativeAddon();
  parsers = await loadParsers(["java"]);
});

let scratch: string;
let userBin: string;
let state: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-tools-")));
  userBin = path.join(scratch, "user-bin");
  state = path.join(scratch, "state");
  mkdirSync(userBin, { recursive: true });
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const places = (more: Partial<CopyPlaces> = {}): CopyPlaces => ({ searchPath: userBin, stateDir: state, ...more });

/** A program at `file` that prints `report` on `stream` when asked its version, and fails otherwise. */
function fakeProgram(file: string, versionArg: string, report: string, stream: "out" | "err" = "out"): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const echo = stream === "out" ? `echo '${report}'` : `echo '${report}' >&2`;
  writeFileSync(file, ["#!/bin/sh", `if [ "$1" = "${versionArg}" ]; then ${echo}; exit 0; fi`, "exit 1", ""].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

// ---- A tool as both halves are given it ----

/** A program's facts as the addon's tests describe them: its report is its standard output, trimmed, supported from its first version number. */
type Described =
  | { program: string; what: string; versionArgs: string[]; lowest: string; lowestVersion: string; programInstalls: boolean; release?: ToolRelease; userPlaces?: string[] }
  | { library: string; what: string; holds: string[]; release: ToolRelease };

/** The TypeScript twin of a described tool: the same facts, the same functions. */
function typeScriptCopy(d: Described): ToolCopy {
  if ("library" in d) return d;
  const { lowestVersion, userPlaces, ...facts } = d;
  return {
    ...facts,
    report: ({ stdout }) => stdout.trim(),
    supported: (report) => {
      const version = /\d+(?:\.\d+)*/.exec(report);
      return version !== null && atLeast(versionNumbers(version[0]), versionNumbers(lowestVersion));
    },
    ...(userPlaces === undefined ? {} : { userPlaces: () => userPlaces }),
  };
}

const WIDGET: Described = { program: "widget", what: "widget", versionArgs: ["--version"], lowest: "widget 2.0", lowestVersion: "2.0", programInstalls: true };

/** Asserts both halves find the same copy of the described tool, and returns it. */
function expectSameCopy(d: Described, where: CopyPlaces = places()): ReturnType<typeof findCopy> {
  const native = JSON.parse(addon().toolsFindCopy(JSON.stringify(d), JSON.stringify(where)));
  return expectSameAnswer(native, findCopy(typeScriptCopy(d), where));
}

/** code-graph's copy of a program in its tools folder. */
const ownCopyOf = (program: string): string => path.join(toolsFolder(state), program, "bin", program);

function settingNames(program: string, file: string): void {
  writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ paths: { [program]: file } }));
}

describe("the contract's names and the tools folder", () => {
  test("the reasons, the tools folder, the settings file, the platforms and this machine's kind are the TypeScript ones", () => {
    const contract = JSON.parse(addon().toolsContract());
    expect(contract).toEqual({ reasonNotStated: REASON_NOT_STATED, unresolvedReasons: [...UNRESOLVED_REASONS], toolsFolder: TOOLS_FOLDER, toolPathsFile: TOOL_PATHS_FILE, platforms: [...PLATFORMS], machineKind: machineKind() });
    expect(contract.unresolvedReasons).toContain("outside-produced");
  });

  test("a tool's folder, the key it is installed under, is the same path in both halves", () => {
    for (const [dir, name] of [[state, "widget"], [`${state}/`, "rust-analyzer"], ["/a/./b/../c", "typescript"]] as const) {
      expect(addon().toolsFolders(dir, name)).toEqual([toolsFolder(dir), toolFolder(dir, name)]);
    }
    expect(addon().toolsFolders(state, "widget")[1]).toBe(path.join(state, "tools", "widget"));
  });

  test("may candidates count each node once", () => {
    const cases: MayEdgeGroup[][] = [[], [{ rule: "override", nodes: [1, 2] }], [{ rule: "a", nodes: [1, 2] }, { rule: "b", nodes: [2, 3, 3] as unknown as [number, ...number[]] }]];
    const counts = cases.map((may) => addon().toolsMayCandidates(JSON.stringify(may)));
    expect(counts).toEqual(cases.map((may) => mayCandidates(may)));
    expect(counts).toEqual([0, 2, 3]);
  });

  test("the machine's places: code-graph's state folder moves with its variable, another program's does not", () => {
    const envs: Record<string, string>[] = [
      { PATH: "/bin:/usr/bin", HOME: "/home/u" },
      { PATH: "/bin", HOME: "/home/u", CODE_GRAPH_STATE_DIR: "/moved" },
      { HOME: "/home/u", XDG_STATE_HOME: "/xdg" },
    ];
    for (const env of envs) {
      for (const program of ["code-graph", "acme"]) {
        expectSameAnswer(JSON.parse(addon().toolsMachinePlaces(JSON.stringify(env), program)), machinePlaces(env, program));
      }
    }
    expect(JSON.parse(addon().toolsMachinePlaces(JSON.stringify(envs[1]), "code-graph")).stateDir).toBe("/moved");
  });
});

describe("the find order", () => {
  test("the user's copy at a version code-graph supports is used as it is", () => {
    const mine = fakeProgram(path.join(userBin, "widget"), "--version", "widget 3.1");
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy(WIDGET)).toEqual({ whose: "user", path: mine, version: "widget 3.1" });
  });

  test("an older copy of the user's is passed over for code-graph's, and the note says why", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.9");
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy(WIDGET)).toMatchObject({ whose: "code-graph", note: expect.stringContaining("widget 1.9") });
    // An embedding program's own copy is named by that program.
    expect(expectSameCopy(WIDGET, places({ program: "acme" }))).toMatchObject({ whose: "acme", note: expect.stringContaining("acme's copy is used") });
  });

  test("with no copy of the user's, code-graph's own is used", () => {
    const ours = fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy(WIDGET)).toEqual({ whose: "code-graph", path: ours, version: "widget 2.5" });
  });

  test("with neither, the tool is missing, and why names where it was looked for and how to install it", () => {
    expect((expectSameCopy(WIDGET) as { missing: string }).missing).toContain("PATH or in code-graph's tools folder");
    const released: Described = { ...WIDGET, release: { version: "2.5", page: "https://example.com", assets: { [machineKind()]: { url: "https://example.com/w.gz", sha256: "0".repeat(64), archive: { format: "gzip" } } } } };
    expect((expectSameCopy(released) as { missing: string }).missing).toContain("`code-graph tools install` installs it");
    writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ install: false }));
    expect((expectSameCopy(released) as { missing: string }).missing).toContain("installs are off in");
  });

  test("the folders a language's installer uses are searched after PATH, and named when nothing is found", () => {
    const installer = path.join(scratch, "installer-bin");
    expect((expectSameCopy({ ...WIDGET, userPlaces: [installer] }) as { missing: string }).missing).toContain(`PATH or in ${installer}`);
    const there = fakeProgram(path.join(installer, "widget"), "--version", "widget 4.0");
    expect(expectSameCopy({ ...WIDGET, userPlaces: [installer] })).toEqual({ whose: "user", path: there, version: "widget 4.0" });
  });

  test("an older copy of the user's and none of code-graph's: missing, and why names the older copy", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.9");
    expect((expectSameCopy(WIDGET) as { missing: string }).missing).toContain("is widget 1.9, older than widget 2.0");
  });

  test("a user's copy that does not run, and code-graph's that does not run", () => {
    const broken = path.join(userBin, "widget");
    writeFileSync(broken, "#!/bin/sh\necho broken >&2\nexit 3\n", { mode: 0o755 });
    writeFileSync(path.join(state, "x"), "");
    mkdirSync(path.dirname(ownCopyOf("widget")), { recursive: true });
    writeFileSync(ownCopyOf("widget"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
    const why = (expectSameCopy(WIDGET) as { missing: string }).missing;
    expect(why).toContain("`widget --version` failed: broken");
    expect(why).toContain("code-graph's copy at");
  });

  test("a setting names the path of a tool: that copy is used, and nothing is searched", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 3.1");
    const named = fakeProgram(path.join(scratch, "elsewhere", "widget"), "--version", "widget 1.0");
    settingNames("widget", named);
    expect(expectSameCopy(WIDGET)).toEqual({ whose: "setting", path: named, version: "widget 1.0" });
  });

  test("a setting that names a copy that is not there, or that does not run: missing", () => {
    settingNames("widget", path.join(scratch, "nowhere", "widget"));
    expect((expectSameCopy(WIDGET) as { missing: string }).missing).toContain("which is not a program that runs");
    const failing = path.join(scratch, "failing", "widget");
    mkdirSync(path.dirname(failing));
    writeFileSync(failing, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    settingNames("widget", failing);
    expect((expectSameCopy(WIDGET) as { missing: string }).missing).toContain("which does not run (`widget --version` failed: )");
  });

  test("a language's own command has no copy of code-graph's: code-graph installs no language", () => {
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    const language: Described = { ...WIDGET, programInstalls: false };
    expect((expectSameCopy(language) as { missing: string }).missing).not.toContain("tools folder");
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.0");
    expect((expectSameCopy(language) as { missing: string }).missing).toContain("code-graph installs no language");
  });

  test("a library: only code-graph's copy at its pin, holding every file it must", () => {
    const library: Described = { library: "pkgx", what: "the pkgx library", holds: ["package.json", "lib/x.js"], release: { version: "1.2.3", page: "https://example.com", assets: {} } };
    expect((expectSameCopy(library) as { missing: string }).missing).toContain("holds no pkgx 1.2.3");
    const folder = toolFolder(state, "pkgx");
    mkdirSync(path.join(folder, "lib"), { recursive: true });
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "pkgx", version: "1.0.0" }));
    expect((expectSameCopy(library) as { missing: string }).missing).toContain("is pkgx 1.0.0, and code-graph uses only 1.2.3");
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "pkgx", version: "1.2.3" }));
    expect((expectSameCopy(library) as { missing: string }).missing).toContain("lacks lib/x.js");
    writeFileSync(path.join(folder, "lib", "x.js"), "");
    expect(expectSameCopy(library)).toEqual({ whose: "code-graph", path: folder, version: "1.2.3" });
  });
});

// ---- Installs ----

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sha512 = (bytes: Uint8Array): string => createHash("sha512").update(bytes).digest("base64");
const programText = (report: string): Uint8Array => new TextEncoder().encode(["#!/bin/sh", `if [ "$1" = "--version" ]; then echo '${report}'; exit 0; fi`, "exit 1", ""].join("\n"));

/** A gzipped tar of the folder's files, as `tar` packs it in ustar format. */
function tgz(files: Record<string, string | Uint8Array>): Uint8Array {
  const dir = mkdtempSync(path.join(scratch, "pack-"));
  for (const [name, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), data, { mode: 0o755 });
  }
  const out = path.join(scratch, `${path.basename(dir)}.tgz`);
  const run = spawnSync("tar", ["--format", "ustar", "-czf", out, "-C", dir, ...Object.keys(files)], { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (run.status !== 0) throw new Error(`tar failed: ${run.stderr}`);
  return new Uint8Array(readFileSync(out));
}

/** Every file and folder under the folder, with its mode and its bytes' digest. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const file = path.join(at, name);
      const info = statSync(file);
      const rel = path.relative(dir, file);
      if (info.isDirectory()) {
        out.push(`${rel}/ ${(info.mode & 0o777).toString(8)}`);
        walk(file);
      } else out.push(`${rel} ${(info.mode & 0o777).toString(8)} ${sha256(readFileSync(file))}`);
    }
  };
  walk(dir);
  return out;
}

type Served = { status: number; body: Uint8Array } | { error: string };

/**
 * Installs the tool with each half in turn into the same state folder, emptied between them, every
 * download answered with `served`; asserts both answer alike and leave the same files, and returns
 * the answer and the files.
 */
async function expectSameInstall(d: Described, served: Served, platform?: string): Promise<{ result: { installed?: string; failed?: string }; files: string[]; fetched: number }> {
  const toolsDir = toolsFolder(state);
  let fetched = 0;
  const fetch = async (): Promise<Response> => {
    fetched++;
    if ("error" in served) throw new Error(served.error);
    return new Response(served.body, { status: served.status });
  };
  const expected = await installTool(typeScriptCopy(d), { places: places(), fetch, ...(platform === undefined ? {} : { platform }) });
  const files = tree(toolsDir);
  rmSync(toolsDir, { recursive: true, force: true });
  const body = Buffer.from("body" in served ? served.body : new Uint8Array());
  const native = JSON.parse(addon().toolsInstall(JSON.stringify(d), JSON.stringify(places()), platform ?? null, "status" in served ? served.status : 0, body, "error" in served ? served.error : null));
  expectSameAnswer(native, expected);
  expect(tree(toolsDir)).toEqual(files);
  return { result: expected, files, fetched };
}

const released = (asset: ToolRelease["assets"][string]): Described => ({ ...WIDGET, release: { version: "2.5", page: "https://example.com/", assets: { [machineKind()]: asset } } });

describe("an install", () => {
  test("a gzip of the program: installed under the tool's own folder, found as code-graph's copy by either half", async () => {
    const bytes = gzipSync(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: sha256(bytes), archive: { format: "gzip" } });
    const { result, files } = await expectSameInstall(tool, { status: 200, body: bytes });
    expect(result).toEqual({ installed: ownCopyOf("widget") });
    expect(files).toContain(`widget/bin/widget 755 ${sha256(programText("widget 2.5"))}`);
    // The copy the Rust half installed is the one the TypeScript half finds, and the other way round.
    expect(expectSameCopy(tool)).toEqual({ whose: "code-graph", path: ownCopyOf("widget"), version: "widget 2.5" });
  });

  test("a zip of a folder keeps the files beside the program as the release lays them out", async () => {
    const bytes = zipOf({ "widget_2.5/bin/widget": programText("widget 2.5"), "widget_2.5/lib/include/stddef.h": new TextEncoder().encode("/* a header */\n"), "other/skip.txt": new TextEncoder().encode("x") });
    const tool = released({ url: "https://example.com/widget.zip", sha256: sha256(bytes), archive: { format: "zip", from: "widget_2.5/", to: "" } });
    const { result, files } = await expectSameInstall(tool, { status: 200, body: bytes });
    expect(result).toEqual({ installed: ownCopyOf("widget") });
    expect(files.some((f) => f.startsWith("widget/lib/include/stddef.h "))).toBe(true);
    expect(files.some((f) => f.includes("skip.txt"))).toBe(false);
  });

  test("a library's package, a gzipped tar with a sha512, every machine's", async () => {
    const bytes = tgz({ "package/package.json": JSON.stringify({ name: "pkgx", version: "1.2.3" }), "package/lib/x.js": "export {};\n" });
    const library: Described = { library: "pkgx", what: "the pkgx library", holds: ["package.json", "lib/x.js"], release: { version: "1.2.3", page: "https://example.com", assets: {}, everyMachine: { url: "https://example.com/pkgx.tgz", sha512: sha512(bytes), archive: { format: "tgz", from: "package/", to: "" } } } };
    const { result } = await expectSameInstall(library, { status: 200, body: bytes });
    expect(result).toEqual({ installed: toolFolder(state, "pkgx") });
    expect(expectSameCopy(library)).toEqual({ whose: "code-graph", path: toolFolder(state, "pkgx"), version: "1.2.3" });
  });

  test("a release that lacks the program installs nothing", async () => {
    const bytes = tgz({ "package/README": "no program\n" });
    const tool = released({ url: "https://example.com/w.tgz", sha256: sha256(bytes), archive: { format: "tgz", from: "package/", to: "" } });
    const { result, files } = await expectSameInstall(tool, { status: 200, body: bytes });
    expect(result.failed).toContain("holds no bin/widget");
    expect(files).toEqual([]);
  });

  test("a checksum that does not match, a page that answers 404 and a download that fails install nothing", async () => {
    const bytes = gzipSync(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: "0".repeat(64), archive: { format: "gzip" } });
    expect((await expectSameInstall(tool, { status: 200, body: bytes })).result.failed).toContain("checksum mismatch");
    expect((await expectSameInstall(tool, { status: 404, body: new Uint8Array() })).result.failed).toBe("https://example.com/widget.gz answered 404; nothing is installed");
    expect((await expectSameInstall(tool, { error: "connection refused" })).result.failed).toContain("could not be downloaded (connection refused)");
  });

  test("installs off, a machine with no release and a language's own command download nothing", async () => {
    const bytes = gzipSync(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: sha256(bytes), archive: { format: "gzip" } });
    const plan9 = await expectSameInstall(tool, { status: 200, body: bytes }, "plan9-mips");
    expect(plan9.result.failed).toContain("has no release of widget for plan9-mips");
    expect(plan9.fetched).toBe(0);
    const javac = JSON.parse(addon().toolsInstall(JSON.stringify({ tool: "javac" }), JSON.stringify(places()), null, 200, Buffer.from(""), null));
    const fetch = async () => new Response("");
    expectSameAnswer(javac, await installTool(javacTool.copy, { places: places(), fetch }));
    expect(javac.failed).toBe("a JDK is the user's own: code-graph installs a tool, never a language");
    writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ install: false }));
    const off = await expectSameInstall(tool, { status: 200, body: bytes });
    expect(off.result.failed).toContain("installs are off in");
    expect(off.fetched).toBe(0);
  });
});

/** A zip archive of the files given, stored, as APPNOTE.TXT 4.3 lays it out. */
function zipOf(files: Record<string, Uint8Array>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = Bun.hash.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, Buffer.from(data));
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

// ---- Java ----

/**
 * The `java` of a real JDK: the one on PATH when it runs, else JAVA_HOME's, the one macOS's
 * java_home names, or Homebrew's. None found fails the test: Java is never tested without its compiler.
 */
const realJava: string = (() => {
  const runs = (program: string): boolean => spawnSync(program, ["-version"], { encoding: "utf8" }).status === 0;
  const javaHome = spawnSync("/usr/libexec/java_home", [], { encoding: "utf8" });
  const candidates = [
    "java",
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "java") : "",
    javaHome.status === 0 ? path.join(javaHome.stdout.trim(), "bin", "java") : "",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/usr/local/opt/openjdk/bin/java",
  ].filter((c) => c !== "");
  for (const candidate of candidates) {
    if (!runs(candidate)) continue;
    if (candidate !== "java") return candidate;
    return spawnSync("sh", ["-c", "command -v java"], { encoding: "utf8" }).stdout.trim();
  }
  return "";
})();

/** The real JDK's `java`, or a failure naming the missing JDK. */
function jdk(): string {
  if (realJava === "") throw new Error("no JDK found: `java -version` fails on PATH, in JAVA_HOME and in Homebrew's openjdk; these tests need a real JDK");
  return realJava;
}

/** What the build hands javac for the repo's files: each Java file's text, the graph's nodes and calls (toolEdges in src/build.ts). */
function toolInput(files: Record<string, string>): { files: [string, string][]; nodes: ToolNode[]; calls: ToolCall[] } {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  for (const [file, text] of Object.entries(files)) {
    const { symbols, edges } = extractFile(parsers, file, "java", text);
    for (const s of symbols) if (isToolNode(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files: Object.entries(files), nodes, calls };
}

/** The TypeScript javac's answers, opened with `program` as the build opens it. */
async function typeScriptJava(input: ReturnType<typeof toolInput>, program: string): Promise<ToolAnswer[]> {
  const opened = await javacTool.open(ROOT, { whose: "user", path: program, version: "" }, loadParsers);
  if ("unavailable" in opened) throw new Error(opened.unavailable);
  const answered = await opened.answer({ files: new Map(input.files), configs: new Map(), read: () => undefined, nodes: input.nodes, calls: input.calls }, () => {}, () => {});
  if ("unavailable" in answered) throw new Error(answered.unavailable);
  return answered;
}

/** Asserts javac's Rust adapter answers the repo's calls as the TypeScript one, run with the real JDK, and returns the answers beside the calls. */
async function expectSameJava(files: Record<string, string>): Promise<{ answers: ToolAnswer[]; input: ReturnType<typeof toolInput> }> {
  const input = toolInput(files);
  expect(input.calls.length).toBeGreaterThan(0);
  const expected = await typeScriptJava(input, jdk());
  const native = JSON.parse(addon().javaAnswer(JSON.stringify(input), jdk())) as ToolAnswer[];
  expectSameAnswer(native, expected);
  return { answers: expected, input };
}

/** The answer for the one call of `name`, written in `file` when given. */
function answerFor(result: { answers: ToolAnswer[]; input: ReturnType<typeof toolInput> }, name: string, file?: string): ToolAnswer {
  const at = result.input.calls.flatMap((c, i) => (c.name === name && (file === undefined || c.path === file) ? [i] : []));
  if (at.length !== 1) throw new Error(`${at.length} calls of ${name}`);
  return result.answers[at[0]!]!;
}

/** The node an answer resolves to, as `file:name@line`. */
function targetOf(result: { answers: ToolAnswer[]; input: ReturnType<typeof toolInput> }, answer: ToolAnswer): string {
  if (!("nodes" in answer)) return JSON.stringify(answer);
  const node = result.input.nodes[answer.nodes[0]]!;
  return `${node.path}:${node.name}@${node.start}`;
}

/** Each fixture of a unit test placed at the path its package and first type give it, as a repo lays Java out. */
function fixtureRepo(testFile: string): Record<string, string> {
  const repo: Record<string, string> = {};
  fixturesOf(testFile).forEach((text, i) => {
    const pkg = /^package\s+([\w.]+)\s*;/m.exec(text)?.[1];
    const type = /\bpublic\s+(?:(?:abstract|final|sealed|static)\s+)*(?:class|interface|enum|record|@interface)\s+(\w+)/.exec(text)?.[1] ?? /\b(?:class|interface|enum|record)\s+(\w+)/.exec(text)?.[1];
    let file = `src/${pkg === undefined ? "" : `${pkg.replaceAll(".", "/")}/`}${type ?? `Fixture${i}`}.java`;
    if (file in repo) file = `copy${i}/${file}`;
    repo[file] = text;
  });
  return repo;
}

const J = (pkg: string, file: string): string => `src/main/java/${pkg}/${file}`;

describe("javac's answers", () => {
  test("the JDK reports the tool layer reads: the same supported versions", () => {
    const reports = ['openjdk version "11.0.2" 2019-01-15', 'openjdk version "21.0.13.1" 2026-11-17 LTS', 'java version "1.8.0_202"', 'openjdk version "10.0.2"', 'subversion "17"', "nothing", 'Picked up X\nopenjdk version "27.0.1.1" 2026-11-17'];
    const native = reports.map((r) => addon().javaSupported(r));
    expect(native).toEqual(reports.map((r) => (javacTool.copy as { supported(r: string): boolean }).supported(r)));
    expect(native).toEqual([true, true, false, false, false, false, true]);
  });

  test("the real JDK is found alike, and is supported", () => {
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "javac" }), JSON.stringify(places({ searchPath: path.dirname(jdk()) })))), findCopy(javacTool.copy, places({ searchPath: path.dirname(jdk()) })));
    expect(found).toMatchObject({ whose: "user", path: jdk() });
  });

  test("the Java tool unit tests' fixtures: every call answered alike", async () => {
    const repo = fixtureRepo("tests/unit/java-tool.test.ts");
    expect(Object.keys(repo).length).toBeGreaterThanOrEqual(10);
    const { answers } = await expectSameJava(repo);
    expect(answers.some((a) => "nodes" in a)).toBe(true);
    expect(answers.some((a) => "state" in a && a.state === "external")).toBe(true);
    expect(answers.some((a) => "state" in a && a.state === "unresolved")).toBe(true);
  });

  test("the Java may-edge unit tests' fixtures: the same may edges to overrides", async () => {
    const repo = fixtureRepo("tests/unit/java-may-edges.test.ts");
    const { answers } = await expectSameJava(repo);
    const withMay = answers.filter((a) => "may" in a && a.may !== undefined);
    expect(withMay.length).toBeGreaterThan(0);
    expect(withMay.some((a) => "state" in a && a.state === "external")).toBe(true);
  });

  test("the Java benchmark's ground-truth file", async () => {
    const file = "tests/benchmark/java_ground_truth.java";
    const { answers } = await expectSameJava({ [file]: readFileSync(path.join(ROOT, file), "utf8") });
    expect(answers.length).toBeGreaterThan(20);
    expect(answers.some((a) => "state" in a && a.state === "external")).toBe(true);
  });

  test("overloads resolve by the arguments' types", async () => {
    const file = J("ov", "Scale.java");
    const result = await expectSameJava({
      [file]: lines("package ov;", "", "class Scale {", "  int weigh(int n) { return n; }", "  String weigh(String s) { return s; }", "  int both() { return weigh(1) + weigh(\"a\").length(); }", "}"),
    });
    const weighs = result.input.calls.flatMap((c, i) => (c.name === "weigh" ? [targetOf(result, result.answers[i]!)] : []));
    expect(weighs).toEqual([`${file}:weigh@4`, `${file}:weigh@5`]);
  });

  test("an interface with several implementations: the call goes to the interface's method, with may edges to each override", async () => {
    const result = await expectSameJava({
      [J("shapes", "Shape.java")]: lines("package shapes;", "public interface Shape {", "  double area();", "}"),
      [J("shapes", "Circle.java")]: lines("package shapes;", "public class Circle implements Shape {", "  public double area() { return 3; }", "}"),
      [J("shapes", "Square.java")]: lines("package shapes;", "public class Square implements Shape {", "  public double area() { return 4; }", "}"),
      [J("shapes", "Sum.java")]: lines("package shapes;", "class Sum {", "  double of(Shape s) { return s.area(); }", "}"),
    });
    const area = answerFor(result, "area");
    expect(targetOf(result, area)).toBe(`${J("shapes", "Shape.java")}:area@3`);
    expect("may" in area && area.may?.[0]?.nodes.map((n) => result.input.nodes[n]!.path).sort()).toEqual([J("shapes", "Circle.java"), J("shapes", "Square.java")]);
  });

  test("inner and anonymous classes, lambdas and generics", async () => {
    const file = J("nest", "Outer.java");
    const result = await expectSameJava({
      [file]: lines(
        "package nest;", //                                                    1
        "import java.util.List;", //                                           2
        "import java.util.function.Supplier;", //                              3
        "class Outer {", //                                                    4
        "  void ping() {}", //                                                 5
        "  class Inner { void go() { ping(); } }", //                          6
        "  static <T> T first(List<T> xs) { return xs.get(0); }", //           7
        "  Runnable r = new Runnable() { public void run() { ping(); } };", // 8
        "  int use(List<String> xs) {", //                                     9
        "    Supplier<String> s = () -> first(xs);", //                        10
        "    new Inner().go();", //                                            11
        "    return s.get().length();", //                                     12
        "  }", //                                                              13
        "}", //                                                                14
      ),
    });
    const pings = result.input.calls.flatMap((c, i) => (c.name === "ping" ? [targetOf(result, result.answers[i]!)] : []));
    expect(pings).toEqual([`${file}:ping@5`, `${file}:ping@5`]);
    expect(targetOf(result, answerFor(result, "first"))).toBe(`${file}:first@7`);
    expect(targetOf(result, answerFor(result, "go"))).toBe(`${file}:go@6`);
    expect(targetOf(result, answerFor(result, "Inner"))).toBe(`${file}:Inner@6`);
    expect(answerFor(result, "length")).toEqual({ state: "external" });
  });

  test("a call into the JDK is external; a call into a missing jar is unresolved; a compile error leaves its call unresolved", async () => {
    // javac leaves a file with an error unattributed, so each case has its own file.
    const result = await expectSameJava({
      [J("ext", "Jdk.java")]: lines("package ext;", "class Jdk {", "  int n() { return Math.abs(-1); }", "}"),
      [J("ext", "Jar.java")]: lines("package ext;", "import org.apache.commons.lang3.StringUtils;", "class Jar {", '  boolean blank() { return StringUtils.isBlank(" "); }', "}"),
      [J("ext", "Broken.java")]: lines("package ext;", "class Broken {", "  int m(int x) { return x; }", "  int n() { return m(true); }", "}"),
    });
    expect(answerFor(result, "abs")).toEqual({ state: "external" });
    expect(answerFor(result, "isBlank")).toEqual({ state: "unresolved" });
    expect(answerFor(result, "m")).toEqual({ state: "unresolved" });
  });

  test("an adapter that fails fails alike in both halves", async () => {
    const failing = fakeProgram(path.join(scratch, "bad-jdk", "java"), "-version", "never asked");
    const input = toolInput({ [J("a", "A.java")]: lines("package a;", "class A { void f() { f(); } }") });
    let expected = "";
    try {
      await typeScriptJava(input, failing);
    } catch (error) {
      expected = (error as Error).message;
    }
    expect(expected).toBe("the javac adapter failed: ");
    expect(() => addon().javaAnswer(JSON.stringify(input), failing)).toThrow(expected);
  });
});

describe("with no Java on the PATH", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for Java cannot run", () => {
    const empty = places({ searchPath: path.join(scratch, "empty") });
    const found = expectSameAnswer(JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "javac" }), JSON.stringify(empty))), findCopy(javacTool.copy, empty));
    expect(found).toEqual({ missing: "a JDK is missing: no `java` on PATH" });
    const languages = ["bash", "java", "json", "toml"];
    const rows = expectSameAnswer<ToolRow[]>(JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))), toolRows(languages, empty));
    expect(rows.map((r) => r.language)).toEqual(["bash", "java"]);
    const lines = rows.map((row) => toolLine(row));
    expect(rows.map((row) => addon().toolsLine(JSON.stringify(row)))).toEqual(lines);
    expect(lines[1]).toBe("java: javac is missing (a JDK is missing: no `java` on PATH); name-based resolution makes its edges");
    const missing = missingTools(languages, empty);
    expect(JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty)))).toEqual({ offers: missing.offers.map(({ tool, languages, why }) => ({ tool, languages, why })), notes: missing.notes });
    expect(missing.notes).toEqual(["java: a JDK is missing: no `java` on PATH; code-graph installs no language"]);
  });

  test("an older JDK and a supported one, as the tools report lists them", () => {
    fakeProgram(path.join(userBin, "java"), "-version", 'java version "1.8.0_202"', "err");
    const older = expectSameAnswer<ToolRow[]>(JSON.parse(addon().toolsRows(["java"], JSON.stringify(places()))), toolRows(["java"], places()));
    expect(older[0]!.note).toContain("older than JDK 11, the lowest code-graph supports, and code-graph installs no language");
    fakeProgram(path.join(userBin, "java"), "-version", 'openjdk version "21.0.1" 2023-10-17', "err");
    const rows = expectSameAnswer<ToolRow[]>(JSON.parse(addon().toolsRows(["java"], JSON.stringify(places()))), toolRows(["java"], places()));
    expect(rows[0]).toMatchObject({ whose: "user", version: 'openjdk version "21.0.1" 2023-10-17' });
    expect(addon().toolsLine(JSON.stringify(rows[0]))).toBe(toolLine(rows[0]!));
  });

  test("a row with a helper, built and not built yet, reads alike", () => {
    const base: ToolRow = { language: "go", tool: "the Go type checker", whose: "code-graph", version: "go1.22", path: "/x/go", note: "a note" };
    for (const built of [true, false]) {
      const row: ToolRow = { ...base, helper: { name: "gohelper", built, builtBy: "go1.22", path: "/s/tools/gohelper/abc" } };
      expect(addon().toolsLine(JSON.stringify(row))).toBe(toolLine(row));
    }
    expect(addon().toolsLine(JSON.stringify({ ...base, note: null }))).toBe(toolLine({ ...base, note: null }));
  });

  test("the languages of the indexed base branch", async () => {
    const project = path.join(scratch, "project");
    gitRepo(project, { ".gitignore": ".code-graph/\n", "A.java": lines("class A { void f() { f(); } }"), "conf.json": '{ "a": 1 }\n' });
    const db = openGraphDb(project, null);
    try {
      const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).stdout.trim();
      await buildLayer(db, project, sha, BASE_LAYER, { force: true, strategy: "name-based" });
      expect(baseLanguages(db)).toEqual(["java", "json"]);
      expect(addon().toolsBaseLanguages(graphDbPath(project))).toEqual(baseLanguages(db));
    } finally {
      db.close();
    }
  });
});
