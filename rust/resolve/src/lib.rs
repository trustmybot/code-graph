//! Name-based resolution of code-graph's build (docs/RUST_MIGRATION.md, "Step 2: the build, by
//! name"): given the candidates, references, import settings and exports, it gives each reference
//! its target and each call its state, and resolves only on proof.
pub mod builtins;
mod follow;
pub mod go_packages;
pub mod import_config;
pub mod json;
pub mod paths;
pub mod posix;
pub mod resolver;
mod rust_modules;

pub use code_graph_extract::settings::keys::setting_name;
pub use follow::{Answer, NotKnown};
pub use import_config::{
    ImportConfig, ImportTarget, file_candidates, is_import_config_path, parse_jsonc,
};
pub use paths::{Paths, has_paths_to_settle};
pub use resolver::{
    CallState, Candidate, FIELD_EDGES, How, NAME_ONLY_EDGES, PROOF_ONLY_EDGES, Pending,
    RE_EXPORTED_IMPORT, ResolvedTarget, Resolver, VALUE_REFERENCE, call_state, proof_only,
    reads_field_once, reads_member, resolve_import, resolve_python_import, short_name,
    unresolved_reason, without_load,
};
