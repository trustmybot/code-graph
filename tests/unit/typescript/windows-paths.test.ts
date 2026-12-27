// The TypeScript compiler writes each path with forward slashes, also on Windows, where Node writes
// backslashes: a file it asks for is found in the commit by either form.
import { expect, test } from "bun:test";
import path from "node:path";
import { placeOf, systemPath } from "../../../src/languages/typescript/compiler.ts";

test("a file of the repo is read from the commit however Windows writes its path", () => {
  const at = (file: string) => placeOf("C:\\w\\repo", file, true, path.win32);
  for (const file of ["C:/w/repo/src/a.ts", "C:\\w\\repo\\src\\a.ts", "C:\\w\\repo/src/a.ts"]) expect(at(file)).toEqual({ from: "commit", rel: "src/a.ts" });
  expect(at("C:/w/repo")).toEqual({ from: "commit", rel: "" });
  for (const file of ["C:/w/repo2/a.ts", "D:/w/repo/a.ts", "C:/w/repo/node_modules/p/index.d.ts"]) expect(at(file)).toEqual({ from: "disk" });
});

test("a path is changed on Windows alone", () => {
  expect(systemPath("C:/w/a.ts", path.win32)).toBe("C:\\w\\a.ts");
  expect(systemPath("/w/a\\b.ts", path.posix)).toBe("/w/a\\b.ts");
  expect(placeOf("/w", "/w/a\\b.ts", true, path.posix)).toEqual({ from: "commit", rel: "a\\b.ts" });
});
