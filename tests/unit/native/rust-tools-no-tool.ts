// Run by rust-tools.test.ts in a process of its own, whose environment holds no rust-analyzer: an
// empty PATH, and a Cargo home with no `bin`. The find order reads Cargo's home from the process's
// environment, which the addon reads from the process itself, so both halves are asked here, in one
// environment, and their answers are printed as JSON: the TypeScript one's, then the addon's.
import { createRequire } from "node:module";
import { nativeAddonPath } from "../../../src/native/index.ts";
import { rustAnalyzer } from "../../../src/languages/rust/tool.ts";
import { type CopyPlaces, findCopy } from "../../../src/tooling/tool-copy.ts";
import { missingTools } from "../../../src/tooling/tool-install.ts";
import { toolLine, toolRows } from "../../../src/tooling/tool-report.ts";

type Addon = {
  toolsFindCopy(copy: string, places: string): string;
  toolsMissing(languages: string[], places: string): string;
  toolsRows(languages: string[], places: string): string;
  toolsLine(row: string): string;
};

const addon = createRequire(import.meta.url)(nativeAddonPath()) as Addon;
const places: CopyPlaces = JSON.parse(process.argv[2]!);
const languages = ["rust", "toml"];

const rows = toolRows(languages, places);
const missing = missingTools(languages, places);
const nativeRows = JSON.parse(addon.toolsRows(languages, JSON.stringify(places)));
console.log(
  JSON.stringify({
    typeScript: {
      found: findCopy(rustAnalyzer.copy, places),
      rows,
      lines: rows.map((row) => toolLine(row)),
      missing: { offers: missing.offers.map(({ tool, languages, why }) => ({ tool, languages, why })), notes: missing.notes },
    },
    native: {
      found: JSON.parse(addon.toolsFindCopy(JSON.stringify({ tool: "rust-analyzer" }), JSON.stringify(places))),
      rows: nativeRows,
      lines: nativeRows.map((row: unknown) => addon.toolsLine(JSON.stringify(row))),
      missing: JSON.parse(addon.toolsMissing(languages, JSON.stringify(places))),
    },
  }),
);
