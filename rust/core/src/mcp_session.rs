//! The code graph's MCP library in the addon (docs/RUST_MIGRATION.md, "Step 4: the rest, and the
//! switch"): the twins of `GraphSession`, `TOOLS`, `createServer` and `serveTools` of src/mcp,
//! answering from the MCP server of code-graph-cli (../cli/src/mcp.rs), the one the standalone
//! binary serves, so a host in its own process gets the binary's answers text for text.
use crate::handle::Held;
use code_graph_cli::mcp::{self, Session};
use code_graph_cli::old_names;
use code_graph_cli::repo::Source;
use code_graph_read::js_json;
use code_graph_tools::ProcessEnv;
use napi::bindgen_prelude::{AsyncTask, Error, External, Result, Status};
use napi::{Env, Task};
use napi_derive::napi;
use std::sync::Arc;

/// The graph a session answers from when not the repo's own: `GraphSource` with its database given
/// by path.
#[napi(object)]
pub struct GraphSource {
    pub db: Option<String>,
    pub layer: Option<String>,
}

/// One repo's tools, as JavaScript holds them. Each call
/// reads the graph afresh, the file kept open across calls while it is the same file.
pub type GraphSessionHandle = Held<Arc<Session>>;

/// The names of a library call's options, each old one replaced by its new one; an option given by
/// both is refused.
#[napi(js_name = "newOptionNames")]
pub fn new_option_names(given: Vec<String>) -> Result<Vec<String>> {
    old_names::new_library_names(&given).map_err(|message| Error::new(Status::InvalidArg, message))
}

/// The tools of `repo`, from its own graph at the checkout's layer or `base`, chosen on each
/// call, unless `source` names another. An empty path names no file, so it is refused.
/// `version` is the one the server reports, the package's; left out, it is the version of a platform
/// package whose folder holds the running program, else the crate's.
#[napi(js_name = "openGraphSession")]
pub fn open_graph_session(
    repo: String,
    source: Option<GraphSource>,
    version: Option<String>,
) -> Result<External<Arc<Session>>> {
    let source = source.map_or_else(Source::default, |source| Source {
        db: source.db,
        layer: source.layer,
    });
    if source.db.as_deref() == Some("") {
        return Err(Error::new(
            Status::InvalidArg,
            "the path of the graph database is empty".to_string(),
        ));
    }
    Ok(GraphSessionHandle::external(Arc::new(
        Session::new(repo, source).reporting(version),
    )))
}

/// `listTools()` of `session` as the JSON text of the tools listed now, ordered by group.
#[napi(js_name = "graphSessionListTools")]
pub fn graph_session_list_tools(session: GraphSessionHandle) -> String {
    js_json::stringify(&session.0.list_tools()["tools"])
}

/// `call(name, args, { freshness })` of `session` as the JSON text of its result, the arguments
/// given as JSON text (none when absent): the tool's answer, or an isError answer saying what was
/// wrong. `freshness` false leaves out the freshness lines; absent, they stay.
#[napi(js_name = "graphSessionCall")]
pub fn graph_session_call(
    session: GraphSessionHandle,
    name: String,
    args: Option<String>,
    freshness: Option<bool>,
) -> Result<String> {
    let args = match args {
        None => None,
        Some(text) => Some(js_json::parse(&text).ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                format!("a tool's arguments must be JSON text, got {text}"),
            )
        })?),
    };
    Ok(js_json::stringify(&session.0.call(
        &ProcessEnv::now(),
        &name,
        args.as_ref(),
        freshness.unwrap_or(true),
    )))
}

/// The response line of `session` to one JSON-RPC message line, as the server writes it; null for
/// a line it leaves unanswered, such as a notification.
#[napi(js_name = "graphSessionHandle")]
pub fn graph_session_handle(session: GraphSessionHandle, line: String) -> Option<String> {
    mcp::handle_line(&session.0, &ProcessEnv::now(), &line)
}

/// The tools as JSON text: each tool by name with its group, its own description
/// and its input schema.
#[napi(js_name = "toolsJson")]
pub fn tools_json() -> String {
    mcp::tools_json()
}

/// Serving one repo's tools on stdin and stdout, off the JavaScript thread.
pub struct ServeStdio {
    repo: String,
    env: ProcessEnv,
    version: Option<String>,
}

impl Task for ServeStdio {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        mcp::serve(self.repo.clone(), self.env.clone(), self.version.clone())
            .map_err(|error| Error::new(Status::GenericFailure, format!("mcp: {error}")))
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

/// `serveTools(repo)` over stdio: serves the repo's tools on stdin and stdout until stdin ends,
/// resolving then. Every request is answered with the environment as it is now.
/// `version` is as `openGraphSession` takes it.
#[napi(js_name = "serveStdio")]
pub fn serve_stdio(repo: String, version: Option<String>) -> AsyncTask<ServeStdio> {
    AsyncTask::new(ServeStdio {
        repo,
        env: ProcessEnv::now(),
        version,
    })
}
