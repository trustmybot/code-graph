// The package root exports what an embedding program needs to match the graph: the markdown anchors a
// concept's design page is matched by (so its own link check uses the same ones), and the Actor type
// its writes are recorded under.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type Actor, anchorsOf, proseLines, slugify } from "../../src/index.ts";
import { AREA_EDGE_KINDS, type AreaEdges, areaEdges, AREA_EDGES_LIMIT, AREA_EDGES_LIMIT_MAX } from "../../src/index.ts";

setDefaultTimeout(30_000);

test("anchorsOf, proseLines and slugify from the package root give GitHub's anchors, skipping fenced code", () => {
  const markdown = ["# Where a language's tool comes from", "```", "# not a heading", "```", "## Edges on proof", "## Edges on proof"].join("\n");
  expect(slugify("Where a language's tool comes from")).toBe("where-a-languages-tool-comes-from");
  expect(proseLines(markdown).map((line) => line.line)).toEqual([1, 5, 6]);
  expect([...anchorsOf(markdown)]).toEqual(["where-a-languages-tool-comes-from", "edges-on-proof", "edges-on-proof-1"]);
});

test("the Actor type from the package root names a human, an agent or a program", () => {
  const actors: Actor[] = [{ kind: "human" }, { kind: "agent", role: "worker", host: "claude-code" }, { kind: "program", source: "acme" }];
  expect(actors.map((actor) => actor.kind)).toEqual(["human", "agent", "program"]);
});

test("areaEdges and its kinds and page bounds come from the package root", () => {
  expect(typeof areaEdges).toBe("function");
  expect([AREA_EDGE_KINDS, AREA_EDGES_LIMIT, AREA_EDGES_LIMIT_MAX]).toEqual([["call", "import"], 20, 100]);
  const views: AreaEdges["view"][] = ["pairs", "from", "to", "matrix"];
  expect(views).toHaveLength(4);
});
