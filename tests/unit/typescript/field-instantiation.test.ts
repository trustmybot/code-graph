// A class that makes an object of another class in its body, outside a method, does not extend it
// (docs/CODE_GRAPH.md, "Dead code"): a JSX element or a `new` in a field initializer or a static
// block is a construction, and only an `extends` clause names a base class. So a method of the same
// name as one of the constructed class is no override of it, by name and by type alike.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { installPinnedTools } from "../../lib/pinned-tools.ts";
import { git } from "../../lib/git.ts";
import { commitFiles, RECORD_IGNORE } from "../../lib/project.ts";
import { buildLayer, deadCode, openGraphDb } from "../../../src/index.ts";

// Every test file sets this: bun's 5s fails slow tests on a busy machine (tests/README.md).
setDefaultTimeout(30_000);

const lines = (...l: string[]) => [...l, ""].join("\n");

const FILES: Record<string, string> = {
  "tsconfig.json": '{ "compilerOptions": { "strict": true, "allowJs": true, "jsx": "preserve", "target": "es2022", "module": "esnext", "moduleResolution": "bundler" }, "include": ["src"] }\n',
  "src/parts.tsx": lines(
    "declare namespace JSX { interface IntrinsicElements { [name: string]: unknown } interface ElementClass { render(): unknown } }",
    "export class Widget {",
    "  render(): unknown { return null; }",
    "}",
    "export class Helper {",
    "  render(): unknown { return null; }",
    "}",
    "export class Base {",
    "  render(): unknown { return null; }",
    "}",
    "export function show(widget: Widget, helper: Helper, base: Base): void {",
    "  widget.render();",
    "  helper.render();",
    "  base.render();",
    "}",
  ),
  "src/holders.tsx": lines(
    'import { Base, Helper, Widget } from "./parts";',
    'import { Card } from "ui-kit";',
    "export class InField {",
    "  el = <Widget />;",
    "  render(): unknown { return null; }",
    "}",
    "export class InPair {",
    "  el = <Widget></Widget>;",
    "  render(): unknown { return null; }",
    "}",
    "export class Outside {",
    "  el = <Card />;",
    "  render(): unknown { return null; }",
    "}",
    "export class InExpression {",
    "  static Inner = class extends Widget {};",
    "  render(): unknown { return null; }",
    "}",
    "export class InStaticBlock {",
    "  static el: unknown;",
    "  static {",
    "    InStaticBlock.el = <Widget />;",
    "  }",
    "  render(): unknown { return null; }",
    "}",
    "export class NewInField {",
    "  made = new Helper();",
    "  render(): unknown { return null; }",
    "}",
    "export class NewInStaticBlock {",
    "  static made: Helper;",
    "  static {",
    "    NewInStaticBlock.made = new Helper();",
    "  }",
    "  render(): unknown { return null; }",
    "}",
    "export class Override extends Base {",
    "  el = <Widget />;",
    "  render(): unknown { return null; }",
    "}",
    "export class Both extends Widget {",
    "  el = <Widget />;",
    "  render(): unknown { return null; }",
    "}",
  ),
  "src/plain.jsx": lines(
    'import { Widget } from "./parts";',
    "export class Plain {",
    "  el = <Widget />;",
    "  render() { return null; }",
    "}",
  ),
};

const strategies = ["name-based", "type-based"] as const;
let project: string;
let db: Database;

beforeAll(async () => {
  await installPinnedTools();
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-field-instantiation-")));
  git(project, "init", "-q");
  const sha = commitFiles(project, { ".gitignore": RECORD_IGNORE, ...FILES }, "holders");
  db = openGraphDb(project, null);
  for (const strategy of strategies) await buildLayer(db, project, sha, strategy, { force: true, strategy });
}, 600_000);

afterAll(() => {
  db?.close();
  if (project) rmSync(project, { recursive: true, force: true });
});

const unused = (layer: string): string[] => deadCode(db, layer, { category: "unused", limit: 500 }).rows.map((row) => row.qualifiedName);

/** The classes `cls` has an `instantiates` edge to, each with whether the edge is a call. */
const made = (layer: string, cls: string): string[] =>
  (
    db
      .query("SELECT d.qualified_name AS name, e.call_state AS state FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'instantiates' AND s.qualified_name = ? ORDER BY name, state")
      .all(layer, cls) as { name: string; state: string | null }[]
  ).map((r) => `${r.name} ${r.state ?? "extends"}`);

describe.each(strategies)("%s", (layer) => {
  test.each(["InField", "InPair", "InStaticBlock", "Plain"])("a JSX element in the body of %s, outside a method, names no base class: its uncalled method is unused", (cls) => {
    expect(made(layer, cls)).toEqual(["Widget resolved"]);
    expect(unused(layer)).toContain(`${cls}.render`);
  });

  test.each(["NewInField", "NewInStaticBlock"])("a `new` in the body of %s, outside a method, names no base class: its uncalled method is unused", (cls) => {
    expect(made(layer, cls)).toEqual(["Helper resolved"]);
    expect(unused(layer)).toContain(`${cls}.render`);
  });

  test("an element of a component a package gives is made outside the repo, as a call of an import is", () => {
    const states = db
      .query("SELECT e.dst_name AS name, e.call_state AS state, e.dst_id AS target FROM edges e JOIN symbols s ON s.id = e.src_id WHERE e.layer = ? AND e.kind = 'instantiates' AND s.qualified_name = 'Outside'")
      .all(layer);
    expect(states).toEqual([{ name: "Card", state: "external", target: null }]);
    expect(unused(layer)).toContain("Outside.render");
  });

  test("the base of a class expression in a field initializer is no base of the class around it", () => {
    expect(made(layer, "InExpression")).not.toContain("Widget extends");
    expect(unused(layer)).toContain("InExpression.render");
  });

  test("an `extends` clause names the base class: an override of a called method is not unused, whatever the class constructs", () => {
    expect(made(layer, "Override")).toEqual(["Base extends", "Widget resolved"]);
    expect(unused(layer)).not.toContain("Override.render");
  });

  test("a class that extends the class it also constructs keeps its base", () => {
    expect(made(layer, "Both")).toContain("Widget extends");
    expect(unused(layer)).not.toContain("Both.render");
  });
});
