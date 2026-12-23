// Folders for tests that run a language tool. A tool that reads a scratch copy of the repo starts
// only when its state folder, and each folder above that, can be written to by no other user
// (rust/tools/src/scratch.rs). Linux's temporary folder is every user's, so a test's state folder is
// made here instead: in the temporary folder when that is the user's alone, else in the user's cache
// folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

/** Whether only this user, or root, can write to the folder and to each above it. The product's rule accepts more. */
function isPrivate(folder: string): boolean {
  if (process.platform === "win32") return true;
  const { uid, mode } = statSync(folder);
  if ((uid !== 0 && uid !== process.getuid!()) || (mode & 0o022) !== 0) return false;
  return path.dirname(folder) === folder || isPrivate(path.dirname(folder));
}

/** The one folder of this run that holds every folder made here, kept on the global object, as bun may load this module once per test file. */
const run = globalThis as { codeGraphTestFolder?: string };

function runFolder(): string {
  if (run.codeGraphTestFolder === undefined) {
    const named = process.env.XDG_CACHE_HOME;
    for (const base of [tmpdir(), ...(named ? [named] : []), path.join(homedir(), ".cache")]) {
      mkdirSync(base, { recursive: true });
      if (!isPrivate(realpathSync(base))) continue;
      run.codeGraphTestFolder = realpathSync(mkdtempSync(path.join(base, "code-graph-test-")));
      break;
    }
  }
  if (run.codeGraphTestFolder === undefined) throw new Error("no folder for test state that no other user can write to: set TMPDIR to one");
  return run.codeGraphTestFolder;
}

/** A new, empty state folder that can hold scratch folders, by its real path. It is removed once the last test file has run. */
export const privateStateDir = (): string => mkdtempSync(path.join(runFolder(), "state-"));

/** Removes every folder made here; the preload calls it after the last test file. */
export function removePrivateFolders(): void {
  if (run.codeGraphTestFolder !== undefined) rmSync(run.codeGraphTestFolder, { recursive: true, force: true });
  delete run.codeGraphTestFolder;
}

/** `value` with the path of each state folder made here written `<scratch>/state`, as the frozen answers name a test's state folder. */
export function stateScrubbed<T>(value: T): T {
  const text = JSON.stringify(value);
  if (text === undefined || run.codeGraphTestFolder === undefined) return value;
  const parts = text.split(JSON.stringify(path.join(run.codeGraphTestFolder, "state-")).slice(1, -1));
  // What follows is the rest of the folder's name, the six characters mkdtemp adds.
  return JSON.parse(parts[0]! + parts.slice(1).map((part) => `<scratch>/state${part.slice(6)}`).join("")) as T;
}
