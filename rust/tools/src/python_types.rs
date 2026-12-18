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

/// The environment variable that chooses Python's modules: a comma list of module names, or
/// `none`. Each tool's default set runs when it is unset; it serves measuring each module on each
/// tool (docs/RUST_MIGRATION.md, "Step 7: each tool's gaps" and "Step 8: each tool's own modules").
pub const PYTHON_MODULES_ENV: &str = "CODE_GRAPH_PYTHON_MODULES";

/// The tool Python's modules run on: each tool has modules of its own, for its own gaps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PythonTool {
    Pyrefly,
    Ty,
}

/// Which of Python's modules run on the tool's answers. A module that is off leaves the tool's own
/// answers as they are.
///
/// Every tool's: the pytest fixtures (pytest_fixtures.rs), the values a name holds
/// (python_values.rs) and the constructions (python_init.rs). Pyrefly's own: a class its module
/// binds again (`rebound`) and a name imported under an alias (`aliases`). ty's own: code after
/// `assert obj.flag` (`asserts`), the value an unannotated `@contextmanager` yields
/// (`contextmanager`) and a submodule reached as an attribute (`submodules`); see python_own.rs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PythonModules {
    pub fixtures: bool,
    pub values: bool,
    pub construction: bool,
    pub rebound: bool,
    pub aliases: bool,
    pub asserts: bool,
    pub contextmanager: bool,
    pub submodules: bool,
}

/// Each module's name, and the tool it is built for; None for every tool's.
const MODULE_NAMES: [(&str, Option<PythonTool>); 8] = [
    ("fixtures", None),
    ("values", None),
    ("construction", None),
    ("rebound", Some(PythonTool::Pyrefly)),
    ("aliases", Some(PythonTool::Pyrefly)),
    ("asserts", Some(PythonTool::Ty)),
    ("contextmanager", Some(PythonTool::Ty)),
    ("submodules", Some(PythonTool::Ty)),
];

impl PythonModules {
    pub const NONE: PythonModules = PythonModules {
        fixtures: false,
        values: false,
        construction: false,
        rebound: false,
        aliases: false,
        asserts: false,
        contextmanager: false,
        submodules: false,
    };

    fn flag(&mut self, name: &str) -> &mut bool {
        match name {
            "fixtures" => &mut self.fixtures,
            "values" => &mut self.values,
            "construction" => &mut self.construction,
            "rebound" => &mut self.rebound,
            "aliases" => &mut self.aliases,
            "asserts" => &mut self.asserts,
            "contextmanager" => &mut self.contextmanager,
            _ => &mut self.submodules,
        }
    }

    /// Every module built for a tool: the tool's default set.
    pub fn all_of(tool: PythonTool) -> PythonModules {
        let mut on = PythonModules::NONE;
        for (name, of) in MODULE_NAMES {
            if of.is_none_or(|t| t == tool) {
                *on.flag(name) = true;
            }
        }
        on
    }

    /// The modules a value of [`PYTHON_MODULES_ENV`] turns on for a tool: its default set when it
    /// is unset or blank. A module built for the other tool is refused.
    pub fn named(chosen: Option<&str>, tool: PythonTool) -> Result<PythonModules, String> {
        let Some(chosen) = chosen.map(str::trim).filter(|c| !c.is_empty()) else {
            return Ok(PythonModules::all_of(tool));
        };
        if chosen.eq_ignore_ascii_case("none") {
            return Ok(PythonModules::NONE);
        }
        let names: Vec<&str> = MODULE_NAMES
            .iter()
            .filter(|(_, of)| of.is_none_or(|t| t == tool))
            .map(|(n, _)| *n)
            .collect();
        let mut on = PythonModules::NONE;
        for name in chosen.split(',').map(str::trim) {
            let lower = name.to_ascii_lowercase();
            if !names.contains(&lower.as_str()) {
                let other = MODULE_NAMES
                    .iter()
                    .any(|(n, of)| *n == lower && of.is_some_and(|t| t != tool));
                let why = if other {
                    format!("'{name}' is a module of the other Python tool, not of {tool:?}")
                } else {
                    format!("got '{name}'")
                };
                return Err(format!(
                    "{PYTHON_MODULES_ENV} must be a comma list of {}, or none, for {tool:?}; {why} in '{chosen}'",
                    names.join(", ")
                ));
            }
            *on.flag(&lower) = true;
        }
        Ok(on)
    }

    /// The modules [`PYTHON_MODULES_ENV`] turns on now for a tool.
    pub fn chosen(tool: PythonTool) -> Result<PythonModules, String> {
        PythonModules::named(std::env::var(PYTHON_MODULES_ENV).ok().as_deref(), tool)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use PythonTool::{Pyrefly, Ty};

    fn on(names: &[&str]) -> PythonModules {
        let mut m = PythonModules::NONE;
        for n in names {
            *m.flag(n) = true;
        }
        m
    }

    #[test]
    fn unset_or_blank_turns_on_each_tools_own_default_set() {
        let pyrefly = on(&["fixtures", "values", "construction", "rebound", "aliases"]);
        let ty = on(&[
            "fixtures",
            "values",
            "construction",
            "asserts",
            "contextmanager",
            "submodules",
        ]);
        assert_eq!(PythonModules::named(None, Pyrefly), Ok(pyrefly));
        assert_eq!(PythonModules::named(Some("  "), Pyrefly), Ok(pyrefly));
        assert_eq!(PythonModules::named(None, Ty), Ok(ty));
        assert_eq!(PythonModules::all_of(Ty), ty);
    }

    #[test]
    fn none_turns_every_module_off() {
        assert_eq!(
            PythonModules::named(Some("none"), Pyrefly),
            Ok(PythonModules::NONE)
        );
        assert_eq!(
            PythonModules::named(Some(" NONE "), Ty),
            Ok(PythonModules::NONE)
        );
    }

    #[test]
    fn each_name_turns_exactly_its_module_on() {
        for tool in [Pyrefly, Ty] {
            for name in ["fixtures", "values", "construction"] {
                assert_eq!(PythonModules::named(Some(name), tool), Ok(on(&[name])));
            }
        }
        for name in ["rebound", "aliases"] {
            assert_eq!(PythonModules::named(Some(name), Pyrefly), Ok(on(&[name])));
        }
        for name in ["asserts", "contextmanager", "submodules"] {
            assert_eq!(PythonModules::named(Some(name), Ty), Ok(on(&[name])));
        }
        assert_eq!(
            PythonModules::named(Some("values, construction"), Pyrefly),
            Ok(on(&["values", "construction"]))
        );
        assert_eq!(
            PythonModules::named(
                Some("construction,values,fixtures,rebound,aliases"),
                Pyrefly
            ),
            Ok(PythonModules::all_of(Pyrefly))
        );
    }

    #[test]
    fn an_unknown_name_is_refused_with_the_names_it_takes() {
        let err = PythonModules::named(Some("fixtures,decorators"), Pyrefly).unwrap_err();
        assert!(err.contains("got 'decorators'"), "{err}");
        assert!(
            err.contains("fixtures, values, construction, rebound, aliases, or none"),
            "{err}"
        );
        assert!(PythonModules::named(Some("fixtures,"), Ty).is_err());
    }

    #[test]
    fn a_module_of_the_other_tool_is_refused() {
        let err = PythonModules::named(Some("asserts"), Pyrefly).unwrap_err();
        assert!(
            err.contains("'asserts' is a module of the other Python tool"),
            "{err}"
        );
        let err = PythonModules::named(Some("fixtures,rebound"), Ty).unwrap_err();
        assert!(err.contains("not of Ty"), "{err}");
    }
}
