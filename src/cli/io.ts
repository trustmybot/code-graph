// What every command of `code-graph` shares: where it writes, how it fails, and how it reads its
// arguments. A usage error exits 2 and a failure the command explains exits 1.
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { InstallOptions } from "../index.ts";

/** Where a command writes and where it runs; `install` replaces parts of how tools are downloaded, for tests. */
export type Io = {
  out(text: string): void;
  err(text: string): void;
  /** The folder the command runs in: the repo is the git repo holding it unless --repo names one. */
  cwd: string;
  install?: Partial<Omit<InstallOptions, "places">>;
};

/** The program's name, as every message names it. */
export const PROGRAM = "code-graph";

/** Arguments the command cannot take: the command line is wrong, and its usage says how to write it. */
export class UsageError extends Error {}

/** A failure the command explains, such as a repo with no code graph yet. */
export class CliError extends Error {}

/** The options every command takes. */
export const COMMON_OPTIONS = {
  repo: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

/** The lines every command's usage ends with. */
export const COMMON_USAGE = `  --repo <dir>   the repo: its top folder is found from <dir>; default the git repo holding the current folder
  --json         print machine output
  --help         print this help`;

type Options = NonNullable<ParseArgsConfig["options"]>;

/** Parses a command's arguments with the common options added; a malformed command line is a UsageError. */
export function parseCommand<T extends Options>(args: readonly string[], options: T) {
  try {
    return parseArgs({ args: [...args], options: { ...COMMON_OPTIONS, ...options }, allowPositionals: true, strict: true });
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError(error.message);
    throw error;
  }
}

/** Writes a value as the --json output. */
export function writeJson(io: Io, value: unknown): void {
  io.out(JSON.stringify(value, null, 2));
}
