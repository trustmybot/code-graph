//! `interpreterOf` of src/linguist/table.ts: the first line's interpreter, as Linguist's
//! Shebang.interpreter reads it, with JavaScript's `\s` and `\w` where the TypeScript writes them.
use crate::text::{JS_SPACE_CLASS, is_js_space};
use regex::Regex;
use std::sync::LazyLock;

struct Patterns {
    path: Regex,
    env_options: Regex,
    script: Regex,
    version: Regex,
    shebang: Regex,
    exec: Regex,
    osascript_language: Regex,
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| {
    let s = format!("[{JS_SPACE_CLASS}]");
    let not_s = format!("[^{JS_SPACE_CLASS}]");
    let compile = |p: String| Regex::new(&p).expect("interpreter patterns compile");
    Patterns {
        path: compile(format!(r"\A#!{s}*{not_s}+")),
        env_options: compile(format!(
            r"\A(?:((-[i0uCSv]*|--{not_s}+){s}+)+|({not_s}+={not_s}+{s}+)+)"
        )),
        script: compile(format!(r"\A{not_s}+")),
        version: compile(r"\.[0-9]+\z".to_string()),
        shebang: compile(format!(r"\A#!{s}*")),
        exec: compile(format!(
            r#"exec ([0-9A-Za-z_]+)[{JS_SPACE_CLASS}"']+\$0[{JS_SPACE_CLASS}"']+\$@"#
        )),
        osascript_language: compile(format!("-l{s}?")),
    }
});

/// The first line's interpreter: `python2` for `#!/usr/bin/python2.6`, env's command for
/// `#!/usr/bin/env`, the one a shell script `exec`s itself with; `None` when there is none.
pub fn interpreter_of(text: &str) -> Option<String> {
    if !text.starts_with("#!") {
        return None;
    }
    let p = &*PATTERNS;
    let line = text.split('\n').next().unwrap_or(text);
    let path = p.path.find(line)?.as_str();
    let mut rest = &line[path.len()..];
    let mut script = path.rsplit('/').next().map(str::to_string);
    if script.as_deref() == Some("env") {
        rest = rest.trim_start_matches(is_js_space);
        while let Some(skipped) = p.env_options.find(rest) {
            rest = &rest[skipped.end()..];
        }
        script = p.script.find(rest).map(|m| m.as_str().to_string());
        if let Some(found) = &script {
            rest = &rest[found.len()..];
        }
    }
    let script = script.filter(|s| !s.is_empty())?;
    let script = p.version.replace(&script, "");
    let mut script = p.shebang.replace(&script, "").into_owned();
    if script == "sh" {
        for l in text.split('\n').take(5) {
            if let Some(exec) = p.exec.captures(l) {
                script = exec[1].to_string();
                break;
            }
        }
    }
    if script == "osascript" && p.osascript_language.is_match(rest) {
        return None;
    }
    script.rsplit('/').next().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::interpreter_of;

    #[test]
    fn the_interpreter_of_a_first_line() {
        for (text, interpreter) in [
            ("#!/usr/bin/env bash\n", Some("bash")),
            ("#!/usr/bin/env -S python3 -u\n", Some("python3")),
            ("#!/usr/bin/python2.7\n", Some("python2")),
            ("#!/bin/sh\nexec ruby \"$0\" \"$@\"\n", Some("ruby")),
            ("echo no shebang\n", None),
            ("#!/usr/bin/env FOO=bar node\n", Some("node")),
            ("#!/usr/bin/osascript -l JavaScript\n", None),
            ("#!python\n", Some("python")),
            ("#!", None),
            ("#!/usr/bin/env\n", None),
        ] {
            assert_eq!(interpreter_of(text).as_deref(), interpreter, "{text:?}");
        }
    }
}
