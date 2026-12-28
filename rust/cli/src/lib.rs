//! The read side of the standalone `code-graph` program as a library: the read commands of the
//! command line and the MCP server, shared by the binary (src/main.rs) and the Node-API addon
//! (../core), so tmb's in-process `GraphSession` answers from the same server code as the binary.
pub mod args;
pub mod build_setup;
pub mod commands;
mod concept_list;
pub mod declare;
pub mod diff;
pub mod knowledge;
pub mod mcp;
pub mod old_names;
pub mod repo;
pub mod usage;
pub mod version;
