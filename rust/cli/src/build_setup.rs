//! What the commands that build a layer share: the resolution strategy they are asked for, the
//! TypeScript compiler's process script, and the graph folder that ignores itself.
use crate::commands::Fail;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The environment variable that names the TypeScript compiler's process script, as the addon's
/// caller names it with the `typescriptScript` option.
pub const TYPESCRIPT_SCRIPT_ENV: &str = "CODE_GRAPH_TYPESCRIPT_SCRIPT";

/// The process script's path inside a package: src/languages/typescript/process.ts.
const PROCESS_SCRIPT: [&str; 4] = ["src", "languages", "typescript", "process.ts"];

/// The script a package ships beside the binary.
const SHIPPED_SCRIPT: &str = "typescript-process.js";

/// The TypeScript compiler's process script: the one `CODE_GRAPH_TYPESCRIPT_SCRIPT` names, else
/// the one beside the binary (`typescript-process.js` in its folder, or process.ts of the package
/// the binary was built in); `None` when there is none.
pub fn typescript_script(env: &HashMap<String, String>) -> Option<String> {
    if let Some(script) = env.get(TYPESCRIPT_SCRIPT_ENV).filter(|s| !s.is_empty()) {
        return Some(script.clone());
    }
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let shipped = exe.parent()?.join(SHIPPED_SCRIPT);
    if shipped.is_file() {
        return Some(shipped.to_string_lossy().into_owned());
    }
    exe.ancestors().find_map(|dir| {
        let script: PathBuf = PROCESS_SCRIPT
            .iter()
            .fold(dir.to_path_buf(), |p, part| p.join(part));
        (script.is_file() && dir.join("package.json").is_file())
            .then(|| script.to_string_lossy().into_owned())
    })
}

pub const NAME_BASED: &str = "name-based";
pub const TYPE_BASED: &str = "type-based";

/// `strategyOf`: the strategy --strategy names, type-based when absent.
pub fn strategy_of(value: Option<&str>) -> Result<String, Fail> {
    match value {
        None => Ok(TYPE_BASED.to_string()),
        Some(name) if name == NAME_BASED || name == TYPE_BASED => Ok(name.to_string()),
        Some(name) => Err(Fail::Usage(format!(
            "--strategy must be {NAME_BASED} or {TYPE_BASED}, got {name}"
        ))),
    }
}

/// Writes the graph folder's own .gitignore when it has none, so `git add .` never stages the graph
/// and the repo's own .gitignore is left alone; `file` is the graph file in that folder.
pub fn ignore_graph_folder(file: &str) -> Result<(), String> {
    let ignore = Path::new(file).with_file_name(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, "*\n").map_err(|error| format!("{}: {error}", ignore.display()))?;
    }
    Ok(())
}
