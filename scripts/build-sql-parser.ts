// Builds the SQL parser code-graph carries (CODE_GRAPH.md, "Data sources"): the crate in
// src/languages/sql/parser, which wraps sqlparser-rs at the version its Cargo.lock
// pins, compiled to WebAssembly by the Rust toolchain rust-toolchain.toml pins.
//   bun scripts/build-sql-parser.ts           writes src/languages/sql/sql-tables.wasm, and beside it
//                                             sql-tables.sha256, the digests of the crate and the file
//   bun scripts/build-sql-parser.ts --check   builds and fails when the carried file differs
// tests/lint/sql-parser.test.ts fails when the digests no longer match, without a build.
// It needs rustup on PATH (RUSTUP_HOME and CARGO_HOME as the caller sets them); rustup installs
// the pinned toolchain and its wasm32-unknown-unknown target on first use. The build is
// reproducible: paths are remapped out of the output, and the build runs in a fresh folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const crate = path.join(root, "src", "languages", "sql", "parser");
const carried = path.join(root, "src", "languages", "sql", "sql-tables.wasm");
/** The digests of the crate the carried file was built from and of that file, as `sha256sum` writes them. */
export const DIGESTS = path.join(root, "src", "languages", "sql", "sql-tables.sha256");
const TARGET = "wasm32-unknown-unknown";

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/** The digest of what the crate in `dir` is built from: its manifest, its lock, its Rust pin and its sources, whatever line ends the checkout has. */
export function crateDigest(dir: string): string {
  const sources = readdirSync(path.join(dir, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  const files = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ...sources].sort();
  return sha256(files.map((file) => `${sha256(readFileSync(path.join(dir, file), "utf8").replaceAll("\r\n", "\n"))}  ${file}\n`).join(""));
}

/** What sql-tables.sha256 holds for the crate in `dir` and the built file `wasm`. */
export function digestLines(dir = crate, wasm: Uint8Array = readFileSync(carried)): string {
  return `${crateDigest(dir)}  parser\n${sha256(wasm)}  sql-tables.wasm\n`;
}

/** Builds the crate and gives the built file, or exits with cargo's code. */
function build(): Uint8Array {
  const cargoHome = process.env.CARGO_HOME ?? path.join(process.env.HOME ?? "", ".cargo");
  const targetDir = mkdtempSync(path.join(tmpdir(), "code-graph-sql-parser-"));
  try {
    const result = spawnSync("cargo", ["build", "--release", "--locked", "--target", TARGET, "--target-dir", targetDir], {
      cwd: crate,
      stdio: "inherit",
      env: {
        ...process.env,
        // No path of this machine is left in the output.
        RUSTFLAGS: [`--remap-path-prefix=${crate}=/sql-tables`, `--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${targetDir}=/target`].join(" "),
        SOURCE_DATE_EPOCH: "0",
      },
    });
    if (result.status !== 0) process.exit(result.status ?? 1);
    return readFileSync(path.join(targetDir, TARGET, "release", "sql_tables.wasm"));
  } finally {
    rmSync(targetDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const built = build();
  if (process.argv.includes("--check")) {
    const same = existsSync(carried) && sha256(readFileSync(carried)) === sha256(built);
    console.log(`${same ? "same as" : "differs from"} the carried file: ${sha256(built)}`);
    process.exit(same ? 0 : 1);
  }
  writeFileSync(carried, built);
  writeFileSync(DIGESTS, digestLines(crate, built));
  console.log(`${path.relative(root, carried)}: ${built.length} bytes, sha256 ${sha256(built)}`);
}
