// `bun run fetch`: everything the tests read that `bun install` does not bring, fetched once, so that
// `bun test` itself never uses the network. It fetches the pinned repos (pinned-repo.ts), each at its
// commit into its cache folder or the folder its variable names, and keeps the pinned Python wheels
// the benchmark's judges run (pinned-tools.ts), each checked against its digest, and the pinned
// sources the store list is generated from (src/stores.gen.ts). A test whose repo, wheel or source
// is not fetched skips and says so.
//
//   bun run fetch              every pinned repo, every wheel and every store source
//   bun run fetch <name>...    only the pinned repos named, and every wheel and store source
import { PINNED, fetchPinned, pinnedFolder } from "./pinned-repo.ts";
import { downloads, fetchWheels } from "./pinned-tools.ts";
import { fetchSources } from "../../src/stores.gen.ts";

const named = process.argv.slice(2);
const unknown = named.filter((name) => PINNED[name] === undefined);
if (unknown.length > 0) {
  console.error(`no pinned repo named ${unknown.join(", ")}; the pinned repos are ${Object.keys(PINNED).join(", ")}`);
  process.exit(2);
}
const repos = named.length > 0 ? named.map((name) => PINNED[name]!) : Object.values(PINNED);
let failed = false;
for (const repo of repos) {
  try {
    fetchPinned(repo);
    console.log(`${repo.name} ${repo.commit.slice(0, 7)} is in ${pinnedFolder(repo)}`);
  } catch (error) {
    failed = true;
    console.error(`${repo.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
try {
  const kept = await fetchWheels();
  console.log(`${kept.length} pinned wheels are in ${downloads()}`);
} catch (error) {
  failed = true;
  console.error(`the pinned wheels: ${error instanceof Error ? error.message : String(error)}`);
}
try {
  const folders = fetchSources();
  console.log(`the store list's sources are in ${Object.values(folders).join(", ")}`);
} catch (error) {
  failed = true;
  console.error(`the store list's sources: ${error instanceof Error ? error.message : String(error)}`);
}
process.exit(failed ? 1 : 0);
