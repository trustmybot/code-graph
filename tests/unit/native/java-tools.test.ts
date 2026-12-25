// The type-based tool layer of rust/tools and javac's Rust adapter (docs/RUST_MIGRATION.md, "Step 3:
// the build, by type"): the Rust tool layer finds a copy of a tool in the find order, installs a
// release under the tool's folder of the tools folder, writes the lines of `code-graph tools`, and
// javac's Rust adapter answers each call of a repo. Every answer is frozen from the deleted
// TypeScript (src/tooling and src/languages/java/tool.ts), as it answered the same case, in
// tests/fixtures/expected/unit/native/java-tools.json. The cases: those of the tooling unit tests
// (tool-copy.test.ts, tool-install.test.ts), the Java tool unit tests' fixtures (java-tool.test.ts,
// java-may-edges.test.ts, saved in tests/fixtures/saved-inputs), the Java benchmark's ground-truth
// file, small repos for overloads, interfaces with several implementations, inner and anonymous
// classes, lambdas, generics, a call into the JDK, a call into a missing jar and a compile error,
// and a run with no Java on the PATH. Every Java answer is javac's own, run from a real JDK: these
// tests fail, never skip, without one. Each test asserts its case is present.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { CopyPlaces, ToolRow } from "../../../src/index.ts";
import { BASE_LAYER, baseLanguages, buildLayer, graphDbPath, openGraphDb } from "../../../src/index.ts";
import type { MayEdgeGroup, ToolAnswer, ToolCall, ToolNode, ToolRelease } from "../../../src/languages/contract.ts";
import { extractFileNative, nativeAddonPath } from "../../../src/native/index.ts";
import { frozenAnswers } from "../../lib/frozen.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureNativeAddon, lines, ROOT } from "./parity.ts";
import { savedInput, scrubbed } from "./saved-inputs.ts";
import { privateStateDir, stateScrubbed } from "../../lib/private-folder.ts";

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
  javaAnswer(input: string, program: string, stateDir: string): string;
};

const addon = (): ToolsAddon => createRequire(import.meta.url)(nativeAddonPath()) as ToolsAddon;
const frozen = frozenAnswers(import.meta.path);

/** The settings file of the state folder (TOOL_PATHS_FILE of the deleted src/tooling/tool-copy.ts). */
const TOOL_PATHS_FILE = "tools.json";

/** This machine's kind, as the Rust tool layer names it. */
const machineKind = (): string => (JSON.parse(addon().toolsContract()) as { machineKind: string }).machineKind;

/** The tools folder of a state folder, and a tool's own folder in it, as the Rust tool layer names them. */
const toolsFolder = (stateDir: string): string => addon().toolsFolders(stateDir, "x")[0]!;
const toolFolder = (stateDir: string, name: string): string => addon().toolsFolders(stateDir, name)[1]!;

beforeAll(() => {
  ensureNativeAddon();
});

let scratch: string;
let userBin: string;
let state: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-native-tools-")));
  userBin = path.join(scratch, "user-bin");
  state = privateStateDir();
  mkdirSync(userBin, { recursive: true });
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** `value` with this run's scratch folder, the real JDK and this machine's kind written as placeholders, as the frozen answers name them. */
const scrub = <T>(value: T): T => stateScrubbed(scrubbed(value, { scratch, java: realJava, "machine kind": machineKind() }));

/** Asserts `native`, scrubbed, is the deleted TypeScript's frozen answer of case `name`, and returns `native`. */
function same<T>(name: string, native: T): T {
  frozen.expect(name, scrub(native));
  return native;
}

const places = (more: Partial<CopyPlaces> = {}): CopyPlaces => ({ searchPath: userBin, stateDir: state, ...more });

/** A program at `file` that prints `report` on `stream` when asked its version, and fails otherwise. */
function fakeProgram(file: string, versionArg: string, report: string, stream: "out" | "err" = "out"): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const echo = stream === "out" ? `echo '${report}'` : `echo '${report}' >&2`;
  writeFileSync(file, ["#!/bin/sh", `if [ "$1" = "${versionArg}" ]; then ${echo}; exit 0; fi`, "exit 1", ""].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

// ---- A tool as the Rust tool layer is given it ----

/** A program's facts as the addon's tests describe them: its report is its standard output, trimmed, supported from its first version number. */
type Described =
  | { program: string; what: string; versionArgs: string[]; lowest: string; lowestVersion: string; programInstalls: boolean; release?: ToolRelease; userPlaces?: string[] }
  | { library: string; what: string; holds: string[]; release: ToolRelease };

const WIDGET: Described = { program: "widget", what: "widget", versionArgs: ["--version"], lowest: "widget 2.0", lowestVersion: "2.0", programInstalls: true };

type Found = { whose: string; path: string; version: string; note?: string } | { missing: string };

/** Asserts the Rust tool layer finds the copy of the described tool the TypeScript found in case `name`, and returns it. */
function expectSameCopy(name: string, d: Described, where: CopyPlaces = places()): Found {
  const native = JSON.parse(addon().toolsFindCopy(JSON.stringify(d), JSON.stringify(where))) as Found;
  return same(name, native);
}

/** code-graph's copy of a program in its tools folder. */
const ownCopyOf = (program: string): string => path.join(toolsFolder(state), program, "bin", program);

function settingNames(program: string, file: string): void {
  writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ paths: { [program]: file } }));
}

describe("the contract's names and the tools folder", () => {
  test("the reasons, the tools folder, the settings file, the platforms and this machine's kind are the TypeScript ones", () => {
    const { machineKind: kind, ...contract } = JSON.parse(addon().toolsContract());
    // This machine's kind is the one name that differs by machine: it is one of the platforms.
    frozen.expect("the contract's names", contract);
    expect(contract.platforms).toContain(kind);
    expect(contract.unresolvedReasons).toContain("outside-produced");
  });

  test("a tool's folder, the key it is installed under, is the same path in both halves", () => {
    for (const [dir, name] of [[state, "widget"], [`${state}/`, "rust-analyzer"], ["/a/./b/../c", "typescript"]] as const) {
      same(`the folders of ${name}`, addon().toolsFolders(dir, name));
    }
    expect(addon().toolsFolders(state, "widget")[1]).toBe(path.join(state, "tools", "widget"));
  });

  test("may candidates count each node once", () => {
    const cases: MayEdgeGroup[][] = [[], [{ rule: "override", nodes: [1, 2] }], [{ rule: "a", nodes: [1, 2] }, { rule: "b", nodes: [2, 3, 3] as unknown as [number, ...number[]] }]];
    const counts = cases.map((may) => addon().toolsMayCandidates(JSON.stringify(may)));
    frozen.expect("may candidates", counts);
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
        frozen.expect(`the machine's places of ${program} with ${Object.keys(env).join(" ")}`, JSON.parse(addon().toolsMachinePlaces(JSON.stringify(env), program)));
      }
    }
    expect(JSON.parse(addon().toolsMachinePlaces(JSON.stringify(envs[1]), "code-graph")).stateDir).toBe("/moved");
  });
});

describe("the find order", () => {
  test("the user's copy at a version code-graph supports is used as it is", () => {
    const mine = fakeProgram(path.join(userBin, "widget"), "--version", "widget 3.1");
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy("the user's copy at a version code-graph supports is used as it is / 1", WIDGET)).toEqual({ whose: "user", path: mine, version: "widget 3.1" });
  });

  test("an older copy of the user's is passed over for code-graph's, and the note says why", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.9");
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy("an older copy of the user's is passed over for code-graph's, and the note says why / 1", WIDGET)).toMatchObject({ whose: "code-graph", note: expect.stringContaining("widget 1.9") });
    // An embedding program's own copy is named by that program.
    expect(expectSameCopy("an older copy of the user's is passed over for code-graph's, and the note says why / 2", WIDGET, places({ program: "acme" }))).toMatchObject({ whose: "acme", note: expect.stringContaining("acme's copy is used") });
  });

  test("with no copy of the user's, code-graph's own is used", () => {
    const ours = fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    expect(expectSameCopy("with no copy of the user's, code-graph's own is used / 1", WIDGET)).toEqual({ whose: "code-graph", path: ours, version: "widget 2.5" });
  });

  test("with neither, the tool is missing, and why names where it was looked for and how to install it", () => {
    expect((expectSameCopy("with neither, the tool is missing, and why names where it was looked for and how to install it / 1", WIDGET) as { missing: string }).missing).toContain("PATH or in code-graph's tools folder");
    const released: Described = { ...WIDGET, release: { version: "2.5", page: "https://example.com", assets: { [machineKind()]: { url: "https://example.com/w.gz", sha256: "0".repeat(64), archive: { format: "gzip" } } } } };
    expect((expectSameCopy("with neither, the tool is missing, and why names where it was looked for and how to install it / 2", released) as { missing: string }).missing).toContain("`code-graph tools install` installs it");
    writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ install: false }));
    expect((expectSameCopy("with neither, the tool is missing, and why names where it was looked for and how to install it / 3", released) as { missing: string }).missing).toContain("installs are off in");
  });

  test("the folders a language's installer uses are searched after PATH, and named when nothing is found", () => {
    const installer = path.join(scratch, "installer-bin");
    expect((expectSameCopy("the folders a language's installer uses are searched after PATH, and named when nothing is found / 1", { ...WIDGET, userPlaces: [installer] }) as { missing: string }).missing).toContain(`PATH or in ${installer}`);
    const there = fakeProgram(path.join(installer, "widget"), "--version", "widget 4.0");
    expect(expectSameCopy("the folders a language's installer uses are searched after PATH, and named when nothing is found / 2", { ...WIDGET, userPlaces: [installer] })).toEqual({ whose: "user", path: there, version: "widget 4.0" });
  });

  test("an older copy of the user's and none of code-graph's: missing, and why names the older copy", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.9");
    expect((expectSameCopy("an older copy of the user's and none of code-graph's: missing, and why names the older copy / 1", WIDGET) as { missing: string }).missing).toContain("is widget 1.9, older than widget 2.0");
  });

  test("a user's copy that does not run, and code-graph's that does not run", () => {
    const broken = path.join(userBin, "widget");
    writeFileSync(broken, "#!/bin/sh\necho broken >&2\nexit 3\n", { mode: 0o755 });
    writeFileSync(path.join(state, "x"), "");
    mkdirSync(path.dirname(ownCopyOf("widget")), { recursive: true });
    writeFileSync(ownCopyOf("widget"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
    const why = (expectSameCopy("a user's copy that does not run, and code-graph's that does not run / 1", WIDGET) as { missing: string }).missing;
    expect(why).toContain("`widget --version` failed: broken");
    expect(why).toContain("code-graph's copy at");
  });

  test("a setting names the path of a tool: that copy is used, and nothing is searched", () => {
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 3.1");
    const named = fakeProgram(path.join(scratch, "elsewhere", "widget"), "--version", "widget 1.0");
    settingNames("widget", named);
    expect(expectSameCopy("a setting names the path of a tool: that copy is used, and nothing is searched / 1", WIDGET)).toEqual({ whose: "setting", path: named, version: "widget 1.0" });
  });

  test("a setting that names a copy that is not there, or that does not run: missing", () => {
    settingNames("widget", path.join(scratch, "nowhere", "widget"));
    expect((expectSameCopy("a setting that names a copy that is not there, or that does not run: missing / 1", WIDGET) as { missing: string }).missing).toContain("which is not a program that runs");
    const failing = path.join(scratch, "failing", "widget");
    mkdirSync(path.dirname(failing));
    writeFileSync(failing, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    settingNames("widget", failing);
    expect((expectSameCopy("a setting that names a copy that is not there, or that does not run: missing / 2", WIDGET) as { missing: string }).missing).toContain("which does not run (`widget --version` failed: )");
  });

  test("a setting that names a copy that is not there, or that does not run: its one fix is the setting, where it lives", () => {
    const settings = path.join(state, TOOL_PATHS_FILE);
    const fix = `; point \`paths.widget\` in ${settings} at a \`widget\` that runs, or remove it`;
    const nowhere = path.join(scratch, "nowhere", "widget");
    settingNames("widget", nowhere);
    const language: Described = { ...WIDGET, programInstalls: false };
    for (const d of [WIDGET, language]) {
      const { missing } = JSON.parse(addon().toolsFindCopy(JSON.stringify(d), JSON.stringify(places()))) as { missing: string };
      expect(missing).toBe(`the setting names ${nowhere} for \`widget\`, which is not a program that runs${fix}`);
    }
    const failing = path.join(scratch, "failing-setting", "widget");
    mkdirSync(path.dirname(failing));
    writeFileSync(failing, "#!/bin/sh\nexit 2\n", { mode: 0o755 });
    settingNames("widget", failing);
    const { missing } = JSON.parse(addon().toolsFindCopy(JSON.stringify(language), JSON.stringify(places()))) as { missing: string };
    expect(missing).toBe(`the setting names ${failing} for \`widget\`, which does not run (\`widget --version\` failed: )${fix}`);
    expect(missing).not.toContain("toolchain");
  });

  test("a language's own command has no copy of code-graph's: code-graph installs no language", () => {
    fakeProgram(ownCopyOf("widget"), "--version", "widget 2.5");
    const language: Described = { ...WIDGET, programInstalls: false };
    expect((expectSameCopy("a language's own command has no copy of code-graph's: code-graph installs no language / 1", language) as { missing: string }).missing).not.toContain("tools folder");
    fakeProgram(path.join(userBin, "widget"), "--version", "widget 1.0");
    expect((expectSameCopy("a language's own command has no copy of code-graph's: code-graph installs no language / 2", language) as { missing: string }).missing).toContain("code-graph installs no language");
  });

  test("a library: only code-graph's copy at its pin, holding every file it must", () => {
    const library: Described = { library: "pkgx", what: "the pkgx library", holds: ["package.json", "lib/x.js"], release: { version: "1.2.3", page: "https://example.com", assets: {} } };
    expect((expectSameCopy("a library: only code-graph's copy at its pin, holding every file it must / 1", library) as { missing: string }).missing).toContain("holds no pkgx 1.2.3");
    const folder = toolFolder(state, "pkgx");
    mkdirSync(path.join(folder, "lib"), { recursive: true });
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "pkgx", version: "1.0.0" }));
    expect((expectSameCopy("a library: only code-graph's copy at its pin, holding every file it must / 2", library) as { missing: string }).missing).toContain("is pkgx 1.0.0, and code-graph uses only 1.2.3");
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "pkgx", version: "1.2.3" }));
    expect((expectSameCopy("a library: only code-graph's copy at its pin, holding every file it must / 3", library) as { missing: string }).missing).toContain("lacks lib/x.js");
    writeFileSync(path.join(folder, "lib", "x.js"), "");
    expect(expectSameCopy("a library: only code-graph's copy at its pin, holding every file it must / 4", library)).toEqual({ whose: "code-graph", path: folder, version: "1.2.3" });
  });
});

// ---- Installs ----

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sha512 = (bytes: Uint8Array): string => createHash("sha512").update(bytes).digest("base64");
const programText = (report: string): Uint8Array => new TextEncoder().encode(["#!/bin/sh", `if [ "$1" = "--version" ]; then echo '${report}'; exit 0; fi`, "exit 1", ""].join("\n"));

/**
 * The gzip of `data`, the same bytes on every machine: zlib writes the machine's operating system in
 * the header's tenth byte (3 on Linux, 19 on macOS), which a download's checksum reads. The answers
 * were frozen on macOS, so the byte is macOS's.
 */
function gzipped(data: Uint8Array): Uint8Array {
  const bytes = gzipSync(data);
  bytes[9] = 19;
  return bytes;
}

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
 * Installs the tool with the Rust tool layer into the state folder, its download answered with
 * `served`; asserts it answers and leaves the files the deleted TypeScript did in case `name`, and
 * returns the answer, the files and how many downloads the TypeScript asked for.
 */
async function expectSameInstall(name: string, d: Described, served: Served, platform?: string): Promise<{ result: { installed?: string; failed?: string }; files: string[]; fetched: number }> {
  const toolsDir = toolsFolder(state);
  const body = Buffer.from("body" in served ? served.body : new Uint8Array());
  const result = JSON.parse(addon().toolsInstall(JSON.stringify(d), JSON.stringify(places()), platform ?? null, "status" in served ? served.status : 0, body, "error" in served ? served.error : null));
  const files = tree(toolsDir);
  same(name, { result, files });
  // The Rust half is handed the download's answer, so how many downloads the TypeScript asked for is frozen.
  const fetched = frozen.value<number>(`${name}: downloads`);
  return { result, files, fetched };
}

const released = (asset: ToolRelease["assets"][string]): Described => ({ ...WIDGET, release: { version: "2.5", page: "https://example.com/", assets: { [machineKind()]: asset } } });

describe("an install", () => {
  test("a gzip of the program: installed under the tool's own folder, found as code-graph's copy by either half", async () => {
    const bytes = gzipped(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: sha256(bytes), archive: { format: "gzip" } });
    const { result, files } = await expectSameInstall("a gzip of the program: installed under the tool's own folder, found as code-graph's copy by either half / 1", tool, { status: 200, body: bytes });
    expect(result).toEqual({ installed: ownCopyOf("widget") });
    expect(files).toContain(`widget/bin/widget 755 ${sha256(programText("widget 2.5"))}`);
    // The copy the Rust half installed is the one it finds.
    expect(expectSameCopy("a gzip of the program: installed under the tool's own folder, found as code-graph's copy by either half / 2", tool)).toEqual({ whose: "code-graph", path: ownCopyOf("widget"), version: "widget 2.5" });
  });

  test("a zip of a folder keeps the files beside the program as the release lays them out", async () => {
    const bytes = zipOf({ "widget_2.5/bin/widget": programText("widget 2.5"), "widget_2.5/lib/include/stddef.h": new TextEncoder().encode("/* a header */\n"), "other/skip.txt": new TextEncoder().encode("x") });
    const tool = released({ url: "https://example.com/widget.zip", sha256: sha256(bytes), archive: { format: "zip", from: "widget_2.5/", to: "" } });
    const { result, files } = await expectSameInstall("a zip of a folder keeps the files beside the program as the release lays them out / 1", tool, { status: 200, body: bytes });
    expect(result).toEqual({ installed: ownCopyOf("widget") });
    expect(files.some((f) => f.startsWith("widget/lib/include/stddef.h "))).toBe(true);
    expect(files.some((f) => f.includes("skip.txt"))).toBe(false);
  });

  test("a library's package, a gzipped tar with a sha512, every machine's", async () => {
    const bytes = tgz({ "package/package.json": JSON.stringify({ name: "pkgx", version: "1.2.3" }), "package/lib/x.js": "export {};\n" });
    const library: Described = { library: "pkgx", what: "the pkgx library", holds: ["package.json", "lib/x.js"], release: { version: "1.2.3", page: "https://example.com", assets: {}, everyMachine: { url: "https://example.com/pkgx.tgz", sha512: sha512(bytes), archive: { format: "tgz", from: "package/", to: "" } } } };
    const { result } = await expectSameInstall("a library's package, a gzipped tar with a sha512, every machine's / 1", library, { status: 200, body: bytes });
    expect(result).toEqual({ installed: toolFolder(state, "pkgx") });
    expect(expectSameCopy("a library's package, a gzipped tar with a sha512, every machine's / 2", library)).toEqual({ whose: "code-graph", path: toolFolder(state, "pkgx"), version: "1.2.3" });
  });

  test("a release that lacks the program installs nothing", async () => {
    const bytes = tgz({ "package/README": "no program\n" });
    const tool = released({ url: "https://example.com/w.tgz", sha256: sha256(bytes), archive: { format: "tgz", from: "package/", to: "" } });
    const { result, files } = await expectSameInstall("a release that lacks the program installs nothing / 1", tool, { status: 200, body: bytes });
    expect(result.failed).toContain("holds no bin/widget");
    expect(files).toEqual([]);
  });

  test("a checksum that does not match, a page that answers 404 and a download that fails install nothing", async () => {
    const bytes = gzipped(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: "0".repeat(64), archive: { format: "gzip" } });
    expect((await expectSameInstall("a checksum that does not match, a page that answers 404 and a download that fails install nothing / 1", tool, { status: 200, body: bytes })).result.failed).toContain("checksum mismatch");
    expect((await expectSameInstall("a checksum that does not match, a page that answers 404 and a download that fails install nothing / 2", tool, { status: 404, body: new Uint8Array() })).result.failed).toBe("https://example.com/widget.gz answered 404; nothing is installed");
    expect((await expectSameInstall("a checksum that does not match, a page that answers 404 and a download that fails install nothing / 3", tool, { error: "connection refused" })).result.failed).toContain("could not be downloaded (connection refused)");
  });

  test("installs off, a machine with no release and a language's own command download nothing", async () => {
    const bytes = gzipped(programText("widget 2.5"));
    const tool = released({ url: "https://example.com/widget.gz", sha256: sha256(bytes), archive: { format: "gzip" } });
    const plan9 = await expectSameInstall("installs off, a machine with no release and a language's own command download nothing / 1", tool, { status: 200, body: bytes }, "plan9-mips");
    expect(plan9.result.failed).toContain("has no release of widget for plan9-mips");
    expect(plan9.fetched).toBe(0);
    const javac = JSON.parse(addon().toolsInstall(JSON.stringify({ tool: "javac" }), JSON.stringify(places()), null, 200, Buffer.from(""), null));
    same("installing javac", javac);
    expect(javac.failed).toBe("a JDK is the user's own: code-graph installs a tool, never a language");
    writeFileSync(path.join(state, TOOL_PATHS_FILE), JSON.stringify({ install: false }));
    const off = await expectSameInstall("installs off, a machine with no release and a language's own command download nothing / 2", tool, { status: 200, body: bytes });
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

/** A node a language's tool may answer with (isToolNode of the deleted src/build.ts): no file, field, unnamed or unreachable symbol. */
const isToolNodeOf = (s: { kind: string; unnamed?: number; reach?: string }): boolean => s.kind !== "file" && s.kind !== "field" && s.unnamed !== 1 && s.reach !== "none";

/** What the build hands javac for the repo's files: each Java file's text, the graph's nodes and calls (toolEdges of the build), from the Rust extraction. */
function toolInput(files: Record<string, string>): { files: [string, string][]; nodes: ToolNode[]; calls: ToolCall[] } {
  const nodes: ToolNode[] = [];
  const calls: ToolCall[] = [];
  for (const [file, text] of Object.entries(files)) {
    const { symbols, edges } = extractFileNative("java", file, text);
    for (const s of symbols) if (isToolNodeOf(s)) nodes.push({ path: file, name: s.qualified_name.slice(s.qualified_name.lastIndexOf(".") + 1), start: s.start_line, end: s.end_line });
    for (const e of edges) if (e.call === 1 && e.pos !== undefined) calls.push({ path: file, pos: e.pos, name: e.dst_name, ...(e.inMacro === 1 ? { inMacro: true as const } : {}) });
  }
  return { files: Object.entries(files), nodes, calls };
}

/** Asserts javac's Rust adapter, run with the real JDK, answers the repo's calls as the deleted TypeScript one did in case `name`, and returns the answers beside the calls. */
async function expectSameJava(name: string, files: Record<string, string>): Promise<{ answers: ToolAnswer[]; input: ReturnType<typeof toolInput> }> {
  const input = toolInput(files);
  expect(input.calls.length).toBeGreaterThan(0);
  const native = JSON.parse(addon().javaAnswer(JSON.stringify(input), jdk(), process.env.CODE_GRAPH_STATE_DIR!)) as ToolAnswer[];
  same(name, native);
  return { answers: native, input };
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
  savedInput<string[]>(`unit-tests/${path.basename(testFile, ".test.ts")}`).forEach((text, i) => {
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
    frozen.expect("the JDK reports supported", native);
    expect(native).toEqual([true, true, false, false, false, false, true]);
  });

  test("the real JDK is found alike, and is supported", () => {
    const where = places({ searchPath: path.dirname(jdk()) });
    const found = JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "javac" }), JSON.stringify(where))) as { whose: string; path: string; version: string };
    // The JDK's version differs by machine, so the frozen answer names it as a placeholder.
    const version = (f: { version?: string }) => ({ ...f, version: "<version>" });
    same("the real JDK found", version(found));
    expect(found).toMatchObject({ whose: "user", path: jdk() });
  });

  test("the Java tool unit tests' fixtures: every call answered alike", async () => {
    const repo = fixtureRepo("tests/unit/java-tool.test.ts");
    expect(Object.keys(repo).length).toBeGreaterThanOrEqual(10);
    const { answers } = await expectSameJava("the Java tool unit tests' fixtures: every call answered alike / 1", repo);
    expect(answers.some((a) => "nodes" in a)).toBe(true);
    expect(answers.some((a) => "state" in a && a.state === "external")).toBe(true);
    expect(answers.some((a) => "state" in a && a.state === "unresolved")).toBe(true);
  });

  test("the Java may-edge unit tests' fixtures: the same may edges to overrides", async () => {
    const repo = fixtureRepo("tests/unit/java-may-edges.test.ts");
    const { answers } = await expectSameJava("the Java may-edge unit tests' fixtures: the same may edges to overrides / 1", repo);
    const withMay = answers.filter((a) => "may" in a && a.may !== undefined);
    expect(withMay.length).toBeGreaterThan(0);
    expect(withMay.some((a) => "state" in a && a.state === "external")).toBe(true);
  });

  test("the Java benchmark's ground-truth file", async () => {
    const file = "tests/benchmark/java_ground_truth.java";
    const { answers } = await expectSameJava("the Java benchmark's ground-truth file", { [file]: readFileSync(path.join(ROOT, file), "utf8") });
    expect(answers.length).toBeGreaterThan(20);
    expect(answers.some((a) => "state" in a && a.state === "external")).toBe(true);
  });

  test("overloads resolve by the arguments' types", async () => {
    const file = J("ov", "Scale.java");
    const result = await expectSameJava("overloads resolve by the arguments' types / 1", {
      [file]: lines("package ov;", "", "class Scale {", "  int weigh(int n) { return n; }", "  String weigh(String s) { return s; }", "  int both() { return weigh(1) + weigh(\"a\").length(); }", "}"),
    });
    const weighs = result.input.calls.flatMap((c, i) => (c.name === "weigh" ? [targetOf(result, result.answers[i]!)] : []));
    expect(weighs).toEqual([`${file}:weigh@4`, `${file}:weigh@5`]);
  });

  test("an interface with several implementations: the call goes to the interface's method, with may edges to each override", async () => {
    const result = await expectSameJava("an interface with several implementations: the call goes to the interface's method, with may edges to each override / 1", {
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
    const result = await expectSameJava("inner and anonymous classes, lambdas and generics / 1", {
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
    const result = await expectSameJava("a call into the JDK is external; a call into a missing jar is unresolved; a compile error leaves its call unresolved / 1", {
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
    let native = "";
    try {
      addon().javaAnswer(JSON.stringify(input), failing, process.env.CODE_GRAPH_STATE_DIR!);
    } catch (error) {
      native = (error as Error).message;
    }
    same("an adapter that fails", native);
    expect(native).toBe("the javac adapter failed: it ended with exit status: 1");
  });
});

describe("with no Java on the PATH", () => {
  test("the find order, the tools report and the missing tools answer alike: type-based resolution for Java cannot run", () => {
    const empty = places({ searchPath: path.join(scratch, "empty") });
    const found = same("no java: found", JSON.parse(addon().toolsFindCopy(JSON.stringify({ tool: "javac" }), JSON.stringify(empty))));
    expect(found).toEqual({ missing: "a JDK is missing: no `java` on PATH; install the language's toolchain, as code-graph installs no language" });
    const languages = ["bash", "java", "json", "toml"];
    const rows = same("no java: rows", JSON.parse(addon().toolsRows(languages, JSON.stringify(empty))) as ToolRow[]);
    expect(rows.map((r) => r.language)).toEqual(["bash", "java"]);
    const lines = same("no java: lines", rows.map((row) => addon().toolsLine(JSON.stringify(row))));
    expect(lines[1]).toBe("java: javac is missing (a JDK is missing: no `java` on PATH; install the language's toolchain, as code-graph installs no language); name-based resolution makes its edges");
    const missing = same("no java: missing tools", JSON.parse(addon().toolsMissing(languages, JSON.stringify(empty))) as { offers: unknown[]; notes: string[] });
    expect(missing.notes).toEqual(["java: a JDK is missing: no `java` on PATH; install the language's toolchain, as code-graph installs no language; name-based resolution makes its edges"]);
  });

  test("an older JDK and a supported one, as the tools report lists them", () => {
    fakeProgram(path.join(userBin, "java"), "-version", 'java version "1.8.0_202"', "err");
    const older = same("an older jdk: rows", JSON.parse(addon().toolsRows(["java"], JSON.stringify(places()))) as ToolRow[]);
    expect(older[0]!.note).toContain("older than JDK 11, the lowest code-graph supports; install the language's toolchain, as code-graph installs no language");
    fakeProgram(path.join(userBin, "java"), "-version", 'openjdk version "21.0.1" 2023-10-17', "err");
    const rows = same("a supported jdk: rows", JSON.parse(addon().toolsRows(["java"], JSON.stringify(places()))) as ToolRow[]);
    expect(rows[0]).toMatchObject({ whose: "user", version: 'openjdk version "21.0.1" 2023-10-17' });
    same("a supported jdk: line", addon().toolsLine(JSON.stringify(rows[0])));
  });

  test("each case's note says once that code-graph installs no language, with the one fix and what falls back", () => {
    const notesOf = (where: CopyPlaces): string[] => (JSON.parse(addon().toolsMissing(["java"], JSON.stringify(where))) as { notes: string[] }).notes;
    const lineOf = (where: CopyPlaces): string => addon().toolsLine(JSON.stringify((JSON.parse(addon().toolsRows(["java"], JSON.stringify(where))) as ToolRow[])[0]));
    const cases: Record<string, CopyPlaces> = {};
    cases.missing = places({ searchPath: path.join(scratch, "empty") });
    const olderBin = path.join(scratch, "older-bin");
    fakeProgram(path.join(olderBin, "java"), "-version", 'java version "1.8.0_202"', "err");
    cases.older = places({ searchPath: olderBin });
    const brokenBin = path.join(scratch, "broken-bin");
    mkdirSync(brokenBin);
    writeFileSync(path.join(brokenBin, "java"), "#!/bin/sh\necho 'Unable to locate a Java Runtime.' >&2\nexit 1\n", { mode: 0o755 });
    cases["does not run"] = places({ searchPath: brokenBin });
    for (const [name, where] of Object.entries(cases)) {
      const notes = notesOf(where);
      expect(notes, name).toHaveLength(1);
      for (const text of [notes[0]!, lineOf(where)]) {
        expect(text.split("installs no language").length - 1, `${name}: ${text}`).toBe(1);
        expect(text, name).toContain("install the language's toolchain, as code-graph installs no language");
        expect(text, name).toContain("name-based resolution makes its edges");
      }
    }
    // The one fix for a tool code-graph installs is its install command, said once.
    const clangd = (JSON.parse(addon().toolsMissing(["c"], JSON.stringify(cases.missing))) as { offers: { why: string }[] }).offers[0]!.why;
    expect(clangd.split("tools install").length - 1).toBe(1);
  });

  test("a setting that names a `java` that does not run: the note names the setting as its one fix, and what falls back", () => {
    const stub = path.join(scratch, "setting-bin", "java");
    mkdirSync(path.dirname(stub));
    writeFileSync(stub, "#!/bin/sh\necho 'Unable to locate a Java Runtime.' >&2\nexit 1\n", { mode: 0o755 });
    settingNames("java", stub);
    const { notes } = JSON.parse(addon().toolsMissing(["java"], JSON.stringify(places()))) as { notes: string[] };
    expect(notes).toEqual([
      `java: the setting names ${stub} for \`java\`, which does not run (\`java -version\` failed: Unable to locate a Java Runtime.); point \`paths.java\` in ${path.join(state, TOOL_PATHS_FILE)} at a \`java\` that runs, or remove it; name-based resolution makes its edges`,
    ]);
    expect(notes[0]).not.toContain("installs no language");
  });

  test("a `java` that does not run, as macOS's stub with no JDK installed, is named by its command, never as a JDK", () => {
    const stub = path.join(userBin, "java");
    writeFileSync(stub, "#!/bin/sh\necho 'The operation couldn’t be completed. Unable to locate a Java Runtime.' >&2\nexit 1\n", { mode: 0o755 });
    const [row] = JSON.parse(addon().toolsRows(["java"], JSON.stringify(places()))) as ToolRow[];
    expect(row!.note).toBe(
      `the \`java\` at ${stub} does not run (\`java -version\` failed: The operation couldn’t be completed. Unable to locate a Java Runtime.); install the language's toolchain, as code-graph installs no language`,
    );
    expect(row!.note).not.toContain("JDK");
    expect(row!.note).not.toContain("user's a");
    const { notes } = JSON.parse(addon().toolsMissing(["java"], JSON.stringify(places()))) as { notes: string[] };
    expect(notes).toEqual([`java: ${row!.note}; name-based resolution makes its edges`]);
  });

  test("a row with a helper, built and not built yet, reads alike", () => {
    const base: ToolRow = { language: "go", tool: "the Go type checker", whose: "code-graph", version: "go1.22", path: "/x/go", note: "a note" };
    for (const built of [true, false]) {
      const row: ToolRow = { ...base, helper: { name: "gohelper", built, builtBy: "go1.22", path: "/s/tools/gohelper/abc" } };
      frozen.expect(`a row with a helper built ${built}`, addon().toolsLine(JSON.stringify(row)));
    }
    frozen.expect("a row with no note", addon().toolsLine(JSON.stringify({ ...base, note: null })));
  });

  test("the languages of the indexed base branch", async () => {
    const project = path.join(scratch, "project");
    gitRepo(project, { ".gitignore": ".code-graph/\n", "A.java": lines("class A { void f() { f(); } }"), "conf.json": '{ "a": 1 }\n' });
    const db = openGraphDb(project, null);
    try {
      const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).stdout.trim();
      await buildLayer(db, project, sha, BASE_LAYER, { force: true, strategy: "name-based" });
      const languages = frozen.expect("the languages of the indexed base branch", addon().toolsBaseLanguages(graphDbPath(project)));
      expect(languages).toEqual(["java", "json"]);
      expect(baseLanguages(db)).toEqual(languages);
    } finally {
      db.close();
    }
  });
});
