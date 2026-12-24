// The unused and test-only lists and the types above a class (docs/CODE_GRAPH.md, "TypeScript and
// JavaScript: a method is judged with the types above its class"): an interface's own members are
// never listed, nor is an abstract method, a use of an interface's or an abstract method is a use of
// each method that implements it, and a
// method a base class outside the repo may call, and one only an unresolved use of its name may reach,
// is counted and not listed. By name and by type alike.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPinnedTools } from "../lib/pinned-tools.ts";
import { git } from "../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../lib/project.ts";
import { buildLayer, deadCode, type DeadCodeOptions, openGraphDb } from "../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  "tsconfig.json": '{ "compilerOptions": { "strict": true, "allowJs": true, "target": "es2022", "module": "esnext", "moduleResolution": "bundler" }, "include": ["src", "tests"] }\n',
  "src/types.ts": lines(
    "export interface Root { rooted(): void }",
    "export interface Store<T> extends Root { load(): T; drop?(): void; idle(): void }",
    "export type Shape = { area(): number };",
    "export interface Merged { fromInterface(): void }",
    "export class Merged { fromClass() {} }",
  ),
  "src/stores.ts": lines(
    'import type { Store } from "./types";',
    "export class Disk implements Store<string> {",
    '  load() { return "d"; }',
    "  drop() {}",
    "  idle() {}",
    "  rooted() {}",
    "  extra() {}",
    "}",
    "export class Net extends Disk {",
    '  load() { return "n"; }',
    "}",
    "export class Kept {",
    '  load() { return "k"; }',
    "  idle() {}",
    "  rooted() {}",
    "}",
    "export class Cache extends Kept implements Store<string> {}",
    "// It names the interface in a type and does not implement it.",
    "export class Holder {",
    "  constructor(readonly store: Store<string>) {}",
    "  rooted() {}",
    "}",
  ),
  "src/use.ts": lines(
    'import type { Store } from "./types";',
    "export function open(store: Store<string>) {",
    "  store.drop?.();",
    "  store.rooted();",
    "  return store.load();",
    "}",
  ),
  "src/outside.ts": lines(
    'import * as stream from "node:stream";',
    'import { Transform } from "node:stream";',
    "export class Upper extends Transform {",
    "  constructor() { super(); }",
    "  _transform() {}",
    "}",
    "export class Louder extends Upper { shout() {} }",
    "export class Lower extends stream.Transform { _flush() {} }",
    "export class Failure extends Error { explain() {} }",
    "export class Plain { alone() {} }",
    "export class Child extends Plain { apart() {} }",
    "export function wrap() { return class extends Transform { _final() {} }; }",
    "export class Sealed extends Transform {",
    "  #unasked() {}",
    "  get #size() { return 1; }",
    "  #asked() {}",
    '  "#quoted"() {}',
    "  private hidden() {}",
    "  static make() {}",
    "  _flush() { this.#asked(); }",
    "}",
  ),
  "src/named.ts": lines(
    "export interface Source { fetch(): void; send(): void; shut(): void }",
    "export abstract class Sink { abstract drain(): void }",
    "export class Remote implements Source {",
    "  fetch() {}",
    "  send() {}",
    "  shut() {}",
    "}",
    "export class Local { fetch() {} }",
    "export class Basin extends Sink { drain() {} }",
  ),
  "src/loose.ts": lines(
    'import type { Remote } from "./named";',
    "export function loose(cfg: any, remote: Remote) {",
    "  cfg.fetch();",
    "  cfg.drain();",
    "  cfg.send();",
    "  remote.send();",
    "}",
  ),
  "src/script.js": lines(
    'import { Transform } from "node:stream";',
    "export class Script extends Transform { _write() {} }",
    "export class Bare { quiet() {} }",
    "export class Below extends Bare { still() {} }",
  ),
  "src/testers.ts": lines(
    "export interface Probe { ping(): void }",
    "export class Real implements Probe { ping() {} }",
    'import { Transform } from "node:stream";',
    "export class Tested extends Transform { poke() {} }",
  ),
  "src/bases.ts": lines(
    "export abstract class Reader {",
    "  protected abstract open(): void;",
    "  abstract close(): void;",
    "  abstract get size(): number;",
    "  abstract seek(to: number): void;",
    "  abstract seek(to: string): void;",
    "  abstract skip(): void;",
    "  start() { this.open(); }",
    "  unasked() {}",
    "}",
    "export class Tape extends Reader {",
    "  open() {}",
    "  close() {}",
    "  get size() { return 1; }",
    "  seek() {}",
    "  skip() {}",
    "}",
    "export class Reel extends Tape { close() {} }",
    "export class Overloaded {",
    "  pick(a: string): void;",
    "  pick(a: number): void;",
    "  pick(a: unknown) {}",
    "}",
    "export function play(reader: Reader) {",
    "  reader.start();",
    "  reader.seek(1);",
    "  reader.close();",
    "  return reader.size;",
    "}",
  ),
  "tests/a.test.ts": lines(
    'import { Net } from "../src/stores";',
    'import { Real, Tested } from "../src/testers";',
    "declare function test(name: string, run: () => void): void;",
    'test("net", () => { const net = new Net(); net.load(); });',
    'test("real", () => { const real = new Real(); real.ping(); });',
    'test("tested", () => { const tested = new Tested(); tested.poke(); });',
  ),
};

const strategies = ["name-based", "type-based"] as const;
// Remote.fetch and Basin.drain; by name the calls on a `Store` are unresolved too, so also three methods of Disk and two of Kept.
const UNUSED_LEFT_OUT = { "name-based": 7, "type-based": 2 };
let project: string;
let db: Database;

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-dead-interfaces-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "stores");
  db = openGraphDb(project, null);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const listed = (layer: string, category: DeadCodeOptions["category"]): string[] => deadCode(db, layer, { category, kind: "method", limit: 200 }).rows.map((row) => row.qualifiedName);

describe.each(strategies)("%s", (layer) => {
  const unused = () => listed(layer, "unused");
  const anywhere = () => [...unused(), ...listed(layer, "test-only"), ...listed(layer, "file-local")];

  test("a member of an interface or of an object type is in no list, used or not", () => {
    for (const member of ["Root.rooted", "Store.load", "Store.drop", "Store.idle", "Shape.area", "Merged.fromInterface", "Probe.ping"]) expect(anywhere()).not.toContain(member);
    expect(unused()).toContain("Merged.fromClass");
  });

  test("a call through the interface, plain or optional, uses the method that implements it", () => {
    expect(anywhere()).not.toContain("Disk.load");
    expect(anywhere()).not.toContain("Disk.drop");
  });

  test("it does so through a parent interface, through a base class that implements it, and for a method a class inherits", () => {
    expect(anywhere()).not.toContain("Disk.rooted");
    expect(anywhere()).not.toContain("Net.load");
    expect(anywhere()).not.toContain("Kept.load");
    expect(anywhere()).not.toContain("Kept.rooted");
  });

  test("a method the interface does not declare, one nothing calls through it, and one of a class that only names it in a type stay unused", () => {
    expect(unused()).toEqual(expect.arrayContaining(["Disk.extra", "Disk.idle", "Kept.idle", "Holder.rooted"]));
  });

  test("a method only a test calls stays test-only when no production code uses the interface's", () => {
    expect(listed(layer, "test-only")).toEqual(["Real.ping"]);
  });

  test("a method of a class with a base outside the repo, itself or through a base of the repo, is counted and not listed", () => {
    for (const method of ["Upper._transform", "Louder.shout", "Lower._flush", "Failure.explain", "Script._write", "Tested.poke"]) expect(anywhere()).not.toContain(method);
    // The six, and Sealed's quoted, private and static methods and its _flush.
    expect(deadCode(db, layer).outsideBaseLeftOut).toBe(10);
    expect(deadCode(db, layer, { kind: "function" }).outsideBaseLeftOut).toBe(0);
  });

  test("a `#private` method, which no base class can name, is judged as any other; a quoted name, `private` and static are held back", () => {
    expect(unused()).toEqual(expect.arrayContaining(["Sealed.#unasked", "Sealed.#size"]));
    for (const method of ["Sealed.#asked", "Sealed.#quoted", "Sealed.hidden", "Sealed.make"]) expect(anywhere()).not.toContain(method);
  });

  test("a method that only an unresolved use of the name it implements may reach is counted, not listed; one that implements nothing is listed", () => {
    for (const method of ["Remote.fetch", "Basin.drain"]) expect(anywhere()).not.toContain(method);
    expect(unused()).toEqual(expect.arrayContaining(["Local.fetch", "Remote.shut"]));
    const counted = deadCode(db, layer, { category: "file-local", limit: 1 }).unusedLeftOut;
    expect(counted).toBe(UNUSED_LEFT_OUT[layer]);
    expect(deadCode(db, layer, { kind: "method" }).unusedLeftOut).toBe(counted);
    expect(deadCode(db, layer, { kind: "function" }).unusedLeftOut).toBe(0);
  });

  test("a constructor is judged by its class, whatever its base", () => {
    expect(unused()).not.toContain("Upper.constructor");
  });

  test("a method of a class whose bases are all the repo's stays unused", () => {
    expect(unused()).toEqual(expect.arrayContaining(["Plain.alone", "Child.apart", "Bare.quiet", "Below.still"]));
  });

  test("an abstract method is in no list, used or not", () => {
    for (const member of ["Reader.open", "Reader.close", "Reader.size", "Reader.seek", "Reader.skip"]) expect(anywhere()).not.toContain(member);
  });

  test("a use of an abstract method is a use of each method that overrides it, at any depth", () => {
    for (const member of ["Tape.open", "Tape.close", "Tape.size", "Tape.seek", "Reel.close"]) expect(anywhere()).not.toContain(member);
  });

  test("an override nothing calls through the base and a method with a body nothing calls stay unused", () => {
    expect(unused()).toEqual(expect.arrayContaining(["Tape.skip", "Reader.unasked"]));
  });

  test("a method with overload signatures is one row, its implementation's", () => {
    expect(deadCode(db, layer, { category: "unused", limit: 200 }).rows.filter((row) => row.qualifiedName === "Overloaded.pick").map((row) => row.line)).toEqual([22]);
  });

  test("a reader finds what a class implements by the edge's hint", () => {
    const above = db
      .query("SELECT s.name || ' ' || d.name AS pair FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'uses_type' AND e.hint = '<heritage>' ORDER BY pair")
      .all(layer) as { pair: string }[];
    expect(above.map((row) => row.pair)).toEqual(["Cache Store", "Disk Store", "Real Probe", "Remote Source", "Store Root"]);
  });
});

// The two counts of what unresolved uses leave out: one project without such uses, one with them.
const PROVEN: Record<string, string> = {
  "tsconfig.json": FILES["tsconfig.json"]!,
  "src/stores.ts": lines(
    'import { below } from "./below";',
    "export interface Store { tested(): void; chained(): void; idle(): void; probed(): void }",
    "export class Disk implements Store { tested() {} chained() {} idle() {} probed() { below(); } }",
    "export class Plain { tested() {} chained() {} idle() {} probed() {} }",
  ),
  "src/below.ts": lines("export function below() {}"),
  "src/run.ts": lines(
    'import type { Disk, Plain } from "./stores";',
    "export function run(disk: Disk, plain: Plain) { disk.chained(); plain.chained(); }",
  ),
  "src/one-file.ts": lines("export interface Lone { solo(): void }", "export class Only implements Lone { solo() {} }"),
  // A base outside the repo may call `go` and `rest`, so what `go` calls has a caller tests are not known to be behind.
  "src/outside.ts": lines(
    'import { Base } from "outside";',
    'import { helper, Tool } from "./helper";',
    "export interface Resting { rest(): void }",
    "export class Middle extends Base implements Resting { go() { helper(); const tool = new Tool(); tool.fix(); } rest() {} }",
  ),
  "src/helper.ts": lines("export function helper() {}", "export class Tool { fix() {} }"),
  // Each file calls the next, and a test calls the first.
  "src/first.ts": lines('import { second } from "./second";', "export function first() { second(); }"),
  "src/second.ts": lines('import { Third } from "./third";', "export function second() { const third = new Third(); third.third(); }"),
  "src/third.ts": lines('import { fourth } from "./fourth";', "export class Third { third() { fourth(); } }"),
  "src/fourth.ts": lines("export function fourth() {}"),
  "src/outer.ts": lines('import { inner } from "./inner";', "export function outer() { inner(); }"),
  "src/inner.ts": lines("export function inner() {}"),
  "src/shared.ts": lines("export function shared() {}", "export class Shared { sharedMethod() {} }"),
  "src/start.ts": lines('import { shared, Shared } from "./shared";', "shared();", "const held = new Shared();", "held.sharedMethod();"),
  "src/nearby.ts": lines("export function nearby() {}", "nearby();"),
  // `file-local` has `aid` once an unresolved use takes `entry` out of `test-only`.
  "src/entry.ts": lines("export function entry() { aid(); }", "export function aid() {}"),
  "src/nobody.ts": lines("export function nobody() {}"),
  "tests/a.test.ts": lines(
    'import { entry } from "../src/entry";',
    'import { first } from "../src/first";',
    'import { outer } from "../src/outer";',
    'import { Middle } from "../src/outside";',
    'import { run } from "../src/run";',
    'import { shared, Shared } from "../src/shared";',
    'import { Disk, Plain } from "../src/stores";',
    "declare function test(name: string, run: () => void): void;",
    'test("both", () => { const disk = new Disk(); const plain = new Plain(); disk.tested(); plain.tested(); run(disk, plain); });',
    'test("chains", () => { first(); outer(); entry(); });',
    'test("outside", () => { const middle = new Middle(); middle.go(); });',
    'test("shared", () => { shared(); const held = new Shared(); held.sharedMethod(); });',
  ),
};
const LOOSE = ["tested", "chained", "idle", "rest", "helper", "fix", "second", "outer", "inner", "entry", "shared", "sharedMethod", "nearby", "nobody"];
const UNRESOLVED: Record<string, string> = {
  "src/loose.ts": lines(`export function loose(cfg: any) { ${LOOSE.map((name) => `cfg.${name}();`).join(" ")} }`),
  "src/one-file.ts": PROVEN["src/one-file.ts"]! + lines("export function lone(cfg: any) { cfg.solo(); }"),
  "tests/loose.test.ts": lines("export function probe(cfg: any) { cfg.probed(); }"),
};

describe("each count is of what its list has when the unresolved uses are ignored, and no list has with them", () => {
  const dbs: Database[] = [];
  const roots: string[] = [];
  beforeAll(async () => {
    for (const files of [PROVEN, { ...PROVEN, ...UNRESOLVED }]) {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-dead-left-out-")));
      roots.push(root);
      git(root, "init", "-q");
      const sha = commitFiles(root, { ".gitignore": RECORD_IGNORE, ...files }, "stores");
      const built = openGraphDb(root, null);
      dbs.push(built);
      for (const strategy of strategies) await buildLayer(built, root, sha, strategy, { force: true, strategy });
    }
  }, 600_000);
  afterAll(() => {
    for (const built of dbs) built.close();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  describe.each(strategies)("%s", (layer) => {
    const lists = (built: Database, kind?: DeadCodeOptions["kind"]) => {
      const names = (category: DeadCodeOptions["category"]) => deadCode(built, layer, { category, kind, limit: 200 }).rows.map((row) => row.qualifiedName).sort();
      const { testOnlyLeftOut, unusedLeftOut, outsideBaseLeftOut } = deadCode(built, layer, { kind });
      return { unused: names("unused"), testOnly: names("test-only"), fileLocal: names("file-local"), testOnlyLeftOut, unusedLeftOut, outsideBaseLeftOut };
    };

    test.each([undefined, "function", "method", "type"] as const)("the counts are the sizes of the differences (kind %s)", (kind) => {
      const without = lists(dbs[0]!, kind);
      const withUses = lists(dbs[1]!, kind);
      const anywhere = [...withUses.unused, ...withUses.testOnly, ...withUses.fileLocal];
      const lost = (names: string[]) => names.filter((name) => !anywhere.includes(name));
      expect([without.testOnlyLeftOut, without.unusedLeftOut]).toEqual([0, 0]);
      expect(withUses.testOnlyLeftOut).toBe(lost(without.testOnly).length);
      expect(withUses.unusedLeftOut).toBe(lost(without.unused).length);
      expect(withUses.outsideBaseLeftOut).toBe(without.outsideBaseLeftOut);
    });

    test("a symbol is counted when an unresolved use names it or a caller tests reach it through, and not when a proven use or a base outside the repo keeps it out", () => {
      const without = lists(dbs[0]!);
      const withUses = lists(dbs[1]!);
      const anywhere = [...withUses.unused, ...withUses.testOnly, ...withUses.fileLocal];
      const lost = (names: string[]) => names.filter((name) => !anywhere.includes(name));
      expect(lost(without.testOnly)).toEqual(["Disk.chained", "Disk.tested", "Plain.chained", "Plain.tested", "Third", "Third.third", "entry", "fourth", "inner", "outer", "second"]);
      expect(lost(without.unused)).toEqual(["Disk.idle", "Disk.probed", "Only.solo"]);
      expect(withUses).toMatchObject({ testOnlyLeftOut: 11, unusedLeftOut: 3, outsideBaseLeftOut: 2 });
      expect(withUses.testOnly).toContain("first");
      expect(without.testOnly).toContain("aid");
      expect(withUses.unused).toEqual(expect.arrayContaining(["Plain.idle", "Plain.probed", "nobody"]));
      expect(withUses.fileLocal).toEqual(expect.arrayContaining(["aid", "nearby"]));
      for (const name of ["helper", "Tool.fix", "Middle.go", "Middle.rest", "shared", "Shared.sharedMethod"]) expect([...without.unused, ...without.testOnly, ...without.fileLocal, ...anywhere]).not.toContain(name);
    });
  });
});
