// The carried SQL parser, src/languages/sql/sql-tables.wasm, is built from the crate beside it as
// committed: scripts/build-sql-parser.ts writes the digests of both when it builds. No wasm target
// and no Rust are needed here.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crateDigest, DIGESTS, digestLines } from "../../scripts/build-sql-parser.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const CRATE = path.join(ROOT, "src", "languages", "sql", "parser");
const REBUILD = "run `bun scripts/build-sql-parser.ts` and commit sql-tables.wasm and sql-tables.sha256";

test(`the crate and the carried file are the ones built together; else ${REBUILD}`, () => {
  expect(readFileSync(DIGESTS, "utf8").replaceAll("\r\n", "\n")).toBe(digestLines());
});

test("the crate and rust/ pin one Rust version, and the crate keeps its wasm target", () => {
  const pin = (file: string) => (Bun.TOML.parse(readFileSync(path.join(ROOT, file), "utf8")) as { toolchain: { channel: string; targets?: string[] } }).toolchain;
  const parser = pin("src/languages/sql/parser/rust-toolchain.toml");
  expect(parser.channel).toBe(pin("rust/rust-toolchain.toml").channel);
  expect(parser.targets).toEqual(["wasm32-unknown-unknown"]);
});

describe("the crate's digest", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "code-graph-sql-digest-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("changes with a source, the manifest, the lock and the pin, and with nothing else in the folder", () => {
    for (const [file, changes] of [["src/lib.rs", true], ["Cargo.toml", true], ["Cargo.lock", true], ["rust-toolchain.toml", true], ["notes.md", false]] as const) {
      const copy = path.join(dir, file.replaceAll("/", "-"));
      cpSync(CRATE, copy, { recursive: true, filter: (from) => path.basename(from) !== "target" });
      const before = crateDigest(copy);
      expect(before).toBe(crateDigest(CRATE));
      appendFileSync(path.join(copy, file), "\n# changed\n");
      expect(crateDigest(copy) !== before).toBe(changes);
    }
  });
});
