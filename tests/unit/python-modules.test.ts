// The Python code graph's modules (src/languages/python/README.md, "The module
// contract"): a module the registry does not list reaches the tool through the contract alone, its
// settings file, its copy of a file and its rule; and of two modules that give a copy of one file,
// the first registered module's copy is kept and the later one's is dropped. A module's may edge rule
// carries the name the module declares for it, and the names are checked before any call is asked.
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolAnswer, ToolInput } from "../../src/languages/contract.ts";
import type { PythonFacts } from "../../src/languages/python/facts.ts";
import { type FileOverlay, moduleConfigFiles, moduleContributions, PYTHON_MODULES, type PythonModule } from "../../src/languages/python/modules/registry.ts";
import { type MayEdgeRule, mayEdgeRules, NOT_MINE, type MustEdgeRule } from "../../src/languages/python/rules/registry.ts";
import { pyright, pyrightWith } from "../../src/languages/python/tool.ts";
import { findCopy, machinePlaces } from "../../src/tooling/tool-copy.ts";
import { installPinnedTools } from "../lib/pinned-tools.ts";

setDefaultTimeout(30_000);

/** A copy of a file with a line put before its text: every offset moves by the line's length. */
const prefixed = (line: string, original: string): FileOverlay => ({
  render: () => `${line}\n${original}`,
  toOverlay: (offset) => offset + line.length + 1,
});

/** A module that gives a copy of each named file with `line` before its text, shows it to pyright, and adds the rules given. */
function fakeModule(name: string, line: string, copied: readonly string[], mustEdgeRules: readonly MustEdgeRule[] = []): PythonModule & { configsSeen: ReadonlyMap<string, string>[] } {
  const configsSeen: ReadonlyMap<string, string>[] = [];
  return {
    name,
    configFiles: new Set([`${name}.ini`]),
    configsSeen,
    contribute: ({ files, facts, configs }) => {
      configsSeen.push(configs);
      const overlays = new Map(copied.map((file) => [file, prefixed(line, files.get(file)!)]));
      facts.show(new Map([...overlays].map(([file, overlay]) => [file, overlay.render()])));
      return { overlays, mustEdgeRules, mayEdgeRules: [] };
    },
  };
}

describe("moduleContributions puts the modules' parts together", () => {
  const files = new Map([
    ["a.py", "x = 1\n"],
    ["b.py", "y = 2\n"],
  ]);
  /** Facts that record each show, which is all a fake module asks of them. */
  const recordingFacts = () => {
    const shown: Map<string, string>[] = [];
    return { shown, facts: { show: (texts: ReadonlyMap<string, string>) => void shown.push(new Map(texts)) } as unknown as PythonFacts };
  };
  const rule = (name: string): MustEdgeRule => ({ name, final: false, answer: () => NOT_MINE });

  test("no module gives nothing and shows pyright no copy", () => {
    const { shown, facts } = recordingFacts();
    const part = moduleContributions([], { files, facts, configs: new Map() });
    expect([...part.overlays.keys()]).toEqual([]);
    expect(part.mustEdgeRules).toEqual([]);
    expect(part.mayEdgeRules).toEqual([]);
    expect(shown).toEqual([new Map()]);
  });

  test("of two copies of one file the first registered module's is kept, a file only the later one copies is its, and pyright is left reading the copies kept", () => {
    const { shown, facts } = recordingFacts();
    const first = fakeModule("first", "# first", ["a.py"], [rule("first's rule")]);
    const second = fakeModule("second", "# second", ["a.py", "b.py"], [rule("second's rule")]);
    const part = moduleContributions([first, second], { files, facts, configs: new Map() });
    expect(part.overlays.get("a.py")!.render()).toBe("# first\nx = 1\n");
    expect(part.overlays.get("b.py")!.render()).toBe("# second\ny = 2\n");
    expect(part.mustEdgeRules.map((r) => r.name)).toEqual(["first's rule", "second's rule"]);
    // The second module showed its own copy of a.py last; the tool shows the kept one after it.
    expect(shown.at(-1)).toEqual(
      new Map([
        ["a.py", "# first\nx = 1\n"],
        ["b.py", "# second\ny = 2\n"],
      ]),
    );
  });

  test("the modules' settings files are every module's, and the registry's are the ones pyright reads", () => {
    expect([...moduleConfigFiles([fakeModule("first", "", []), fakeModule("second", "", [])])].sort()).toEqual(["first.ini", "second.ini"]);
    for (const file of moduleConfigFiles(PYTHON_MODULES)) expect(pyright.reads!(file)).toBe(true);
  });
});

describe("a module reaches the tool through the contract", () => {
  beforeAll(installPinnedTools);

  let project: string;
  beforeEach(() => {
    project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-modules-")));
    // A virtual environment at the repo's top, with no package: the tool needs one, and runs nothing.
    mkdirSync(path.join(project, ".venv"));
    writeFileSync(path.join(project, ".venv", "pyvenv.cfg"), "home = /nowhere\n");
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  const SOURCE = "def target():\n    return 1\n\n\ndef caller():\n    zap()\n";

  test("a second module's settings file is read, the first module's copy of a file is the one pyright reads and calls are found in, and the second module's rule answers in the walk", async () => {
    const seen: { text: string | undefined; at: number }[] = [];
    // The second module's rule: a call of `zap` resolves to the graph's first node, by the module's own reading.
    const zapRule: MustEdgeRule = {
      name: "a call of zap",
      final: true,
      answer: (call, _soFar, ctx) => {
        if (call.kind !== "named" || call.name.d.value !== "zap") return NOT_MINE;
        seen.push({ text: ctx.facts.text(call.uri), at: call.name.start });
        return { nodes: [0] };
      },
    };
    const first = fakeModule("first", "# first", ["t.py"]);
    const second = fakeModule("second", "# the second module's longer line", ["t.py"], [zapRule]);
    const tool = pyrightWith([first, second]);
    expect(tool.reads!("first.ini")).toBe(true);
    expect(tool.reads!("second.ini")).toBe(true);
    expect(tool.reads!("third.ini")).toBe(false);

    const found = findCopy(tool.copy, machinePlaces());
    if ("missing" in found) throw new Error(found.missing);
    // pyright loads no tree-sitter parser.
    const opened = await tool.open(project, found, () => Promise.reject(new Error("pyright asks for no parser")));
    if ("unavailable" in opened) throw new Error(opened.unavailable);
    const configs = new Map([["second.ini", "[second]\n"]]);
    const input: ToolInput = {
      files: new Map([["t.py", SOURCE]]),
      configs,
      read: () => undefined,
      nodes: [
        { path: "t.py", name: "target", start: 1, end: 2 },
        { path: "t.py", name: "caller", start: 5, end: 6 },
      ],
      calls: [{ path: "t.py", pos: SOURCE.indexOf("zap"), name: "zap" }],
    };
    const answers = (await opened.answer(input, () => {}, () => {})) as ToolAnswer[];

    expect(answers).toEqual([{ nodes: [0] }]);
    expect(second.configsSeen.map((c) => c.get("second.ini"))).toEqual(["[second]\n"]);
    expect(seen).toEqual([{ text: `# first\n${SOURCE}`, at: SOURCE.indexOf("zap") + "# first\n".length }]);
  });
});

describe("a may edge rule's name is the module's own", () => {
  const named = (name: string): MayEdgeRule => ({ name, pass: "every call", candidates: () => [] });

  test("a module's rule with a name of its own joins the core rules after them", () => {
    expect(mayEdgeRules([named("framework-x")]).map((r) => r.name)).toEqual(["override", "parameter", "attribute", "instance", "framework-x"]);
  });

  test("an empty name, a name two module rules share and a core rule's name are refused", () => {
    expect(() => mayEdgeRules([named(" ")])).toThrow("a may edge rule's name is empty");
    expect(() => mayEdgeRules([named("x"), named("x")])).toThrow('two may edge rules are named "x"');
    expect(() => mayEdgeRules([named("parameter")])).toThrow('two may edge rules are named "parameter"');
  });

  test("the pytest module declares its parametrize rule, and the registry's modules' names pass the check", () => {
    const pytest = PYTHON_MODULES.find((m) => m.name === "pytest")!;
    const facts = { show: () => {}, tree: () => undefined } as unknown as PythonFacts;
    const { mayEdgeRules: rules } = pytest.contribute({ files: new Map(), facts, configs: new Map() });
    expect(rules.map((r) => [r.name, r.pass])).toEqual([["parametrize", "every call"]]);
    expect(mayEdgeRules(rules).map((r) => r.name)).toEqual(["override", "parameter", "attribute", "instance", "parametrize"]);
  });
});
