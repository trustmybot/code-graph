//! Python files whose name has no `.py` ending, such as a script found by its `#!` line. Pyrefly and
//! ty read a file as Python by its ending, so each is given such a script in its scratch copy under a
//! name that has one. The name is one no `import` and no pytest pattern can match, as Python and
//! pytest find no module in a script of that name either. What a tool answers is by index or by place
//! in the text, so the graph holds the real file; a note names the real file too.
//!
//! A script beside a module of its own name, `serve` beside `serve.py`, is not given to the tool, and
//! its calls keep name-based resolution. The build gives a tool no stub file, `.pyi`.
use std::collections::{HashMap, HashSet};

use crate::contract::{
    AccessAnswer, Answered, MadeNode, ToolAnswer, ToolCall, ToolInput, ToolNode, ToolSink,
};
use crate::marked::counted;
use crate::pyrefly::name_of;

/// The ending of a file both tools read as Python.
const ENDING: &str = ".py";

/// The Python files of a repo with no `.py` ending.
#[derive(Default)]
struct Scripts {
    /// Each given to the tool, by its path in the repo: its path in the scratch copy.
    given: HashMap<String, String>,
    /// Those left to name-based resolution, in the repo's order.
    left: Vec<String>,
}

impl Scripts {
    fn of(files: &[(String, String)]) -> Scripts {
        let is_script = |rel: &&String| !rel.ends_with(ENDING);
        let mut taken: HashSet<String> = files.iter().map(|(rel, _)| rel.clone()).collect();
        let mut scripts = Scripts::default();
        for rel in files.iter().map(|(rel, _)| rel).filter(is_script) {
            if taken.contains(&format!("{rel}{ENDING}")) {
                scripts.left.push(rel.clone());
                continue;
            }
            let copy = copy_path(rel, &taken);
            taken.insert(copy.clone());
            scripts.given.insert(rel.clone(), copy);
        }
        scripts
    }

    fn copy_of(&self, rel: &str) -> String {
        self.given.get(rel).cloned().unwrap_or(rel.to_string())
    }

    fn is_left(&self, rel: &str) -> bool {
        self.left.iter().any(|left| left == rel)
    }

    /// What a tool says, with each script by its name in the repo: the two names differ in the last
    /// part of the path alone.
    fn in_repo(&self, said: &str) -> String {
        let mut said = said.to_string();
        let mut names: Vec<(&String, &String)> = self.given.iter().collect();
        // The longest first, as one name may end as another is.
        names.sort_by_key(|(rel, copy)| (std::cmp::Reverse(copy.len()), *rel));
        for (rel, copy) in names {
            said = said.replace(name_of(copy), name_of(rel));
        }
        said
    }
}

/// The path of a script in the scratch copy, one no file there has. A dash on each side of its name
/// keeps it from being a module's name, or one of pytest's `test_*.py`, `*_test.py` and `conftest.py`.
/// A dot in it is a dash too, as a dot ends the name of a package.
fn copy_path(rel: &str, taken: &HashSet<String>) -> String {
    let name = name_of(rel);
    let folder = &rel[..rel.len() - name.len()];
    let name = name.replace('.', "-");
    (0..)
        .map(|n| match n {
            0 => format!("{folder}script-{name}-{ENDING}"),
            n => format!("{folder}script-{name}-{n}-{ENDING}"),
        })
        .find(|path| !taken.contains(path))
        .expect("some number is free")
}

/// The build's sink, told of the scripts by their names in the repo.
struct InRepo<'a> {
    scripts: &'a Scripts,
    /// The build's accesses, those of a file the tool is not given included.
    accesses: &'a [ToolCall],
    sink: &'a mut dyn ToolSink,
}

impl ToolSink for InRepo<'_> {
    fn note(&mut self, text: &str) {
        self.sink.note(&self.scripts.in_repo(text));
    }
    fn inform(&mut self, text: &str) {
        self.sink.inform(&self.scripts.in_repo(text));
    }
    fn read_from(&mut self, places: &[String]) {
        self.sink.read_from(places);
    }
    fn made(&mut self, nodes: Vec<MadeNode>) {
        self.sink.made(nodes);
    }
    fn accessed(&mut self, answers: Vec<AccessAnswer>) {
        let mut answers = answers.into_iter();
        let of = |access: &ToolCall| match self.scripts.is_left(&access.path) {
            true => AccessAnswer::default(),
            false => answers.next().unwrap_or_default(),
        };
        self.sink.accessed(self.accesses.iter().map(of).collect());
    }
}

/// Asks a type checker, which `answer` runs, about the repo's Python files, each script among them
/// under a name it reads. A call of a file it is not given has no answer, so name-based resolution
/// keeps it.
pub(crate) fn answer_with_scripts(
    input: &ToolInput,
    sink: &mut dyn ToolSink,
    answer: impl FnOnce(&ToolInput, &mut dyn ToolSink) -> Result<Answered, String>,
) -> Result<Answered, String> {
    let scripts = Scripts::of(&input.files);
    if scripts.given.is_empty() && scripts.left.is_empty() {
        return answer(input, sink);
    }
    let node = |node: &ToolNode| ToolNode {
        path: scripts.copy_of(&node.path),
        ..node.clone()
    };
    let call = |call: &ToolCall| ToolCall {
        path: scripts.copy_of(&call.path),
        ..call.clone()
    };
    let is_given = |call: &&ToolCall| !scripts.is_left(&call.path);
    let given = ToolInput {
        files: input
            .files
            .iter()
            .filter(|(rel, _)| !scripts.is_left(rel))
            .map(|(rel, text)| (scripts.copy_of(rel), text.clone()))
            .collect(),
        configs: input.configs.clone(),
        read: input.read,
        nodes: input.nodes.iter().map(node).collect(),
        calls: input.calls.iter().filter(is_given).map(call).collect(),
        // Python's tools answer for no field, but for a method read where a field may be.
        fields: None,
        accesses: input
            .accesses
            .as_ref()
            .map(|all| all.iter().filter(is_given).map(call).collect()),
    };
    let mut in_repo = InRepo {
        scripts: &scripts,
        accesses: input.accesses.as_deref().unwrap_or_default(),
        sink,
    };
    let answered = answer(&given, &mut in_repo).map_err(|message| scripts.in_repo(&message))?;
    if let Some(first) = scripts.left.first() {
        sink.inform(&format!(
            "{} with no {ENDING} ending, such as {first}, {} beside a module of the same name, so name-based resolution",
            counted(scripts.left.len(), "script"),
            if scripts.left.len() == 1 { "is" } else { "are" },
        ));
    }
    Ok(match answered {
        Answered::Answers(answers) => {
            let mut answers = answers.into_iter();
            let mut of = |call: &ToolCall| match is_given(&call) {
                true => answers.next().unwrap_or(ToolAnswer::Unanswered),
                false => ToolAnswer::Unanswered,
            };
            Answered::Answers(input.calls.iter().map(&mut of).collect())
        }
        Answered::Unavailable(why) => Answered::Unavailable(scripts.in_repo(&why)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(rels: &[&str]) -> Vec<(String, String)> {
        let file = |rel: &&str| (rel.to_string(), "f()\n".to_string());
        rels.iter().map(file).collect()
    }

    /// What the tool is asked and says, for a repo of these files that each call `f` once.
    #[derive(Default)]
    struct Told {
        notes: Vec<String>,
        informs: Vec<String>,
    }

    impl ToolSink for Told {
        fn note(&mut self, text: &str) {
            self.notes.push(text.to_string());
        }
        fn inform(&mut self, text: &str) {
            self.informs.push(text.to_string());
        }
    }

    /// Asks a stand-in that answers each call with its index among those it is given, and notes the
    /// files it is given.
    fn ask(rels: &[&str]) -> (Result<Answered, String>, Told) {
        let call = |rel: &&str| ToolCall {
            path: rel.to_string(),
            pos: 0,
            name: "f".to_string(),
            in_macro: false,
            read: false,
        };
        let input = ToolInput {
            files: files(rels),
            configs: Vec::new(),
            read: &|_| None,
            nodes: Vec::new(),
            calls: rels.iter().map(call).collect(),
            fields: None,
            accesses: None,
        };
        let mut told = Told::default();
        let answered = answer_with_scripts(&input, &mut told, |given, sink| {
            assert!(given.files.iter().all(|(rel, _)| rel.ends_with(".py")));
            let asked: Vec<&String> = given.calls.iter().map(|call| &call.path).collect();
            assert!(
                asked
                    .iter()
                    .all(|path| given.files.iter().any(|(rel, _)| rel == *path))
            );
            for (rel, _) in &given.files {
                sink.note(rel);
            }
            Ok(Answered::Answers((0..asked.len()).map(resolved).collect()))
        });
        (answered, told)
    }

    fn resolved(node: usize) -> ToolAnswer {
        ToolAnswer::Resolved {
            nodes: vec![node],
            may: Vec::new(),
        }
    }

    #[test]
    fn a_script_is_given_under_a_name_that_ends_in_py_and_noted_by_its_own() {
        let rels = ["bin/serve", "app.py", "wsgi.fcgi"];
        let (answered, told) = ask(&rels);
        assert_eq!(
            answered,
            Ok(Answered::Answers((0..3).map(resolved).collect()))
        );
        assert_eq!(
            (told.notes, told.informs),
            (rels.map(String::from).to_vec(), vec![])
        );
    }

    #[test]
    fn a_script_beside_a_module_of_its_name_has_no_answer_and_the_note_informs() {
        let (answered, told) = ask(&["serve", "serve.py", "run", "load", "load.py"]);
        let Ok(Answered::Answers(answers)) = answered else {
            panic!("{answered:?}");
        };
        let none = ToolAnswer::Unanswered;
        assert_eq!(
            answers,
            [none.clone(), resolved(0), resolved(1), none, resolved(2)]
        );
        assert_eq!(told.notes, ["serve.py", "run", "load.py"]);
        assert_eq!(
            told.informs,
            [
                "2 scripts with no .py ending, such as serve, are beside a module of the same name, so name-based resolution"
            ]
        );
    }

    #[test]
    fn a_scripts_name_in_the_copy_is_its_own_and_no_modules_nor_tests() {
        let rels = [
            "d/test_a",
            "d/a_test",
            "conftest",
            "a.b",
            "a-b",
            "script-c-.py",
            "c",
        ];
        let scripts = Scripts::of(&files(&rels));
        let copies: HashSet<&String> = scripts.given.values().collect();
        assert_eq!(copies.len(), 6);
        assert!(!copies.contains(&"script-c-.py".to_string()));
        for (rel, copy) in &scripts.given {
            let stem = name_of(copy).strip_suffix(".py").unwrap();
            assert!(stem.starts_with("script-") && stem.ends_with('-') && !stem.contains('.'));
            assert_eq!(
                rel.rsplit_once('/').map(|p| p.0),
                copy.rsplit_once('/').map(|p| p.0)
            );
        }
    }

    #[test]
    fn an_access_in_a_script_left_out_has_an_empty_answer_and_the_rest_keep_theirs() {
        #[derive(Default)]
        struct Methods(Vec<Vec<usize>>);
        impl ToolSink for Methods {
            fn accessed(&mut self, answers: Vec<AccessAnswer>) {
                self.0 = answers.into_iter().map(|a| a.methods).collect();
            }
        }
        let rels = ["run", "serve", "serve.py"];
        let read = |rel: &&str| ToolCall {
            path: rel.to_string(),
            pos: 0,
            name: "f".to_string(),
            in_macro: false,
            read: true,
        };
        let input = ToolInput {
            files: files(&rels),
            configs: Vec::new(),
            read: &|_| None,
            nodes: Vec::new(),
            calls: Vec::new(),
            fields: None,
            accesses: Some(rels.iter().map(read).collect()),
        };
        let mut told = Methods::default();
        answer_with_scripts(&input, &mut told, |given, sink| {
            let asked = given.accesses.as_deref().unwrap_or_default();
            assert!(asked.iter().all(|a| a.path.ends_with(".py")));
            let answer = |n: usize| AccessAnswer {
                methods: vec![n],
                ..AccessAnswer::default()
            };
            sink.accessed((0..asked.len()).map(answer).collect());
            Ok(Answered::Answers(Vec::new()))
        })
        .expect("answers");
        assert_eq!(told.0, [vec![0], vec![], vec![1]]);
    }
}
