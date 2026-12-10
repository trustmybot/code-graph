#!/usr/bin/env bun
// The `code-graph` program: runs the command line and exits with its code.
import { runCli } from "./run.ts";

const code = await runCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  cwd: process.cwd(),
});
process.exit(code);
