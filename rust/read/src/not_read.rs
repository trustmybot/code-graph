//! What a layer does not read, as its build stored it in `layers.not_read`: the twin of
//! `parseNotRead` in src/build.ts.
use serde_json::Value;

/// Files of a commit the graph does not read, with counts, in the order the build stored them.
#[derive(Debug, Default, PartialEq)]
pub struct NotRead {
    /// Each programming language code-graph has no module for, with its file count.
    pub languages: Vec<(String, f64)>,
    /// Each rule that leaves files out of the graph, with its file count.
    pub left_out: Vec<(String, f64)>,
    /// Statements a parser could not read; `None` when there are none, as the TypeScript leaves the
    /// key out.
    pub statements: Option<f64>,
}

/// The stored counts. Text that is not JSON gives the empty answer, as does JSON that is not an
/// object; a list missing or null is empty. The TypeScript passes a list of another shape through
/// untyped; here such a list, never written by a build, gives the empty answer too. `statements`
/// counts only when it is a number other than zero, as the TypeScript's truthiness test keeps it.
pub fn parse(text: Option<&str>) -> NotRead {
    let Some(text) = text else {
        return NotRead::default();
    };
    let Ok(Value::Object(value)) = serde_json::from_str::<Value>(text) else {
        return NotRead::default();
    };
    let (Some(languages), Some(left_out)) = (
        counts(value.get("languages"), "name"),
        counts(value.get("leftOut"), "rule"),
    ) else {
        return NotRead::default();
    };
    let statements = value
        .get("statements")
        .and_then(Value::as_f64)
        .filter(|n| *n != 0.0);
    NotRead {
        languages,
        left_out,
        statements,
    }
}

/// A list of `{<key>: string, files: number}`; empty when missing or null, `None` for another shape.
fn counts(list: Option<&Value>, key: &str) -> Option<Vec<(String, f64)>> {
    match list {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                Some((
                    item.get(key)?.as_str()?.to_string(),
                    item.get("files")?.as_f64()?,
                ))
            })
            .collect(),
        Some(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{NotRead, parse};

    #[test]
    fn a_build_s_counts_in_their_order() {
        let read = parse(Some(
            r#"{"languages":[{"name":"Ruby","files":3},{"name":"Elixir","files":1}],"leftOut":[{"rule":"dist/","files":2}],"statements":4}"#,
        ));
        assert_eq!(
            read,
            NotRead {
                languages: vec![("Ruby".to_string(), 3.0), ("Elixir".to_string(), 1.0)],
                left_out: vec![("dist/".to_string(), 2.0)],
                statements: Some(4.0),
            }
        );
    }

    #[test]
    fn statements_appear_only_when_present_and_not_zero() {
        assert_eq!(
            parse(Some(r#"{"languages":[],"leftOut":[]}"#)).statements,
            None
        );
        assert_eq!(
            parse(Some(r#"{"languages":[],"leftOut":[],"statements":0}"#)).statements,
            None
        );
    }

    #[test]
    fn missing_or_null_lists_are_empty() {
        assert_eq!(parse(Some("{}")), NotRead::default());
        assert_eq!(
            parse(Some(
                r#"{"languages":null,"leftOut":[{"rule":"vendor/","files":1}]}"#
            )),
            NotRead {
                languages: vec![],
                left_out: vec![("vendor/".to_string(), 1.0)],
                statements: None,
            }
        );
    }

    #[test]
    fn bad_json_or_no_text_gives_the_empty_answer() {
        assert_eq!(parse(None), NotRead::default());
        assert_eq!(parse(Some("not json")), NotRead::default());
        assert_eq!(parse(Some("{\"languages\":")), NotRead::default());
        assert_eq!(parse(Some("null")), NotRead::default());
        assert_eq!(parse(Some("[1,2]")), NotRead::default());
    }

    #[test]
    fn a_list_of_another_shape_gives_the_empty_answer() {
        assert_eq!(
            parse(Some(r#"{"languages":[{"name":"Ruby"}],"leftOut":[]}"#)),
            NotRead::default()
        );
        assert_eq!(
            parse(Some(r#"{"languages":"Ruby","leftOut":[]}"#)),
            NotRead::default()
        );
    }
}
