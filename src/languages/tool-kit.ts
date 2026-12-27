// What the language tools share about the program's tools folder and versions, kept inside languages/ so a
// language's tool reads it as a sibling; tool-copy.ts uses it through the folder's entry point.
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { PROGRAM_NAME, programStateDir } from "../program.ts";

/**
 * The machine's places the order looks in: the PATH it searches, and the program's machine-wide state
 * folder; the program's name, for the command its messages name (PROGRAM_NAME when not given); and the
 * user's home, where installers such as uv's put their programs (only PATH is searched without it).
 */
export type CopyPlaces = { searchPath: string; stateDir: string; program?: string; home?: string };

/** The program's tools folder, inside its machine-wide state folder: one folder per tool, holding `bin/<program>`, or a library's package. */
export const TOOLS_FOLDER = "tools";

/** The program's tools folder in a state folder. */
export const toolsFolder = (stateDir: string): string => path.join(stateDir, TOOLS_FOLDER);

/** The user's home folder as the environment names it: HOME, else on Windows USERPROFILE, which Node's os.homedir reads there. */
export const homeFolder = (env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined => env.HOME || (platform === "win32" && env.USERPROFILE) || undefined;

/**
 * The machine's places now: its PATH and the state folder of the program `program`
 * (programStateDir: STATE_DIR_ENV moves it only for the code-graph command, never another program's).
 */
export function machinePlaces(env: NodeJS.ProcessEnv = process.env, program: string = PROGRAM_NAME): CopyPlaces {
  const home = homeFolder(env);
  return { searchPath: env.PATH ?? "", stateDir: programStateDir(program, env), program, ...(home ? { home } : {}) };
}

/** Whether a version, as numbers, is at or above the lowest, as numbers: a part not given is 0. */
export function atLeast(version: readonly number[], lowest: readonly number[]): boolean {
  for (let i = 0; i < Math.max(version.length, lowest.length); i++) {
    const a = version[i] ?? 0;
    const b = lowest[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The numbers of a dotted version, such as `1.92.0`. */
export const versionNumbers = (text: string): number[] => text.split(".").map((part) => Number.parseInt(part, 10) || 0);

/** A program's file name on this platform. */
export const fileName = (program: string): string => (process.platform === "win32" ? `${program}.exe` : program);

/** Whether a file is there and may be run. */
export function runnable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first folder of a search path that holds the program. */
export function onPath(program: string, folders: readonly string[]): string | null {
  for (const folder of folders) {
    if (folder === "") continue;
    const file = path.join(folder, fileName(program));
    if (runnable(file)) return file;
  }
  return null;
}
