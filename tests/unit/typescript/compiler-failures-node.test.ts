// What an error of the TypeScript compiler costs, its process run on Node (compiler-failures.ts holds the cases).
import { spawnSync } from "node:child_process";
import { compilerFailuresOn } from "./compiler-failures.ts";

compilerFailuresOn("Node", spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim());
