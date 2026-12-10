// The names the code graph gives itself. Each is a default: a program that embeds the package
// passes its own name, data folder or state folder in their place.
import { homedir } from "node:os";
import path from "node:path";

/** The program's name: in the commands its messages tell the reader to run, and its state folder's name. */
export const PROGRAM_NAME = "code-graph";

/** The folder in a repo's top folder that holds its graph files. */
export const DATA_DIR_NAME = ".code-graph";

/** The environment variable that names the machine-wide state folder outright. */
export const STATE_DIR_ENV = "CODE_GRAPH_STATE_DIR";

/**
 * Where a program keeps its machine-wide state, such as the language tools it installs: the
 * folder STATE_DIR_ENV names, else one folder per program under XDG_STATE_HOME (or
 * ~/.local/state), or under LOCALAPPDATA on Windows.
 */
export function programStateDir(name: string = PROGRAM_NAME, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  const named = env[STATE_DIR_ENV];
  if (named) return named;
  const home = env.HOME || env.USERPROFILE || homedir();
  const root = platform === "win32" ? env.LOCALAPPDATA || path.join(home, "AppData", "Local") : env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(root, name);
}
