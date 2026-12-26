// What an error of the TypeScript compiler costs, its process run on Bun (compiler-failures.ts holds
// the cases), and the lines the process says beside its answers.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { COMPILER, SCRIPT, SHOP, compilerFailuresOn, inputOf, scratch } from "./compiler-failures.ts";

compilerFailuresOn("Bun", process.execPath);

test("the process says which file it goes on to answer, on lines that start with its mark", () => {
  const input = inputOf(SHOP);
  mkdirSync(path.join(scratch, "src"));
  const request = JSON.stringify({ compiler: COMPILER, repoDir: scratch, files: input.files, configs: input.configs, nodes: input.nodes, calls: input.calls });
  const ran = spawnSync(process.execPath, [SCRIPT, "the-mark"], { input: `${request}\n`, encoding: "utf8" });
  const said = ran.stdout.split("\n").filter((line) => line !== "");
  expect(said.every((line) => line.startsWith("the-mark "))).toBe(true);
  const files = said.map((line) => (JSON.parse(line.slice("the-mark ".length)) as { answering?: string | null }).answering).filter((file) => file !== undefined);
  expect(files.slice(0, 3)).toEqual(["src/price.ts", "src/shop.ts", "src/till.ts"]);
  expect(files.at(-1)).toBeNull();
});
