// The real ty the Python tool tests run (rust/tools/src/ty.rs). Shared by ty-tool.test.ts and
// python-scripts.test.ts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { nativeAddonPath } from "../../../src/native/index.ts";

/** The user's own ty at 1.5.0 or later in one of its usual places; "" when none is. */
function ownTy(): string {
  const candidates = [
    Bun.which("ty") ?? "",
    path.join(homedir(), ".local", "bin", "ty"),
    "/opt/homebrew/bin/ty",
    "/usr/local/bin/ty",
    process.env.CODE_GRAPH_STATE_DIR ? path.join(process.env.CODE_GRAPH_STATE_DIR, "tools", "ty", "bin", "ty") : "",
    path.join(homedir(), ".local", "state", "code-graph", "tools", "ty", "bin", "ty"),
  ];
  for (const candidate of candidates) {
    if (candidate === "" || !existsSync(candidate)) continue;
    const version = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    const numbers = /^ty (\d+)\.(\d+)\.(\d+)/.exec(version.stdout ?? "");
    if (version.status === 0 && numbers && Number(numbers[1]) * 1e6 + Number(numbers[2]) * 1e3 + Number(numbers[3]) >= 1_005_000) return candidate;
  }
  return "";
}

/** The user's own ty, else code-graph's pinned 1.5.0 in the state folder, downloaded from PyPI and checked against the pin. */
export async function tyProgram(stateDir: string): Promise<string> {
  const own = ownTy();
  if (own !== "") return own;
  mkdirSync(path.join(stateDir, "tools"), { recursive: true });
  const { toolsInstallNamed } = createRequire(import.meta.url)(nativeAddonPath()) as { toolsInstallNamed(tool: string, places: string, platform: string | null): Promise<string> };
  const installed = JSON.parse(await toolsInstallNamed("ty", JSON.stringify({ searchPath: path.join(stateDir, "empty"), stateDir }), null)) as { installed?: string; failed?: string };
  if (installed.installed === undefined) throw new Error(`no ty 1.5.0 or later found, and code-graph's install of its pinned ty failed: ${installed.failed}`);
  return installed.installed;
}
