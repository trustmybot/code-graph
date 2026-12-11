// A program that builds with its own places (CopyPlaces.program) is the one every tool message
// names: its tools folder, its copy, its install command, the lowest version it supports. The
// stored whose value of its own copy is its name, so a layer it built stays fresh for it alone.
// No test downloads anything: the fetch is a stub and every copy is a small program in a scratch folder.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolCopy } from "../../src/languages/contract.ts";
import { type CopyPlaces, findCopy, machineKind, toolsFolder } from "../../src/tooling/tool-copy.ts";
import { installTool } from "../../src/tooling/tool-install.ts";
import { toolLine, type ToolRow } from "../../src/tooling/tool-report.ts";
import { zipEntries } from "../../src/tooling/zip.ts";

setDefaultTimeout(30_000);

let scratch: string;
let userBin: string;
let state: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "tool-messages-program-")));
  userBin = path.join(scratch, "user-bin");
  state = path.join(scratch, "state");
  mkdirSync(userBin, { recursive: true });
  mkdirSync(state, { recursive: true });
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const acme = (): CopyPlaces => ({ searchPath: userBin, stateDir: state, program: "acme" });

/** A program at `file` that prints `report` when asked its version. */
function fakeProgram(file: string, report: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ["#!/bin/sh", `if [ "$1" = "--version" ]; then echo '${report}'; exit 0; fi`, "exit 1", ""].join("\n"));
  chmodSync(file, 0o755);
}

const ASSET = { url: "https://example.invalid/widget.gz", archive: { format: "gzip" as const }, sha256: "00" };
const RELEASE = { version: "2.5", page: "https://example.invalid", assets: { [machineKind()]: ASSET } };

const WIDGET: ToolCopy = {
  program: "widget",
  what: "widget",
  versionArgs: ["--version"],
  report: ({ stdout }) => stdout.trim(),
  lowest: "widget 2.0",
  supported: (report) => Number(/widget (\d+)/.exec(report)?.[1] ?? 0) >= 2,
  programInstalls: true,
  release: RELEASE,
};

const LANGUAGE_COMMAND: ToolCopy = { ...WIDGET, program: "lang", what: "lang", programInstalls: false, release: undefined };

const LIBRARY: ToolCopy = { library: "widgetlib", what: "widgetlib", holds: ["lib/main.js"], release: { ...RELEASE, version: "1.2.3" } };

/** The text of a search's answer: why it is missing, or its note. */
function textOf(tool: ToolCopy, places: CopyPlaces): string {
  const found = findCopy(tool, places);
  return "missing" in found ? found.missing : (found.note ?? "");
}

function expectAcme(text: string): void {
  expect(text).toContain("acme");
  expect(text).not.toContain("code-graph");
}

describe("findCopy names the program of the places", () => {
  test("a missing program: acme's tools folder and acme tools install", () => {
    const text = textOf(WIDGET, acme());
    expect(text).toContain("acme's tools folder");
    expect(text).toContain("`acme tools install`");
    expectAcme(text);
  });

  test("an older copy of the user's and none of acme's: the lowest acme supports", () => {
    fakeProgram(path.join(userBin, "widget"), "widget 1.0");
    const text = textOf(WIDGET, acme());
    expect(text).toContain("the lowest acme supports");
    expect(text).toContain("acme's tools folder holds no copy");
    expectAcme(text);
  });

  test("an older copy of the user's and acme's own: the note says acme's copy is used, and whose is acme", () => {
    fakeProgram(path.join(userBin, "widget"), "widget 1.0");
    fakeProgram(path.join(toolsFolder(state), "widget", "bin", "widget"), "widget 2.5");
    const found = findCopy(WIDGET, acme());
    expect("whose" in found && found.whose).toBe("acme");
    expectAcme("note" in found ? (found.note ?? "") : "");
    expect("note" in found ? found.note : "").toContain("acme's copy is used");
  });

  test("acme's own copy that does not run: acme's copy", () => {
    const own = path.join(toolsFolder(state), "widget", "bin", "widget");
    mkdirSync(path.dirname(own), { recursive: true });
    writeFileSync(own, "#!/bin/sh\nexit 1\n");
    chmodSync(own, 0o755);
    const text = textOf(WIDGET, acme());
    expect(text).toContain(`acme's copy at ${own}`);
    expectAcme(text);
  });

  test("a language's own command missing: acme installs no language", () => {
    fakeProgram(path.join(userBin, "lang"), "widget 1.0");
    const text = textOf(LANGUAGE_COMMAND, acme());
    expect(text).toContain("acme installs no language");
    expectAcme(text);
  });

  test("a missing library: acme's tools folder", () => {
    const text = textOf(LIBRARY, acme());
    expect(text).toContain("acme's tools folder holds no widgetlib 1.2.3");
    expect(text).toContain("`acme tools install`");
    expectAcme(text);
  });

  test("a library at another version, then one lacking a file: acme's copy, acme uses only", () => {
    const folder = path.join(toolsFolder(state), "widgetlib");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ version: "0.9" }));
    const other = textOf(LIBRARY, acme());
    expect(other).toContain("acme's copy at");
    expect(other).toContain("acme uses only 1.2.3");
    expectAcme(other);
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const lacking = textOf(LIBRARY, acme());
    expect(lacking).toContain("lacks lib/main.js");
    expectAcme(lacking);
  });

  test("a library at the pin with every file: acme's copy, whose is acme; with default places, code-graph", () => {
    const folder = path.join(toolsFolder(state), "widgetlib");
    mkdirSync(path.join(folder, "lib"), { recursive: true });
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeFileSync(path.join(folder, "lib", "main.js"), "");
    expect(findCopy(LIBRARY, acme())).toEqual({ whose: "acme", path: folder, version: "1.2.3" });
    expect(findCopy(LIBRARY, { searchPath: userBin, stateDir: state })).toEqual({ whose: "code-graph", path: folder, version: "1.2.3" });
  });

  test("a tool with no release for the machine: acme has no release of it", () => {
    const text = textOf({ ...WIDGET, release: { ...RELEASE, assets: {} } }, acme());
    expect(text).toContain(`acme has no release of it for ${machineKind()}`);
    expectAcme(text);
  });

  test("default places still name code-graph", () => {
    const text = textOf(WIDGET, { searchPath: userBin, stateDir: state });
    expect(text).toContain("code-graph's tools folder");
    expect(text).toContain("`code-graph tools install`");
  });
});

describe("the install names the program of the places", () => {
  const noFetch = async (): Promise<Response> => new Response(new Uint8Array([1, 2, 3]));

  test("a language's own command, a release missing for the machine, a checksum mismatch", async () => {
    const results = [
      await installTool(LANGUAGE_COMMAND, { places: acme(), fetch: noFetch }),
      await installTool(WIDGET, { places: acme(), fetch: noFetch, platform: "plan9-mips" }),
      await installTool(WIDGET, { places: acme(), fetch: noFetch }),
    ];
    const texts = results.map((result) => ("failed" in result ? result.failed : ""));
    expect(texts[0]).toContain("acme installs a tool, never a language");
    expect(texts[1]).toContain("acme has no release of widget for plan9-mips");
    expect(texts[2]).toContain("acme carries 00");
    for (const text of texts) expectAcme(text);
  });

  test("a zip archive it does not read names the program given", () => {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt32LE(0xffffffff, 16);
    expect(() => zipEntries(end, "acme")).toThrow("a Zip64 archive, which acme does not read");
    expect(() => zipEntries(end)).toThrow("a Zip64 archive, which code-graph does not read");
  });
});

describe("the tool report names the program given", () => {
  const row: ToolRow = { language: "widgetlang", tool: "widget", whose: "acme", version: "widget 2.5", path: "/x/widget", note: null };

  test("acme's own copy reads as acme's copy; the code-graph command's as code-graph's", () => {
    expect(toolLine(row)).toContain("acme's copy");
    expect(toolLine(row)).not.toContain("code-graph");
    expect(toolLine({ ...row, whose: "code-graph" })).toContain("code-graph's copy");
  });

  test("the row of acme's own copy that findCopy gives reads as acme's copy", () => {
    fakeProgram(path.join(toolsFolder(state), "widget", "bin", "widget"), "widget 2.5");
    const found = findCopy(WIDGET, acme());
    if ("missing" in found) throw new Error(found.missing);
    expect(toolLine({ language: "widgetlang", tool: "widget", whose: found.whose, version: found.version, path: found.path, note: null })).toContain("widget, acme's copy, widget 2.5");
  });
});
