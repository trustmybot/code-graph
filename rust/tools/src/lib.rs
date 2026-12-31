//! The shared tool layer of type-based resolution (docs/RUST_MIGRATION.md, "Step 3: the build, by
//! type"): the find order, installs and the tools report, and the tool contract of
//! src/languages/contract.ts, with the adapters for Java (javac), Go (go/types), C and C++
//! (clangd), Rust (rust-analyzer), Python (Pyrefly) and the TypeScript compiler's, which runs
//! src/languages/typescript/tool.ts in a JS process (src/languages/typescript/process.ts).
//! Each half finds the same copy, keeps a tool under the same folder of the same tools folder and
//! gives the same answers, so a graph built by either can be read by the other.
pub mod clangd;
pub mod contract;
pub mod copy;
pub mod environment;
pub mod go;
pub mod install;
pub mod java;
pub mod js_json;
pub mod kit;
pub mod lsp;
pub mod marked;
pub mod pyrefly;
pub mod pytest_fixtures;
pub mod python_env;
pub(crate) mod python_ignored;
pub mod python_init;
pub mod python_own;
pub mod python_scripts;
pub mod python_types;
pub mod python_values;
pub mod quoted;
pub mod report;
pub mod room;
pub mod running;
pub mod rust;
pub mod scratch;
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
pub use environment::ProcessEnv;
pub use install::{
    BuildInstall, Fetched, InstallResult, Offer, install_missing, install_tool, missing_tools,
};
pub use kit::{CopyPlaces, PROGRAM_NAME, TOOLS_FOLDER, machine_places, tools_folder};
pub use report::{ToolOf, ToolRow, base_languages, layer_languages, tool_line, tool_rows};

/// Every name code-graph uses directly in a state folder, which the package exports so that a host
/// that removes its own knows them. Each is the constant the code that uses the name takes it from;
/// tests/unit/native/state-folder-names.test.ts fails for a path in a state folder whose name is not here.
pub const STATE_FOLDER_NAMES: [&str; 3] =
    [TOOLS_FOLDER, copy::TOOL_PATHS_FILE, scratch::SCRATCH_FOLDER];
