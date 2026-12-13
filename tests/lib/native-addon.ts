// Loaded before every test file (bunfig.toml): the package's exports are the Rust core's
// (src/index.ts, src/mcp/index.ts), so every test that imports them needs the addon. It is built
// here when missing or older than its Rust sources, as `bun test` runs before `bun run build:native`
// at a task's close.
import path from "node:path";
import { nativeAddonIsStale } from "../../scripts/build-native.ts";

if (nativeAddonIsStale()) {
  const root = path.resolve(import.meta.dir, "..", "..");
  const build = Bun.spawnSync(["bun", path.join(root, "scripts", "build-native.ts")], { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error(`bun run build:native failed with exit code ${build.exitCode}`);
}
