//! Name-based resolution of code-graph's build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): the Rust twin of src/resolve.ts and src/import-config.ts. Given the same candidates,
//! references, import settings and exports, it gives each reference the same target and each call
//! the same state as the TypeScript `Resolver`, and resolves only on proof.
pub mod import_config;
pub mod json;
pub mod posix;
pub mod resolver;

pub use code_graph_extract::settings::keys::setting_name;
pub use import_config::{
    ImportConfig, ImportTarget, file_candidates, is_import_config_path, parse_jsonc,
};
pub use resolver::{
    CallState, Candidate, FIELD_EDGES, How, NAME_ONLY_EDGES, PROOF_ONLY_EDGES, Pending,
    ResolvedTarget, Resolver, call_state, resolve_import, resolve_python_import, short_name,
};
