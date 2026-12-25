//! `code-graph concept list`: the concepts, by words, by place and by page, and what they leave out.
use crate::args::{flag, text};
use crate::commands::{Fail, Out, REF, answer_read, help, parse, usage_error, value, whole_number};
use crate::repo::{GraphRead, js_trim};
use crate::usage;
use code_graph_read::{
    ConceptPageOptions, concept_list, concepts, js_json, text::concept_list_lines,
};
use serde_json::{Value, json};
use std::path::Path;

/// The concepts the options ask for, in the shape code_graph_concept_list answers.
pub fn list_answer(read: &GraphRead, options: &ConceptPageOptions) -> Result<Value, Fail> {
    value(concept_list::concept_page(
        &read.graph,
        &read.layer,
        options,
    )?)
}

/// The one concept whose name or id is `name`; `see_all` tells how to list the names.
pub fn named_answer(read: &GraphRead, name: &str, see_all: &str) -> Result<Value, Fail> {
    match concepts::get_concept(&read.graph, name)? {
        Some(concept) => Ok(json!({ "concepts": [value(concept)?] })),
        None => Err(Fail::Failure(format!(
            "no concept {} in the code graph; {see_all}",
            js_json::stringify(&Value::String(name.to_string()))
        ))),
    }
}

pub fn list(args: &[String], cwd: &Path) -> Result<Out, Fail> {
    let values = parse(
        args,
        &[
            REF,
            text("name"),
            text("query"),
            text("path"),
            text("area"),
            flag("names-only"),
            text("gaps"),
            text("limit"),
            text("offset"),
        ],
    )?;
    if values.flag("help") {
        return help(usage::CONCEPT_USAGE);
    }
    if !values.positionals.is_empty() {
        return Err(usage_error(format!(
            "concept list takes no arguments, got {}",
            values.positionals.join(" ")
        )));
    }
    for name in ["path", "area"] {
        if values
            .text(name)
            .is_some_and(|text| js_trim(text).is_empty())
        {
            return Err(usage_error(format!(
                "--{name} must be text that is not blank"
            )));
        }
    }
    let gaps = values.text("gaps");
    if let Some(gaps) = gaps {
        if !concept_list::GAPS.contains(&gaps) {
            return Err(usage_error(format!(
                "--gaps must be one of {}, got {gaps}",
                concept_list::GAPS.join(", ")
            )));
        }
        if values.text("query").is_some() || values.flag("names-only") {
            return Err(usage_error("--gaps takes no --query and no --names-only"));
        }
    }
    let options = ConceptPageOptions {
        query: values.text("query").map(str::to_string),
        path: values.text("path").map(str::to_string),
        area: values.text("area").map(str::to_string),
        names_only: values.flag("names-only"),
        gaps: gaps.map(str::to_string),
        limit: whole_number(
            "limit",
            values.text("limit"),
            1.0,
            Some(concept_list::CONCEPT_LIMIT_MAX),
        )?,
        offset: whole_number("offset", values.text("offset"), 0.0, None)?,
    };
    let name = values.text("name").map(str::to_string);
    if name.is_some()
        && (options.names_only
            || ["query", "path", "area", "gaps", "limit", "offset"]
                .iter()
                .any(|option| values.text(option).is_some()))
    {
        return Err(usage_error(
            "--name reads one concept and takes no other filter",
        ));
    }
    answer_read(
        &values,
        cwd,
        |read| match &name {
            Some(name) => named_answer(
                read,
                name,
                "run `code-graph concept list --names-only` to see the concepts it has",
            ),
            None => list_answer(read, &options),
        },
        concept_list_lines,
    )
}
