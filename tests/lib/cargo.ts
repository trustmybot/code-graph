// Crates for the tests of Rust projects with dependencies, from a registry in a folder: Cargo
// fetches and vendors them with no network.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gitRepo, writeFiles } from "./project.ts";

/** A package's Cargo.toml, at version 1.0.0. */
export const manifest = (name: string, more = ""): string => `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n${more}`;

/** Runs the machine's Cargo in `dir` and returns what it prints. */
export function cargoIn(dir: string, ...args: string[]): string {
  const run = spawnSync("cargo", args, { cwd: dir, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`cargo ${args.join(" ")}: ${run.stderr}`);
  return run.stdout;
}

/** Replaces crates.io, in the settings of the Cargo home `cargoHome`, by a registry in the folder `scratch` that holds these crates at 1.0.0, each by its name and its library's text. */
export function registryIn(scratch: string, cargoHome: string, crates: Record<string, string>): void {
  const index = path.join(scratch, "index");
  const packed = path.join(scratch, "packed");
  const entries: Record<string, string> = { "config.json": JSON.stringify({ dl: `file://${packed}/{crate}.crate` }) };
  mkdirSync(packed);
  for (const [name, library] of Object.entries(crates)) {
    writeFiles(path.join(scratch, "sources", `${name}-1.0.0`), { "Cargo.toml": manifest(name), "src/lib.rs": library });
    const file = path.join(packed, `${name}.crate`);
    // Without it, macOS's tar adds files of its own, which Cargo refuses.
    const env = { ...process.env, COPYFILE_DISABLE: "1" };
    const tar = spawnSync("tar", ["-czf", file, "-C", path.join(scratch, "sources"), `${name}-1.0.0`], { env, encoding: "utf8" });
    if (tar.status !== 0) throw new Error(`tar: ${tar.stderr}`);
    const cksum = createHash("sha256").update(readFileSync(file)).digest("hex");
    // The index's layout: https://doc.rust-lang.org/cargo/reference/registry-index.html
    entries[`${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`] = `${JSON.stringify({ name, vers: "1.0.0", deps: [], cksum, features: {}, yanked: false })}\n`;
  }
  gitRepo(index, entries);
  writeFiles(cargoHome, { "config.toml": `[source.crates-io]\nreplace-with = "folder"\n[source.folder]\nregistry = "file://${index}"\n` });
}
