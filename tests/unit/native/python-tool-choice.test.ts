// Every path that chooses Python's tool reads the same repo (rust/tools/src/python_types.rs,
// `python_tool_in`; docs/CODE_GRAPH.md, "Where a language's tool comes from"): on a machine with
// neither Pyrefly nor ty, a repo holding uv.lock gets ty from the tools report, the missing tools'
// offer, the install the offer leads to, `languageTool` and the build alike. The places are the
// test's own: an empty PATH, a state folder in the scratch folder and no home, so nothing of this
// machine's is found.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { missingTools } from "../../../src/index.ts";
import type { CopyPlaces } from "../../../src/languages/tool-kit.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { gitRepo } from "../../lib/project.ts";
import { ensureNativeAddon } from "./parity.ts";
import { privateStateDir } from "../../lib/private-folder.ts";

type ChoiceAddon = {
  languageTool(language: string, places?: string, repo?: string): string | null;
  toolNamed(tool: string): string | null;
  toolsMissing(languages: string[], places: string, repo?: string): string;
  toolsRows(languages: string[], places: string, repo?: string): string;
  buildLayer(dbFile: string, repoDir: string, commit: string, layer: string, options?: string): Promise<string>;
};

const addon = (): ChoiceAddon => createRequire(import.meta.url)(nativeAddonPath()) as ChoiceAddon;

let scratch: string;
let places: CopyPlaces;
let repo: string;
let commit: string;
beforeAll(() => {
  ensureNativeAddon();
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-python-choice-")));
  places = { searchPath: path.join(scratch, "empty"), stateDir: privateStateDir() };
  repo = path.join(scratch, "repo");
  commit = gitRepo(repo, { "uv.lock": "version = 1\n", "pkg/a.py": "def f():\n    pass\n\n\nf()\n" });
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("with neither tool and a repo holding uv.lock", () => {
  test("the tools report, the offer, the install's copy, languageTool and the build all name ty", async () => {
    const json = JSON.stringify(places);
    const rows = JSON.parse(addon().toolsRows(["python"], json, repo)) as { tool: string }[];
    expect(rows.map((row) => row.tool)).toEqual(["ty"]);

    const missing = JSON.parse(addon().toolsMissing(["python"], json, repo)) as { offers: { tool: string }[] };
    expect(missing.offers.map((offer) => offer.tool)).toEqual(["ty"]);

    // The install takes the offer's copy: the tool it names is the one toolsInstallNamed installs.
    const { offers } = missingTools(["python"], places, repo);
    expect(offers.map((offer) => [offer.tool, (offer.copy as unknown as { tool: string }).tool])).toEqual([["ty", "ty"]]);

    const described = JSON.parse(addon().languageTool("python", json, repo)!) as { name: string };
    expect(described.name).toBe("ty");

    const stats = JSON.parse(
      await addon().buildLayer(path.join(scratch, "graph.db"), repo, commit, "base", JSON.stringify({ force: true, strategy: "type-based", places })),
    ) as { strategyNote: string };
    // No copy of ty is installed here, so the build falls back, and the note says why ty was chosen.
    expect(stats.strategyNote).toContain("python: ty (no Pyrefly or ty found; the repo uses uv (uv.lock)) cannot run (");
  });

  test("run from a subfolder, the offer reads the repo's top", () => {
    const missing = JSON.parse(addon().toolsMissing(["python"], JSON.stringify(places), path.join(repo, "pkg"))) as { offers: { tool: string }[] };
    expect(missing.offers.map((offer) => offer.tool)).toEqual(["ty"]);
  });

  test("an offer's tool is described by its name, and a name no tool has by null", () => {
    expect((JSON.parse(addon().toolNamed("ty")!) as { name: string; copy: { tool: string } }).copy.tool).toBe("ty");
    expect(addon().toolNamed("nothing")).toBeNull();
  });
});
