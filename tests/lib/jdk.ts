// The Java tests that compare the code graph with javac's own parser need a JDK on PATH. A
// developer machine with none skips them; CI sets CODE_GRAPH_REQUIRE_JDK so a missing JDK fails them
// instead of letting them skip unseen.
import { beforeEach, describe, test } from "bun:test";
import { spawnSync } from "node:child_process";

/** Whether `java -version` runs. */
export const javaFound: boolean = spawnSync("java", ["-version"], { encoding: "utf8" }).status === 0;

/** Whether this run must have a JDK: CODE_GRAPH_REQUIRE_JDK set to any non-empty value. */
export const jdkRequired: boolean = (process.env.CODE_GRAPH_REQUIRE_JDK ?? "") !== "";

if (!javaFound && !jdkRequired) console.warn("skipped: the tests that compare with javac: no JDK on PATH (`java -version` fails)");

const MISSING = "CODE_GRAPH_REQUIRE_JDK is set but `java -version` fails: no JDK on PATH. Install a JDK, or unset CODE_GRAPH_REQUIRE_JDK to skip the javac tests.";

/**
 * A test that needs java on PATH. With java it runs when `ready` holds (default true), and skips
 * otherwise. Without java it skips, unless CODE_GRAPH_REQUIRE_JDK is set: then it fails, naming the
 * missing JDK.
 */
export function jdkTest(name: string, fn: () => void | Promise<void>, ready = true): void {
  const runs = javaFound ? ready : jdkRequired;
  test.skipIf(!runs)(name, () => {
    if (!javaFound) {
      throw new Error(MISSING);
    }
    return fn();
  });
}

/**
 * A describe block whose tests all need java on PATH. With java it runs; without java it skips,
 * unless CODE_GRAPH_REQUIRE_JDK is set: then each of its tests fails, naming the missing JDK.
 */
export function jdkDescribe(name: string, fn: () => void): void {
  describe.skipIf(!javaFound && !jdkRequired)(name, () => {
    if (!javaFound) {
      beforeEach(() => {
        throw new Error(MISSING);
      });
    }
    fn();
  });
}
