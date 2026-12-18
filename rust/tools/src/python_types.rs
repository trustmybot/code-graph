//! The questions Python's modules ask of a type checker (docs/RUST_MIGRATION.md, "Python's modules
//! on any type checker"): the pytest fixtures (pytest_fixtures.rs), the values a name holds
//! (python_values.rs) and the constructions that run the written `__init__` (python_init.rs) ask
//! them through [`PythonTypes`], so they run on any tool that answers them: Pyrefly's report, and ty's
//! answers (ty.rs).
//!
//! A tool that cannot answer a question answers None, or an empty list: the module then gives no
//! edge, never a guess.
use std::borrow::Cow;

use crate::contract::{LanguageTool, ToolAnswer, ToolCall, ToolNode};
use crate::python_init::Constructions;

/// A class the tool knows, by an id of its own: the same class has the same id within one run.
pub type ClassId = (u64, u64);

/// What a type checker answers of the repo's Python files.
///
/// Places are characters of a file's text, a file is its path in the repo, and a line is 1-based.
/// A type is written as Pyrefly writes it: `module.Class[args]` for an instance, `type[...]` for a
/// class object, `Module[name]` for a module, `Unknown` or `Any` for no type.
pub trait PythonTypes {
    /// The module name the tool gives a file of the repo.
    fn module_name(&self, file: &str) -> Option<&str>;

    /// Whether a module name is one of the repo's files.
    fn is_repo_module(&self, module: &str) -> bool;

    /// The type of the expression at a place of a file.
    fn type_at(&self, file: &str, start: usize, end: usize) -> Option<Cow<'_, str>>;

    /// The one class of the repo a type names; its arguments are left out.
    fn class_of_type(&self, ty: &str) -> Option<ClassId>;

    /// A class of the repo: its file, its name and the line of its name.
    fn class_place(&self, class: ClassId) -> Option<(&str, &str, u32)>;

    /// The class of the repo written at a line of a file.
    fn class_written_at(&self, file: &str, line: u32) -> Option<ClassId>;

    /// The classes of the repo below a class.
    fn classes_below(&self, class: ClassId) -> Vec<ClassId>;

    /// A class and then its method resolution order, some of them outside the repo.
    fn order_of(&self, class: ClassId) -> Vec<ClassId>;

    /// Whether the tool knows every class of a class's method resolution order; when it does not,
    /// [`order_of`](Self::order_of) stops before the first it does not know, and no construction
    /// of the class is proven to run what the order shows.
    fn order_known(&self, _class: ClassId) -> bool {
        true
    }

    /// A class from outside the repo in the order of a class of the repo: its module and its name.
    fn library_class(&self, class: ClassId) -> Option<&(String, String)>;

    /// Every class from outside the repo in the order of a class of the repo.
    fn library_classes(&self) -> Vec<&(String, String)>;

    /// The source file of a module of an installed package; none for the standard library's.
    fn library_source(&self, module: &str) -> Option<&str>;

    /// The node of the method a call of `method` on an instance of the class named `class`, written
    /// at the top of `file`, runs; none when no one node is proven.
    fn method_node(
        &self,
        nodes: &[ToolNode],
        file: &str,
        class: &str,
        method: &str,
    ) -> Option<usize>;

    /// The answers for the calls, one per call, in order: the tool's own answers, before any module.
    fn answer_calls(
        &self,
        nodes: &[ToolNode],
        calls: &[ToolCall],
        files: &[(String, String)],
        constructions: &Constructions,
    ) -> Vec<ToolAnswer>;

    /// The class of the repo the tool gives the expression at a place of a file: its file and name.
    fn class_at(&self, file: &str, start: usize, end: usize) -> Option<(String, String)> {
        let id = self.class_of_type(&self.type_at(file, start, end)?)?;
        let (file, name, _) = self.class_place(id)?;
        Some((file.to_string(), name.to_string()))
    }
}

/// The second run: runs the tool again on the files given, an overlay of the repo's, and gives its
/// answers.
pub type RunAgain<'a> = &'a dyn Fn(&[(String, String)]) -> Result<Box<dyn PythonTypes>, String>;

/// The environment variable that chooses Python's tool: `ty` for ty; Pyrefly when unset.
pub const PYTHON_TOOL_ENV: &str = "CODE_GRAPH_PYTHON_TOOL";

/// The tool a value of [`PYTHON_TOOL_ENV`] chooses: ty for `ty`, else Pyrefly, the default.
pub fn python_tool_named(chosen: Option<&str>) -> &'static dyn LanguageTool {
    match chosen.map(str::trim) {
        Some(name) if name.eq_ignore_ascii_case(crate::ty::TY) => &*crate::ty::TY_TOOL,
        _ => &*crate::pyrefly::PYREFLY_TOOL,
    }
}

/// Python's tool, as [`PYTHON_TOOL_ENV`] chooses it now.
pub fn python_tool() -> &'static dyn LanguageTool {
    python_tool_named(std::env::var(PYTHON_TOOL_ENV).ok().as_deref())
}
