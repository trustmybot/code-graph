//! The shared tool layer of type-based resolution (docs/RUST_MIGRATION.md, "Step 3: the build, by
//! type"): the Rust twin of src/tooling (the find order, installs and the tools report) and of the
//! tool contract in src/languages/contract.ts, with Java's adapter (src/languages/java/tool.ts),
//! Go's (src/languages/go/tool.ts), C and C++'s (src/languages/c/clangd.ts) and Rust's
//! (src/languages/rust/tool.ts), Python's on Pyrefly, which has no TypeScript twin, and the
//! TypeScript compiler's, which runs src/languages/typescript/tool.ts in a JS process
//! (src/languages/typescript/process.ts).
//! Each half finds the same copy, keeps a tool under the same folder of the same tools folder and
//! gives the same answers, so a graph built by either can be read by the other.
pub mod clangd;
pub mod contract;
pub mod copy;
pub mod go;
pub mod install;
pub mod java;
pub mod js_json;
pub mod kit;
pub mod lsp;
pub mod pyrefly;
pub mod pytest_fixtures;
pub mod python_env;
pub mod python_init;
pub mod python_own;
pub mod python_types;
pub mod python_values;
pub mod report;
pub mod rust;
pub mod spawn;
pub mod tar;
pub mod ty;
pub mod typescript;
pub mod zip;

pub use contract::{
    AccessAnswer, Answered, BuiltHelper, BuiltWith, CopySearch, FoundCopy, LanguageTool,
    LibraryCopy, MadeNode, MayEdgeGroup, Opened, OpenedTool, ProgramCopy, REASON_NOT_STATED,
    ReleaseArchive, ReleaseAsset, ToolAnswer, ToolCall, ToolCopy, ToolField, ToolInput, ToolNode,
    ToolRelease, ToolSink, UNRESOLVED_REASONS, UnresolvedReason, VersionOutput, may_candidates,
};
pub use copy::{find_copy, installs_off, machine_kind, tool_folder, tool_paths};
pub use install::{Fetched, InstallResult, Offer, install_tool, missing_tools};
pub use kit::{CopyPlaces, PROGRAM_NAME, TOOLS_FOLDER, machine_places, tools_folder};
pub use report::{ToolOf, ToolRow, base_languages, tool_line, tool_rows};
