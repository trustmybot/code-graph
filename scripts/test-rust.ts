// Checks and tests the Rust core (rust/, docs/RUST_MIGRATION.md): formatting, clippy with every
// warning an error, then cargo test. cargo is found as scripts/build-native.ts finds it.
//   bun run test:rust
import { cargoOrExit, runCargo } from "./build-native.ts";

const cargo = cargoOrExit();
runCargo(cargo, ["fmt", "--all", "--check"]);
runCargo(cargo, ["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"]);
runCargo(cargo, ["test", "--workspace", "--locked"]);
