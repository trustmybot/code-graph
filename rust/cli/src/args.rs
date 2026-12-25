//! A command's arguments read as `parseArgs` of node:util reads them under Bun, strict and with
//! positionals allowed, down to the words of each refusal: a
//! malformed command line is refused at its first wrong argument, as Bun refuses it.
use crate::old_names::{both_given, new_option_name};
use std::collections::HashMap;

/// What an option takes: text, or nothing, being set by its presence.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Text,
    Flag,
}

/// One option a command takes: `--name`, with `-short` too when it has one.
#[derive(Clone, Copy, Debug)]
pub struct Opt {
    pub name: &'static str,
    pub kind: Kind,
    pub multiple: bool,
    pub short: Option<char>,
}

/// A text option given once; the last given wins.
pub const fn text(name: &'static str) -> Opt {
    Opt {
        name,
        kind: Kind::Text,
        multiple: false,
        short: None,
    }
}

/// A text option that may be given again and again, each value kept in order.
pub const fn texts(name: &'static str) -> Opt {
    Opt {
        name,
        kind: Kind::Text,
        multiple: true,
        short: None,
    }
}

/// A flag: set when given.
pub const fn flag(name: &'static str) -> Opt {
    Opt {
        name,
        kind: Kind::Flag,
        multiple: false,
        short: None,
    }
}

/// The options every command takes.
pub const COMMON: [Opt; 3] = [
    text("repo"),
    flag("json"),
    Opt {
        name: "help",
        kind: Kind::Flag,
        multiple: false,
        short: Some('h'),
    },
];

/// The values given, by option name, and the positionals in order.
#[derive(Debug, Default)]
pub struct Parsed {
    texts: HashMap<&'static str, Vec<String>>,
    flags: HashMap<&'static str, bool>,
    pub positionals: Vec<String>,
}

impl Parsed {
    /// The text option's value, the last given; `None` when not given.
    pub fn text(&self, name: &str) -> Option<&str> {
        self.texts
            .get(name)
            .and_then(|values| values.last())
            .map(String::as_str)
    }

    /// Every value of a repeatable text option; `None` when not given.
    pub fn texts(&self, name: &str) -> Option<&[String]> {
        self.texts.get(name).map(Vec::as_slice)
    }

    /// Whether the flag was given.
    pub fn flag(&self, name: &str) -> bool {
        self.flags.get(name).copied().unwrap_or(false)
    }
}

/// An option as the command line wrote it: its raw name for refusals, its name, and a value
/// written into the same argument (`--name=value`, or the rest of a short group).
struct Token<'a> {
    raw: String,
    name: String,
    inline: Option<&'a str>,
}

fn unknown(raw: &str) -> String {
    format!(
        "Unknown option '{raw}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"{raw}\""
    )
}

fn shown(opt: &Opt) -> String {
    match opt.short {
        Some(short) => format!("-{short}, --{}", opt.name),
        None => format!("--{}", opt.name),
    }
}

/// `value?.length > 1 && value[0] === '-'`: a value that looks like an option.
fn option_like(value: &str) -> bool {
    value.starts_with('-') && value.chars().count() > 1
}

/// Reads `args` against the command's own `options` and the common ones; an option's old name
/// (`OLD_NAMES`) is read as its new one, and is refused beside it.
pub fn parse(args: &[String], options: &[Opt]) -> Result<Parsed, String> {
    let all: Vec<Opt> = COMMON.iter().chain(options).copied().collect();
    let by_name = |name: &str| all.iter().find(|opt| opt.name == name);
    let by_short = |short: char| all.iter().find(|opt| opt.short == Some(short));
    let mut parsed = Parsed::default();
    let mut spelled: HashMap<&'static str, String> = HashMap::new();
    let mut at = 0;
    while at < args.len() {
        let arg = args[at].as_str();
        at += 1;
        if arg == "--" {
            parsed.positionals.extend(args[at..].iter().cloned());
            break;
        }
        let mut tokens: Vec<Token> = Vec::new();
        let mut consumes_next = false;
        if let Some(long) = arg.strip_prefix("--") {
            match arg.find('=').filter(|&index| index > 2) {
                Some(index) => tokens.push(Token {
                    raw: arg[..index].to_string(),
                    name: arg[2..index].to_string(),
                    inline: Some(&arg[index + 1..]),
                }),
                None => {
                    tokens.push(Token {
                        raw: arg.to_string(),
                        name: long.to_string(),
                        inline: None,
                    });
                    consumes_next = true;
                }
            }
        } else if arg.starts_with('-') && arg.chars().count() == 2 {
            let short = arg.chars().nth(1).unwrap_or('-');
            let name = by_short(short).map_or(short.to_string(), |opt| opt.name.to_string());
            tokens.push(Token {
                raw: arg.to_string(),
                name,
                inline: None,
            });
            consumes_next = true;
        } else if arg.starts_with('-') && arg.chars().count() > 2 {
            // A short group, as `-hh`: each letter an option of its own, a text one taking the rest.
            let letters: Vec<(usize, char)> = arg.char_indices().skip(1).collect();
            for (place, &(index, short)) in letters.iter().enumerate() {
                let opt = by_short(short);
                let name = opt.map_or(short.to_string(), |opt| opt.name.to_string());
                let is_text = opt.is_some_and(|opt| opt.kind == Kind::Text);
                let last = place + 1 == letters.len();
                if is_text && !last {
                    tokens.push(Token {
                        raw: format!("-{short}"),
                        name,
                        inline: Some(&arg[index + short.len_utf8()..]),
                    });
                    break;
                }
                tokens.push(Token {
                    raw: if opt.is_some() {
                        format!("-{short}")
                    } else {
                        short.to_string()
                    },
                    name,
                    inline: None,
                });
                consumes_next = last && is_text;
            }
        } else {
            parsed.positionals.push(arg.to_string());
            continue;
        }
        let count = tokens.len();
        for (place, token) in tokens.into_iter().enumerate() {
            let renamed = || by_name(&new_option_name(&token.name)?);
            let Some(opt) = by_name(&token.name).or_else(renamed) else {
                return Err(unknown(&token.raw));
            };
            let first = spelled
                .entry(opt.name)
                .or_insert_with(|| token.name.clone());
            if *first != token.name {
                let old = if first == opt.name {
                    &token.name
                } else {
                    first
                };
                return Err(both_given(&format!("--{}", opt.name), &format!("--{old}")));
            }
            match opt.kind {
                Kind::Flag => {
                    if token.inline.is_some() {
                        return Err(format!("Option '{}' does not take an argument", shown(opt)));
                    }
                    parsed.flags.insert(opt.name, true);
                }
                Kind::Text => {
                    let value = match token.inline {
                        Some(value) => value.to_string(),
                        None => {
                            let next = (consumes_next && place + 1 == count)
                                .then(|| args.get(at))
                                .flatten();
                            let Some(next) = next else {
                                return Err(format!(
                                    "Option '{} <value>' argument missing",
                                    shown(opt)
                                ));
                            };
                            at += 1;
                            if option_like(next) {
                                let long = format!("--{}", opt.name);
                                return Err(format!(
                                    "Option '{long}' argument is ambiguous.\nDid you forget to specify the option argument for '{long}'?\nTo specify an option argument starting with a dash use '{long}=-XYZ'."
                                ));
                            }
                            next.clone()
                        }
                    };
                    let values = parsed.texts.entry(opt.name).or_default();
                    if !opt.multiple {
                        values.clear();
                    }
                    values.push(value);
                }
            }
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::{flag, parse, text, texts};

    fn run(args: &[&str]) -> Result<super::Parsed, String> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        parse(
            &args,
            &[text("ref"), texts("anchor"), flag("include-possible")],
        )
    }

    #[test]
    fn values_and_positionals_are_read_as_bun_reads_them() {
        let parsed = run(&[
            "--anchor",
            "a",
            "--anchor=b",
            "--ref",
            "1",
            "--ref",
            "2",
            "p",
            "-",
            "-hh",
        ])
        .unwrap();
        assert_eq!(parsed.texts("anchor").unwrap(), ["a", "b"]);
        assert_eq!(parsed.text("ref"), Some("2"));
        assert_eq!(parsed.positionals, ["p", "-"]);
        assert!(parsed.flag("help"));
        assert_eq!(run(&["--ref", "-"]).unwrap().text("ref"), Some("-"));
        assert_eq!(run(&["--ref="]).unwrap().text("ref"), Some(""));
        assert_eq!(run(&["--", "--foo"]).unwrap().positionals, ["--foo"]);
    }

    #[test]
    fn an_old_name_is_read_as_the_new_one_and_refused_beside_it() {
        assert!(run(&["--may"]).unwrap().flag("include-possible"));
        assert!(run(&["--may", "--may"]).unwrap().flag("include-possible"));
        assert_eq!(
            run(&["--may=1"]).unwrap_err(),
            "Option '--include-possible' does not take an argument"
        );
        for both in [
            ["--may", "--include-possible"],
            ["--include-possible", "--may"],
        ] {
            assert_eq!(
                run(&both).unwrap_err(),
                "--include-possible and --may are the same input, --may being its old name; give --include-possible alone"
            );
        }
        assert!(
            run(&["--from-lane", "test"])
                .unwrap_err()
                .starts_with("Unknown option '--from-lane'.")
        );
    }

    #[test]
    fn each_refusal_is_worded_as_bun_words_it() {
        let refused = |args: &[&str]| run(args).unwrap_err();
        assert!(refused(&["--foo=1"]).starts_with("Unknown option '--foo'. To specify"));
        assert!(refused(&["-hx"]).starts_with("Unknown option 'x'."));
        assert!(refused(&["-h=1"]).starts_with("Unknown option '='."));
        assert!(refused(&["-x"]).ends_with("as in '-- \"-x\""));
        assert!(refused(&["--=x"]).starts_with("Unknown option '--=x'."));
        assert_eq!(
            refused(&["--json=1"]),
            "Option '--json' does not take an argument"
        );
        assert_eq!(
            refused(&["--help=x"]),
            "Option '-h, --help' does not take an argument"
        );
        assert_eq!(
            refused(&["-h", "--repo"]),
            "Option '--repo <value>' argument missing"
        );
        assert!(refused(&["--ref", "--"]).starts_with("Option '--ref' argument is ambiguous.\n"));
    }
}
