// The user's home folder, where installers such as uv's put their programs, is read from the
// environment as each system names it (rust/tools/src/kit.rs, home_folder, is the Rust twin).
import { expect, test } from "bun:test";
import { homeFolder } from "../../src/languages/tool-kit.ts";

test("the home folder is HOME, else on Windows USERPROFILE", () => {
  const USERPROFILE = "C:\\Users\\u";
  expect(homeFolder({ USERPROFILE }, "win32")).toBe(USERPROFILE);
  expect(homeFolder({ HOME: "", USERPROFILE }, "win32")).toBe(USERPROFILE);
  expect(homeFolder({ HOME: "/h", USERPROFILE }, "win32")).toBe("/h");
  expect(homeFolder({}, "win32")).toBeUndefined();
  expect(homeFolder({ HOME: "/h", USERPROFILE }, "linux")).toBe("/h");
  expect(homeFolder({ USERPROFILE }, "linux")).toBeUndefined();
});
