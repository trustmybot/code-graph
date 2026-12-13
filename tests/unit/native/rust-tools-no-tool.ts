// Run by rust-tools.test.ts in a process of its own, whose environment holds no rust-analyzer: an
// empty PATH, and a Cargo home with no `bin`. The find order reads Cargo's home from the process's
// environment, which the addon reads from the process itself, so the addon is asked here, and its
// answers are printed as JSON; rust-tools.test.ts holds them to the deleted TypeScript's frozen answers.
import { createRequire } from "node:module";
import type { CopyPlaces } from "../../../src/index.ts";
import { nativeAddonPath } from "../../../src/native/index.ts";

type Addon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
};

const addon = createRequire(import.meta.url)(nativeAddonPath()) as Addon;
const places: CopyPlaces = JSON.parse(process.argv[2]!);
const languages = ["rust", "toml"];

const nativeRows = JSON.parse(addon.toolsRows(languages, JSON.stringify(places)));
console.log(
  JSON.stringify({
    native: {
      found: JSON.parse(addon.toolsFindCopy(JSON.stringify({ tool: "rust-analyzer" }), JSON.stringify(places))),
      rows: nativeRows,
      lines: nativeRows.map((row: unknown) => addon.toolsLine(JSON.stringify(row))),
      missing: JSON.parse(addon.toolsMissing(languages, JSON.stringify(places))),
    },
  }),
);
