// The repo's fixed places, for every test: each test reaches the repo through these, so a test
// that moves to another folder still finds the same files.
import path from "node:path";

/** The root of the code-graph repo. */
export const REPO_ROOT = path.resolve(import.meta.dir, "../..");
/** The source folder, one folder per component. */
export const SRC = path.join(REPO_ROOT, "src");
/** The tests' shared helpers. */
export const TESTS_LIB = import.meta.dir;
