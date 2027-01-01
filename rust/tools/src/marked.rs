//! The answers of a helper process, told apart from anything else it prints: each line the helper
//! writes for the adapter starts with a mark made up for the run, and every other line of its
//! standard output is skipped. The TypeScript compiler's process, the Go helper and the javac adapter
//! write their answers so. The last two write them a file at a time, so that one that ends early
//! leaves what it had written, and say what they failed at, which costs a place or a file, never the
//! repo (docs/CODE_GRAPH.md, "Name-based and type-based resolution").
use serde::de::DeserializeOwned;
use std::collections::hash_map::RandomState;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

use crate::contract::{ToolAnswer, ToolCall, ToolInput, UnresolvedReason};
use crate::quoted::cut;
use crate::running::start;
use crate::spawn::spawn_failure;

/// The longest error a note keeps, in characters.
const NOTE_ERROR_CHARS: usize = 160;

/// A mark for the lines of one run, which no text of the repo can hold by design or by chance.
pub fn new_mark() -> String {
    let part = || RandomState::new().build_hasher().finish();
    format!("code-graph-{:016x}{:016x}", part(), part())
}

/// Reads standard output to its end and gives `take` each marked line without its mark, until
/// `take` says to stop. It is read as bytes: what else is written there may be no UTF-8. A line the
/// process ended in the middle of is no answer.
pub fn read_marked(output: impl Read, mark: &str, mut take: impl FnMut(String) -> bool) {
    let mut output = BufReader::new(output);
    let mut line = Vec::new();
    while output.read_until(b'\n', &mut line).is_ok() && line.ends_with(b"\n") {
        let marked = line
            .strip_prefix(mark.as_bytes())
            .and_then(|rest| rest.strip_prefix(b" "));
        if let Some(text) = marked
            && !take(String::from_utf8_lossy(text).into_owned())
        {
            return;
        }
        line.clear();
    }
}

/// What a helper wrote, and how it ended when it did not end well.
#[derive(Debug)]
pub struct Heard<T> {
    pub lines: Vec<T>,
    /// None for a helper that ended with success.
    pub ended: Option<String>,
}

/// Runs a helper to its end, with a mark of the run as its last argument, and reads its marked
/// lines. An error is a program that did not start, or a marked line of no known shape.
pub fn run_marked<T: DeserializeOwned>(
    mut command: Command,
    program: &str,
) -> Result<Heard<T>, String> {
    let mark = new_mark();
    command
        .arg(&mark)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = start(&mut command).map_err(|error| spawn_failure(program, &error))?;
    let stdout = child.stdout.take().expect("its output is piped");
    let mut stderr = child.stderr.take().expect("its errors are piped");
    let errors = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).trim().to_string()
    });
    let mut lines = Vec::new();
    let mut unread = None;
    read_marked(stdout, &mark, |text| {
        match serde_json::from_str(&text) {
            Ok(line) => lines.push(line),
            Err(error) => unread = unread.take().or(Some(error.to_string())),
        }
        true
    });
    let status = child.wait().map_err(|error| error.to_string())?;
    let said = errors.join().unwrap_or_default();
    if let Some(why) = unread {
        return Err(format!("it wrote an answer of no known shape: {why}"));
    }
    let ended = (!status.success()).then(|| {
        if said.is_empty() {
            format!("it ended with {status}")
        } else {
            said
        }
    });
    Ok(Heard { lines, ended })
}

/// What a helper failed at while the rest of its answers stand.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Lost {
    /// The files it gave no answers for, each with the error.
    pub files: BTreeMap<String, String>,
    /// The packages it could not read at all, each with the error: the calls into them are unresolved
    /// too.
    pub unread: BTreeMap<String, String>,
    /// The questions for may edges it failed at, each with the error.
    pub may: Vec<(String, String)>,
    /// How it ended, when it ended before its last line: every file it had not answered is lost.
    pub ended: Option<String>,
    /// The files it answered.
    pub answered: HashSet<String>,
}

impl Lost {
    /// Whether the helper failed before it answered a file, so its calls have no answer.
    pub fn holds(&self, file: &str) -> bool {
        self.files.contains_key(file) || (self.ended.is_some() && !self.answered.contains(file))
    }

    /// Why no answer stands, when the helper answered no file and failed at one or ended early: the
    /// whole language is then resolved by name.
    pub fn everything(&self) -> Option<&str> {
        if !self.answered.is_empty() {
            return None;
        }
        self.ended
            .as_deref()
            .or_else(|| self.files.values().next().map(String::as_str))
    }

    /// What was lost and how much, for the layer's note; None when nothing was. `failed` gives the
    /// error at a call that alone has no answer. A read, or a constructor that runs with no call
    /// written, is stored as no call, so it is not counted.
    pub fn note(
        &self,
        input: &ToolInput,
        failed: &HashMap<(&str, u32, &str), &str>,
    ) -> Option<String> {
        let mut parts = Vec::new();
        let lost: Vec<(&ToolCall, &str)> = input
            .calls
            .iter()
            .filter(|call| !call.read)
            .filter_map(|call| {
                let file = call.path.as_str();
                let error = failed
                    .get(&(file, call.pos, call.name.as_str()))
                    .copied()
                    .or_else(|| self.files.get(file).map(String::as_str))
                    .or_else(|| self.ended.as_deref().filter(|_| self.holds(file)));
                error.map(|error| (call, error))
            })
            .collect();
        if let Some((call, error)) = lost.first() {
            let files: HashSet<&str> = lost.iter().map(|(call, _)| call.path.as_str()).collect();
            parts.push(format!(
                "{} in {} got no answer and {} stored unresolved, such as `{}` at {}:{} ({})",
                counted(lost.len(), "call"),
                counted(files.len(), "file"),
                if lost.len() == 1 { "is" } else { "are" },
                call.name,
                call.path,
                line_at(input, call),
                clip(error)
            ));
        }
        if let Some((what, error)) = self.unread.iter().next() {
            parts.push(format!(
                "{} could not be read, so calls into {} are unresolved, such as {what} ({})",
                counted(self.unread.len(), "package"),
                if self.unread.len() == 1 { "it" } else { "them" },
                clip(error)
            ));
        }
        if let Some((at, error)) = self.may.first() {
            parts.push(format!(
                "{} could not be read for may edges, such as {at} ({})",
                counted(self.may.len(), "place"),
                clip(error)
            ));
        }
        if parts.is_empty() {
            return None;
        }
        let how = if self.ended.is_some() {
            "it ended before it had answered every file"
        } else {
            "it failed at some places"
        };
        Some(format!(
            "{how}, and the rest keep their type-based answers: {}",
            parts.join("; ")
        ))
    }
}

/// The answer of a call the tool failed at.
pub fn failed_answer() -> ToolAnswer {
    ToolAnswer::Unresolved {
        reason: Some(UnresolvedReason::ToolError),
        may: Vec::new(),
    }
}

/// "1 file", "3 files".
pub(crate) fn counted(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// An error's first line, cut.
pub(crate) fn clip(error: &str) -> String {
    let line = error.lines().next().unwrap_or_default();
    cut(line, NOTE_ERROR_CHARS).to_string()
}

/// The line of a call, by its position in UTF-16 units of its file's text.
fn line_at(input: &ToolInput, call: &ToolCall) -> usize {
    let text = input.files.iter().find(|(path, _)| *path == call.path);
    let units = text.into_iter().flat_map(|(_, text)| text.encode_utf16());
    1 + units
        .take(call.pos as usize)
        .filter(|unit| *unit == u16::from(b'\n'))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heard(output: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        read_marked(output, "mark", |line| {
            lines.push(line);
            true
        });
        lines
    }

    #[test]
    fn only_whole_marked_lines_are_heard() {
        assert_eq!(
            heard(b"stray\nmark {\"a\":1}\n\xff\xfe\n{\"a\":2}\nmarked\n\nmark []\nmark {\"cut"),
            ["{\"a\":1}\n", "[]\n"]
        );
        assert_eq!(heard(b""), Vec::<String>::new());
    }

    #[test]
    fn no_two_runs_have_one_mark() {
        assert_ne!(new_mark(), new_mark());
    }

    #[cfg(unix)]
    #[test]
    fn a_run_keeps_what_was_written_before_an_early_end() {
        let run = |body: &str| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", body]);
            run_marked::<u32>(command, "sh")
        };
        let whole = run(r#"echo stray; echo "$0 1"; echo "$0 2""#).unwrap();
        assert_eq!((whole.lines, whole.ended), (vec![1, 2], None));
        let cut = run(r#"echo "$0 1"; echo no memory >&2; exit 3"#).unwrap();
        assert_eq!(
            (cut.lines, cut.ended.as_deref()),
            (vec![1], Some("no memory"))
        );
        let silent = run("kill -9 $$").unwrap();
        assert!(silent.lines.is_empty());
        assert!(silent.ended.unwrap().contains("signal"));
        assert!(
            run(r#"echo "$0 {""#)
                .unwrap_err()
                .contains("no known shape")
        );
    }

    fn call(path: &str, pos: u32, name: &str) -> ToolCall {
        ToolCall {
            path: path.into(),
            pos,
            name: name.into(),
            in_macro: false,
            read: false,
        }
    }

    fn input<'a>(calls: Vec<ToolCall>) -> ToolInput<'a> {
        ToolInput {
            files: vec![("a".into(), "é\nf()\ng()".into())],
            configs: vec![],
            read: &|_| None,
            nodes: vec![],
            calls,
            fields: None,
            accesses: None,
        }
    }

    #[test]
    fn the_note_counts_what_was_lost_and_gives_one_example() {
        let input = input(vec![
            call("a", 2, "f"),
            call("a", 6, "g"),
            call("b", 0, "h"),
        ]);
        let none = HashMap::new();
        let mut lost = Lost::default();
        assert_eq!(lost.note(&input, &none), None);
        let at_g = HashMap::from([(("a", 6, "g"), "too deep\n  at x")]);
        assert_eq!(
            lost.note(&input, &at_g).unwrap(),
            "it failed at some places, and the rest keep their type-based answers: 1 call in 1 file got no answer and is stored unresolved, such as `g` at a:3 (too deep)"
        );
        lost.answered.insert("b".into());
        lost.ended = Some("no memory".into());
        assert!(lost.holds("a") && !lost.holds("b"));
        assert_eq!(
            lost.note(&input, &none).unwrap(),
            "it ended before it had answered every file, and the rest keep their type-based answers: 2 calls in 1 file got no answer and are stored unresolved, such as `f` at a:2 (no memory)"
        );
    }

    #[test]
    fn a_question_about_no_written_call_is_not_counted() {
        let implicit = ToolCall {
            read: true,
            ..call("a", 0, "Dock")
        };
        let input = input(vec![implicit, call("a", 2, "f")]);
        let none = HashMap::new();
        let ended = Lost {
            ended: Some("no memory".into()),
            ..Lost::default()
        };
        let lost_file = Lost {
            files: BTreeMap::from([("a".into(), "too deep".into())]),
            ..Lost::default()
        };
        for lost in [ended, lost_file] {
            let note = lost.note(&input, &none).unwrap();
            assert!(
                note.contains(
                    ": 1 call in 1 file got no answer and is stored unresolved, such as `f` at a:2 "
                ),
                "{note}"
            );
        }
        let at_implicit = HashMap::from([(("a", 0, "Dock"), "adrift")]);
        assert_eq!(Lost::default().note(&input, &at_implicit), None);
    }

    #[test]
    fn what_could_not_be_read_and_lost_may_edges_are_noted_apart() {
        let lost = Lost {
            unread: BTreeMap::from([("p".into(), "e".into())]),
            may: vec![("a".into(), "e".into()), ("b".into(), "e".into())],
            ..Lost::default()
        };
        assert_eq!(
            lost.note(&input(vec![]), &HashMap::new()).unwrap(),
            "it failed at some places, and the rest keep their type-based answers: 1 package could not be read, so calls into it are unresolved, such as p (e); 2 places could not be read for may edges, such as a (e)"
        );
    }

    #[test]
    fn with_no_file_answered_nothing_stands() {
        let mut lost = Lost::default();
        assert_eq!(lost.everything(), None);
        lost.files.insert("a".into(), "too deep".into());
        assert_eq!(lost.everything(), Some("too deep"));
        lost.answered.insert("b".into());
        assert_eq!(lost.everything(), None);
    }
}
