// The package as npm installs it, made in a test's own folder from this checkout: node_modules with
// @trustmybot/code-graph (its package.json, its src with no local addon, and dist/ when asked) and
// this machine's platform package holding the local build of the addon. The packaging and
// compiled-host tests run Node and `bun build --compile` against it.
import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import path from "node:path";
import { buildDist, platformFiles, platformFolder } from "../../../scripts/build-package.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { platformTarget } from "../../../src/native/platform.ts";
import { ensureNativeAddon, ROOT } from "./parity.ts";

/** A small repo whose graph the hosts look up and build. */
export const SHOP_FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\n",
  "src/shop.ts": "export function total(prices: number[]): number {\n  return prices.reduce((a, b) => a + b, 0);\n}\n",
  "src/cart.ts": 'import { total } from "./shop.ts";\n\nexport function checkout(): number {\n  return total([1, 2]);\n}\n',
};

/**
 * Installs the package into `folder`/node_modules from this checkout; with `dist`, bundles its Node
 * entry points into it too. Throws when this machine has no platform package.
 */
export async function installPackage(folder: string, options: { dist?: boolean } = {}): Promise<void> {
  ensureNativeAddon();
  const target = platformTarget();
  if (target === null) throw new Error(`no platform package for ${process.platform}-${process.arch}`);
  const main = path.join(folder, "node_modules", "@trustmybot", "code-graph");
  mkdirSync(main, { recursive: true });
  copyFileSync(path.join(ROOT, "package.json"), path.join(main, "package.json"));
  cpSync(path.join(ROOT, "src"), path.join(main, "src"), { recursive: true, filter: (file) => !file.endsWith(".node") });
  if (options.dist === true) await buildDist(path.join(main, "dist"));
  const platform = path.join(folder, "node_modules", "@trustmybot", `code-graph-${target.target}`);
  mkdirSync(platform, { recursive: true });
  copyFileSync(path.join(platformFolder(target), "package.json"), path.join(platform, "package.json"));
  copyFileSync(nativeAddonPath(), path.join(platform, platformFiles(target).addon));
}
