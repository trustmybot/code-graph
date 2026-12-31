//! The tables an SQL text reads and writes, statement by statement, as sqlparser-rs parses it
//! (CODE_GRAPH.md, "Data sources"). code-graph's SQL module calls this through WebAssembly; it returns
//! only names, never what is inside a table.
//!
//! - A text is split into statements at each `;` outside the `BEGIN ... END` body of code that runs
//!   in the store (a trigger, a function or a procedure; the body ends at the `END ;` that closes
//!   its `BEGIN`, as SQLite's sqlite3_complete reads a trigger), by the general dialect's tokenizer.
//!   Each statement is reported with where its text starts and ends in the text, as offsets in
//!   UTF-16 code units (a JavaScript string's), without the `;` that ends it.
//! - Each statement is parsed by the general dialect, then by every other dialect the crate has.
//!   When every dialect that parses it names the same tables, those are its tables, with how many
//!   dialects parsed it and whether the general one did, for the caller to weigh; else it is unread.
//! - A read statement says whether it is complete, by its parsed shape and its tokens: a DELETE with
//!   no FROM keyword and no WHERE, a CREATE TABLE with no body, and a COPY to or from an unquoted
//!   file name are not, when every dialect that parses it says so. The caller drops such a statement
//!   from a string of code, where it may be a label, and reads it as any other in an `.sql` file.
//! - A write is a creating one (`"creates":true`) when the parsed statement's created object is the
//!   relation it names: `CREATE TABLE` (with `AS SELECT` too), `CREATE VIEW`, `CREATE MATERIALIZED
//!   VIEW`, `CREATE VIRTUAL TABLE`. The tables its query reads stay reads. The mark is part of what
//!   the dialects must agree on.
//! - Code that runs in the store (a trigger, a function, a procedure) is returned apart, with the
//!   tables its body reads and writes. A body given as a string is read as a text of its own, by
//!   the same rule; it counts only when every statement in it is read.
//! - A name is its last part. A name holding the hole marker, which a caller puts where code
//!   interpolates a value, is not stated: the edge goes to the store alone.
//! - A statement no dialect parses still says, in its head, what code it creates: `CREATE`, the
//!   words a dialect puts before the kind (`OR REPLACE`, `DEFINER = user`, ...), `FUNCTION`,
//!   `PROCEDURE` (or SQL Server's `PROC`) or `TRIGGER`, `IF NOT EXISTS`, the name. That head, read
//!   from the tokenizer, is returned with the unread statement, with no tables, for the caller to
//!   make the node. The same head is the one thing that makes a statement a routine for the split.
//! - A line holding only `/` (Oracle's) or `GO` (SQL Server's batch separator) ends a statement and
//!   is none itself; in a text that has such lines, code that runs in the store runs to the next one.
//! - A line `DELIMITER //` is a command of MySQL's client, no statement: from there to the next one,
//!   each `//` ends a statement, and code that runs in the store runs to it.
//! - A procedure no dialect parses is read again with a `;` after its body, and without SQL Server's
//!   parameters and options, which may stand without parentheses and name no table.
//! - A read statement that states a table's shape says it (`shape`), from the parsed statement alone:
//!   a `CREATE TABLE` with a column list gives the table's columns, in order, each with its type as
//!   the dialect prints it, its NOT NULL and its part in the primary key, and its foreign keys; an
//!   `ALTER TABLE` gives the columns and foreign keys it adds, and whether it also reshapes the table
//!   in a way not given (drops, renames or retypes a column, drops or renames a constraint, renames
//!   the table, adds a primary key over columns it does not add). A shape counts when every dialect
//!   that parses the statement gives the same one; a disagreement drops the shape alone.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashSet};
use std::ops::{ControlFlow, Range};

use sqlparser::ast::{
    AlterColumnOperation, AlterTableOperation, ColumnDef, ColumnOption, CopyIntoSnowflakeKind,
    CopySource, CopyTarget, CreateFunctionBody, CreateProcedureBody, Expr, ForeignKeyConstraint,
    FromTable, Ident, ObjectName, ObjectNamePart, ObjectType, Query, Statement, TableConstraint,
    TableFactor, TableObject, TableWithJoins, Visit, Visitor,
};
use sqlparser::dialect::{Dialect, GenericDialect};
use sqlparser::keywords::Keyword;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Location, Token, TokenWithSpan, Tokenizer};

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum To {
    Table(String),
    /// The store alone: the statement does not state the table's name.
    Store,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Ref {
    write: bool,
    /// A write whose statement creates the relation it names (`CREATE TABLE`, `CREATE VIEW`, ...),
    /// as the parsed statement says: the write that defines the table.
    creates: bool,
    to: To,
}

/// What a piece of code that runs in the store is.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Trigger,
    Function,
    Procedure,
}

impl Kind {
    fn word(self) -> &'static str {
        match self {
            Kind::Trigger => "trigger",
            Kind::Function => "function",
            Kind::Procedure => "procedure",
        }
    }
}

/// Code that runs in the store, as a statement creates it: its name as written (the last part),
/// the table it fires on (a trigger's), and the tables its body reads and writes.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Routine {
    kind: Kind,
    name: String,
    on: Option<To>,
    refs: BTreeSet<Ref>,
}

#[derive(Clone, PartialEq, Eq, Default)]
struct Tables {
    refs: BTreeSet<Ref>,
    routines: Vec<Routine>,
}

struct Names<'a> {
    hole: &'a str,
}

impl Names<'_> {
    fn last(&self, name: &ObjectName) -> Option<To> {
        match name.0.last()? {
            ObjectNamePart::Identifier(ident) => {
                let value = ident.value.to_lowercase();
                if !self.hole.is_empty() && value.contains(self.hole) {
                    Some(To::Store)
                } else {
                    Some(To::Table(value))
                }
            }
            _ => None,
        }
    }

    fn own(&self, name: &ObjectName) -> Option<String> {
        match name.0.last()? {
            ObjectNamePart::Identifier(ident) => Some(ident.value.clone()),
            _ => None,
        }
    }

    /// A table's name in a shape: its last part, as a ref names it; None when the name is not stated.
    fn table(&self, name: &ObjectName) -> Option<String> {
        match self.last(name)? {
            To::Table(n) => Some(n),
            To::Store => None,
        }
    }

    /// A column's name, in lower case as a table's is; None when it holds the hole.
    fn column(&self, ident: &Ident) -> Option<String> {
        self.stated(ident.value.to_lowercase())
    }

    /// `text` itself, or None when it holds the hole: the code interpolates it.
    fn stated(&self, text: String) -> Option<String> {
        if !self.hole.is_empty() && text.to_lowercase().contains(self.hole) {
            None
        } else {
            Some(text)
        }
    }
}

/// One column of a table's shape: its name, its type as the dialect prints it (empty when the
/// statement gives none), whether it says NOT NULL, and whether it is part of the primary key.
#[derive(Clone, PartialEq, Eq)]
struct Column {
    name: String,
    data_type: String,
    notnull: bool,
    primary: bool,
}

/// A foreign key: its own columns, the table it references (the last part of its name) and the
/// columns it references there, empty when the statement names none.
#[derive(Clone, PartialEq, Eq)]
struct ForeignKey {
    columns: Vec<String>,
    table: String,
    referred: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ShapeOp {
    Create,
    Alter,
}

/// What a statement states about a table's shape: a `CREATE TABLE`'s columns and foreign keys, or
/// those an `ALTER TABLE` adds, with whether the ALTER also reshapes the table in a way not given.
#[derive(Clone, PartialEq, Eq)]
struct Shape {
    op: ShapeOp,
    table: String,
    columns: Vec<Column>,
    foreign_keys: Vec<ForeignKey>,
    reshapes: bool,
}

/// Every table a part of a statement reads: each table in a FROM, a JOIN or a subquery that no
/// WITH around it names, and that is not one the statement writes.
struct Reads<'a, 'n> {
    names: &'n Names<'a>,
    skip: Vec<*const TableFactor>,
    ctes: Vec<Vec<String>>,
    out: BTreeSet<Ref>,
}

impl Visitor for Reads<'_, '_> {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        let names = query
            .with
            .as_ref()
            .map(|w| {
                w.cte_tables
                    .iter()
                    .map(|c| c.alias.name.value.to_lowercase())
                    .collect()
            })
            .unwrap_or_default();
        self.ctes.push(names);
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _query: &Query) -> ControlFlow<()> {
        self.ctes.pop();
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        if self.skip.contains(&(factor as *const TableFactor)) {
            return ControlFlow::Continue(());
        }
        if let TableFactor::Table {
            name, args: None, ..
        } = factor
        {
            if name.0.len() == 1 {
                if let Some(To::Table(n)) = self.names.last(name) {
                    if self.ctes.iter().any(|scope| scope.contains(&n)) {
                        return ControlFlow::Continue(());
                    }
                }
            }
            if let Some(to) = self.names.last(name) {
                self.out.insert(Ref {
                    write: false,
                    creates: false,
                    to,
                });
            }
        }
        ControlFlow::Continue(())
    }
}

fn table_of(factor: &TableFactor) -> Option<&ObjectName> {
    match factor {
        TableFactor::Table {
            name, args: None, ..
        } => Some(name),
        _ => None,
    }
}

fn alias_of(factor: &TableFactor) -> Option<String> {
    match factor {
        TableFactor::Table {
            alias: Some(alias), ..
        } => Some(alias.name.value.to_lowercase()),
        _ => None,
    }
}

fn factors(tables: &[TableWithJoins]) -> Vec<&TableFactor> {
    let mut out = Vec::new();
    for t in tables {
        out.push(&t.relation);
        for j in &t.joins {
            out.push(&j.relation);
        }
    }
    out
}

/// The tables one statement reads and writes; None for a statement that touches no table.
fn tables_of(statement: &Statement, names: &Names) -> Option<Tables> {
    let mut tables = Tables::default();
    let mut skip: Vec<*const TableFactor> = Vec::new();
    match statement {
        Statement::Query(_) => {}
        Statement::Insert(insert) => {
            if let TableObject::TableName(name) = &insert.table {
                write(&mut tables, names.last(name));
            }
        }
        Statement::Update(update) => {
            if let Some(name) = table_of(&update.table.relation) {
                write(&mut tables, names.last(name));
                skip.push(&update.table.relation);
            }
        }
        Statement::Delete(delete) => {
            let from = match &delete.from {
                FromTable::WithFromKeyword(t) | FromTable::WithoutKeyword(t) => t,
            };
            if delete.tables.is_empty() {
                for t in from {
                    if let Some(name) = table_of(&t.relation) {
                        write(&mut tables, names.last(name));
                        skip.push(&t.relation);
                    }
                }
            } else {
                let all = factors(from);
                for target in &delete.tables {
                    let wanted = names.last(target);
                    // A target names a table of the FROM by its alias, else by its name.
                    let by_alias = all
                        .iter()
                        .find(|f| target.0.len() == 1 && alias_of(f).map(To::Table) == wanted);
                    let named = by_alias.or_else(|| {
                        all.iter()
                            .find(|f| table_of(f).and_then(|n| names.last(n)) == wanted)
                    });
                    match named {
                        Some(f) => {
                            write(&mut tables, table_of(f).and_then(|n| names.last(n)));
                            skip.push(*f);
                        }
                        None => write(&mut tables, wanted),
                    }
                }
            }
        }
        Statement::Merge(merge) => {
            if let Some(name) = table_of(&merge.table) {
                write(&mut tables, names.last(name));
                skip.push(&merge.table);
            }
        }
        // A statement whose created object is the relation it names: its write is a creating one. A
        // CREATE ... AS SELECT's query is read below, as any statement's.
        Statement::CreateTable(create) => create_write(&mut tables, names.last(&create.name)),
        Statement::CreateView(create) => create_write(&mut tables, names.last(&create.name)),
        Statement::CreateVirtualTable { name, .. } => create_write(&mut tables, names.last(name)),
        Statement::CreateIndex(index) => write(&mut tables, names.last(&index.table_name)),
        Statement::AlterTable(alter) => write(&mut tables, names.last(&alter.name)),
        Statement::AlterView(alter) => write(&mut tables, names.last(&alter.name)),
        Statement::Drop {
            object_type,
            names: dropped,
            table,
            ..
        } => {
            if matches!(
                object_type,
                ObjectType::Table | ObjectType::View | ObjectType::MaterializedView
            ) {
                for name in dropped {
                    write(&mut tables, names.last(name));
                }
            }
            if let Some(name) = table {
                write(&mut tables, names.last(name));
            }
        }
        Statement::Truncate(truncate) => {
            for target in &truncate.table_names {
                write(&mut tables, names.last(&target.name));
            }
        }
        Statement::RenameTable(renames) => {
            for rename in renames {
                write(&mut tables, names.last(&rename.old_name));
                write(&mut tables, names.last(&rename.new_name));
            }
        }
        // An address the statement copies from or to is not read: only the table.
        Statement::Copy { source, to, .. } => {
            if let CopySource::Table { table_name, .. } = source {
                if let Some(t) = names.last(table_name) {
                    tables.refs.insert(Ref {
                        write: !*to,
                        creates: false,
                        to: t,
                    });
                }
            }
        }
        Statement::CopyIntoSnowflake {
            kind,
            into,
            from_obj,
            ..
        } => match kind {
            CopyIntoSnowflakeKind::Table => write(&mut tables, names.last(into)),
            CopyIntoSnowflakeKind::Location => {
                if let Some(t) = from_obj.as_ref().and_then(|n| names.last(n)) {
                    tables.refs.insert(Ref {
                        write: false,
                        creates: false,
                        to: t,
                    });
                }
            }
        },
        Statement::CreateTrigger(trigger) => {
            let mut body = trigger
                .statements
                .as_ref()
                .map(|s| body_refs(s.statements(), names))
                .unwrap_or_default();
            if let Some(condition) = &trigger.condition {
                body.extend(reads(names, condition, Vec::new()));
            }
            return Some(routine(
                Kind::Trigger,
                names.own(&trigger.name),
                names.last(&trigger.table_name),
                body,
            ));
        }
        Statement::CreateFunction(function) => {
            let body = function
                .function_body
                .as_ref()
                .map(|b| function_refs(b, names))
                .unwrap_or_default();
            return Some(routine(
                Kind::Function,
                names.own(&function.name),
                None,
                body,
            ));
        }
        Statement::CreateProcedure { name, body, .. } => {
            let statements = match body {
                CreateProcedureBody::As(statements) => statements.statements(),
                CreateProcedureBody::BeginAtomic(block) => &block.statements,
            };
            return Some(routine(
                Kind::Procedure,
                names.own(name),
                None,
                body_refs(statements, names),
            ));
        }
        _ => return None,
    }
    tables.refs.extend(reads(names, statement, skip));
    Some(tables)
}

/// A statement's answer when all it does is create code that runs in the store.
fn routine(kind: Kind, name: Option<String>, on: Option<To>, refs: BTreeSet<Ref>) -> Tables {
    Tables {
        refs: BTreeSet::new(),
        routines: vec![Routine {
            kind,
            name: name.unwrap_or_default(),
            on,
            refs,
        }],
    }
}

/// Every statement of a body, at any depth: one in a nested `BEGIN ... END`, an `IF` or a loop too.
struct BodyStatements<'a, 'n> {
    names: &'n Names<'a>,
    out: BTreeSet<Ref>,
}

impl Visitor for BodyStatements<'_, '_> {
    type Break = ();

    fn pre_visit_statement(&mut self, statement: &Statement) -> ControlFlow<()> {
        if let Some(tables) = tables_of(statement, self.names) {
            self.out.extend(tables.refs);
        }
        ControlFlow::Continue(())
    }
}

/// The tables the statements of a body read and write, at any depth.
fn body_refs(statements: &[Statement], names: &Names) -> BTreeSet<Ref> {
    let mut visitor = BodyStatements {
        names,
        out: BTreeSet::new(),
    };
    for statement in statements {
        let _ = statement.visit(&mut visitor);
    }
    visitor.out
}

/// The tables a function's body reads and writes: its statements, its query or expression, or the
/// SQL of a body given as a string.
fn function_refs(body: &CreateFunctionBody, names: &Names) -> BTreeSet<Ref> {
    match body {
        CreateFunctionBody::AsBeforeOptions { body, .. }
        | CreateFunctionBody::AsAfterOptions(body)
        | CreateFunctionBody::Return(body)
        | CreateFunctionBody::AsReturnExpr(body) => match body {
            Expr::Value(value) => value
                .clone()
                .into_string()
                .map(|text| text_refs(&text, names))
                .unwrap_or_default(),
            _ => reads(names, body, Vec::new()),
        },
        CreateFunctionBody::AsBeginEnd(block) | CreateFunctionBody::BeginAtomic(block) => {
            body_refs(&block.statements, names)
        }
        CreateFunctionBody::AsReturnSelect(select) => reads(names, select, Vec::new()),
    }
}

/// The tables of a body given as a string, read as a text of its own: none unless every statement
/// in it is read, since a body in another language (PL/pgSQL, JavaScript) may hold a line that
/// parses as SQL by chance.
fn text_refs(text: &str, names: &Names) -> BTreeSet<Ref> {
    let dialects = dialects();
    let mut refs = BTreeSet::new();
    let (pieces, _, text) = split(text, None);
    for piece in pieces {
        match agreed(&text[piece.start..piece.end], names, &dialects) {
            Some((tables, _, _, _, _)) => refs.extend(tables.refs),
            None => return BTreeSet::new(),
        }
    }
    refs
}

fn write(tables: &mut Tables, to: Option<To>) {
    if let Some(to) = to {
        tables.refs.insert(Ref {
            write: true,
            creates: false,
            to,
        });
    }
}

/// A write that creates the relation `to` names.
fn create_write(tables: &mut Tables, to: Option<To>) {
    if let Some(to) = to {
        tables.refs.insert(Ref {
            write: true,
            creates: true,
            to,
        });
    }
}

fn reads<V: Visit>(names: &Names, node: &V, skip: Vec<*const TableFactor>) -> BTreeSet<Ref> {
    let mut visitor = Reads {
        names,
        skip,
        ctes: Vec::new(),
        out: BTreeSet::new(),
    };
    let _ = node.visit(&mut visitor);
    visitor.out
}

/// What one statement states about a table's shape, from its parsed structure alone: a `CREATE
/// TABLE` with a column list (none with `AS SELECT`, `LIKE` or `CLONE`, whose columns come from
/// elsewhere), or an `ALTER TABLE` that adds a column or a foreign key or reshapes the table. None for
/// every other statement, and for one that leaves a name it holds unstated (the hole).
fn shape_of(statement: &Statement, names: &Names) -> Option<Shape> {
    match statement {
        Statement::CreateTable(create) => {
            if create.columns.is_empty()
                || create.query.is_some()
                || create.like.is_some()
                || create.clone.is_some()
            {
                return None;
            }
            let mut shape = Shape {
                op: ShapeOp::Create,
                table: names.table(&create.name)?,
                columns: Vec::new(),
                foreign_keys: Vec::new(),
                reshapes: false,
            };
            for def in &create.columns {
                add_column(&mut shape, def, names)?;
            }
            for constraint in &create.constraints {
                // A primary key over a column the list lacks marks nothing: the table holds no such column.
                add_constraint(&mut shape, constraint, names)?;
            }
            Some(shape)
        }
        Statement::AlterTable(alter) => {
            let mut shape = Shape {
                op: ShapeOp::Alter,
                table: names.table(&alter.name)?,
                columns: Vec::new(),
                foreign_keys: Vec::new(),
                reshapes: false,
            };
            for operation in &alter.operations {
                match operation {
                    AlterTableOperation::AddColumn { column_def, .. } => {
                        add_column(&mut shape, column_def, names)?
                    }
                    AlterTableOperation::AddConstraint { constraint, .. } => {
                        // A primary key over columns this statement does not add changes columns
                        // stated elsewhere.
                        if !add_constraint(&mut shape, constraint, names)? {
                            shape.reshapes = true;
                        }
                    }
                    AlterTableOperation::DropColumn { .. }
                    | AlterTableOperation::DropConstraint { .. }
                    | AlterTableOperation::DropPrimaryKey { .. }
                    | AlterTableOperation::DropForeignKey { .. }
                    | AlterTableOperation::RenameColumn { .. }
                    | AlterTableOperation::RenameConstraint { .. }
                    | AlterTableOperation::RenameTable { .. }
                    | AlterTableOperation::ChangeColumn { .. }
                    | AlterTableOperation::ModifyColumn { .. } => shape.reshapes = true,
                    AlterTableOperation::AlterColumn { op, .. } => {
                        if matches!(
                            op,
                            AlterColumnOperation::SetNotNull
                                | AlterColumnOperation::DropNotNull
                                | AlterColumnOperation::SetDataType { .. }
                        ) {
                            shape.reshapes = true;
                        }
                    }
                    _ => {}
                }
            }
            (!shape.columns.is_empty() || !shape.foreign_keys.is_empty() || shape.reshapes)
                .then_some(shape)
        }
        _ => None,
    }
}

/// Adds a column definition to a shape, with the foreign key a `REFERENCES` on it gives. None when
/// a name or the type holds the hole.
fn add_column(shape: &mut Shape, def: &ColumnDef, names: &Names) -> Option<()> {
    let name = names.column(&def.name)?;
    let mut column = Column {
        name: name.clone(),
        data_type: names.stated(def.data_type.to_string())?,
        notnull: false,
        primary: false,
    };
    for option in &def.options {
        match &option.option {
            ColumnOption::NotNull => column.notnull = true,
            ColumnOption::PrimaryKey(_) => column.primary = true,
            ColumnOption::ForeignKey(key) => {
                let key = foreign_key(key, Some(&name), names)?;
                shape.foreign_keys.push(key);
            }
            _ => {}
        }
    }
    shape.columns.push(column);
    Some(())
}

/// Adds a table-level constraint to a shape: a foreign key, or a primary key that marks the shape's
/// columns it names. Some(false) when a primary key names a column the shape does not hold, or a
/// part that is not a column; None when a name holds the hole.
fn add_constraint(shape: &mut Shape, constraint: &TableConstraint, names: &Names) -> Option<bool> {
    match constraint {
        TableConstraint::ForeignKey(key) => {
            let key = foreign_key(key, None, names)?;
            shape.foreign_keys.push(key);
            Some(true)
        }
        TableConstraint::PrimaryKey(key) => {
            let mut all = true;
            for part in &key.columns {
                let found = match &part.column.expr {
                    Expr::Identifier(ident) => {
                        let name = names.column(ident)?;
                        shape
                            .columns
                            .iter_mut()
                            .find(|c| c.name == name)
                            .map(|c| c.primary = true)
                            .is_some()
                    }
                    _ => false,
                };
                all &= found;
            }
            Some(all)
        }
        _ => Some(true),
    }
}

/// A foreign key as a shape gives it; a column-level one has the column it is written on as its own.
fn foreign_key(key: &ForeignKeyConstraint, own: Option<&str>, names: &Names) -> Option<ForeignKey> {
    let mut columns = key
        .columns
        .iter()
        .map(|c| names.column(c))
        .collect::<Option<Vec<_>>>()?;
    if columns.is_empty() {
        columns.extend(own.map(str::to_string));
    }
    let referred = key
        .referred_columns
        .iter()
        .map(|c| names.column(c))
        .collect::<Option<Vec<_>>>()?;
    Some(ForeignKey {
        columns,
        table: names.table(&key.foreign_table)?,
        referred,
    })
}

/// The dialects tried on a statement: the general one first, then every other the crate has.
fn dialects() -> Vec<Box<dyn Dialect>> {
    sqlparser::test_utils::all_dialects().dialects
}

/// Whether a parsed statement is complete, by its shape alone: a string of code that parses as one
/// of the incomplete shapes may be a label ("Delete row", "Create table manually", "Copy name to
/// clipboard"). Incomplete are a DELETE with no FROM keyword and no WHERE, a CREATE TABLE with no
/// column list (no parenthesis in its text), no query, no LIKE and no CLONE, and a COPY to or from
/// a file whose name is not quoted. `tokens` are the statement's, by the general dialect's
/// tokenizer, since the parsed COPY target no longer says whether its file name was quoted.
fn complete(statement: &Statement, tokens: &[&Token]) -> bool {
    match statement {
        Statement::Delete(delete) => {
            matches!(delete.from, FromTable::WithFromKeyword(_)) || delete.selection.is_some()
        }
        Statement::CreateTable(create) => {
            !create.columns.is_empty()
                || !create.constraints.is_empty()
                || create.query.is_some()
                || create.like.is_some()
                || create.clone.is_some()
                || tokens.contains(&&Token::LParen)
        }
        Statement::Copy {
            target: CopyTarget::File { .. },
            ..
        } => !matches!(copy_target(tokens), Some(Token::Word(w)) if w.quote_style.is_none()),
        _ => true,
    }
}

/// The token a COPY statement names its file, STDIN, STDOUT or PROGRAM with: the one after its first
/// `FROM` or `TO` outside parentheses (a column list or a query).
fn copy_target<'a>(tokens: &[&'a Token]) -> Option<&'a Token> {
    let mut parens = 0usize;
    for (i, token) in tokens.iter().enumerate() {
        match token {
            Token::LParen => parens += 1,
            Token::RParen => parens = parens.saturating_sub(1),
            _ if parens == 0 && is_word(Some(token), &[Keyword::FROM, Keyword::TO]) => {
                return tokens.get(i + 1).copied();
            }
            _ => {}
        }
    }
    None
}

/// One statement's tables when every dialect that parses it agrees, with how many parsed it, whether
/// the general one (the first) did, whether it is complete (false when every dialect that parses it
/// gives one of the incomplete shapes), and the table's shape it states when every dialect that parses
/// it gives the same one. None when none parses it or two disagree on its tables.
fn agreed(
    text: &str,
    names: &Names,
    dialects: &[Box<dyn Dialect>],
) -> Option<(Tables, usize, bool, bool, Option<Shape>)> {
    let tokens = Tokenizer::new(&GenericDialect {}, text)
        .tokenize()
        .unwrap_or_default();
    let tokens: Vec<&Token> = tokens
        .iter()
        .filter(|t| !matches!(t, Token::Whitespace(_) | Token::EOF))
        .collect();
    let mut answer: Option<Tables> = None;
    let mut shape: Option<Option<Shape>> = None;
    let mut shapes_agree = true;
    let mut parsed = 0;
    let mut general = false;
    let mut whole = false;
    for (i, dialect) in dialects.iter().enumerate() {
        let Ok(statements) = Parser::parse_sql(dialect.as_ref(), text) else {
            continue;
        };
        if statements.len() != 1 {
            continue;
        }
        let tables = tables_of(&statements[0], names).unwrap_or_default();
        match &answer {
            None => answer = Some(tables),
            Some(known) if *known == tables => {}
            Some(_) => return None,
        }
        let stated = shape_of(&statements[0], names);
        match &shape {
            None => shape = Some(stated),
            Some(known) if *known == stated => {}
            Some(_) => shapes_agree = false,
        }
        parsed += 1;
        general |= i == 0;
        whole |= complete(&statements[0], &tokens);
    }
    let shape = shape.flatten().filter(|_| shapes_agree);
    answer.map(|t| (t, parsed, general, whole, shape))
}

/// One statement of a text: the bytes the dialects parse, from `start` to `end` (with the `;` that
/// ends it), the end of its last token before that `;` (`text_end`), and its first and last line.
struct Piece {
    start: usize,
    end: usize,
    text_end: usize,
    line: u64,
    end_line: u64,
}

fn word(token: &Token) -> Option<Keyword> {
    match token {
        Token::Word(w) if w.quote_style.is_none() => Some(w.keyword),
        _ => None,
    }
}

/// Byte offsets of each line's start.
fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            starts.push(i + 1);
        }
    }
    starts
}

/// Turns the tokenizer's lines and columns, which count characters, into byte offsets. It goes on
/// from the last place asked for, so the places of a line asked for in order take one walk of it.
struct ByteOffsets<'a> {
    text: &'a str,
    starts: Vec<usize>,
    line: u64,
    column: u64,
    byte: usize,
}

impl<'a> ByteOffsets<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            starts: line_starts(text),
            line: 1,
            column: 1,
            byte: 0,
        }
    }

    fn at(&mut self, place: Location) -> usize {
        if place.line != self.line || place.column < self.column {
            let Some(&start) = self.starts.get((place.line as usize).saturating_sub(1)) else {
                return self.text.len();
            };
            (self.line, self.column, self.byte) = (place.line, 1, start);
        }
        let ahead = place.column.saturating_sub(self.column) as usize;
        let walked: usize = self.text[self.byte..]
            .chars()
            .take(ahead)
            .map(char::len_utf8)
            .sum();
        self.byte += walked;
        self.column = self.column.max(place.column);
        self.byte
    }
}

/// The words after `BEGIN` that start a transaction, not a block.
const TRANSACTION_WORDS: [Keyword; 3] = [Keyword::TRAN, Keyword::TRANSACTION, Keyword::WORK];

/// Whether the `BEGIN` before `i` starts a transaction, not a block: `BEGIN TRANSACTION`, or SQL
/// Server's `BEGIN DISTRIBUTED TRANSACTION`.
fn begins_transaction(tokens: &[&TokenWithSpan], i: usize) -> bool {
    let at = |j: usize| tokens.get(j).map(|t| &t.token);
    is_word(at(i), &TRANSACTION_WORDS)
        || (is_text(at(i), &["DISTRIBUTED"])
            && is_word(at(i + 1), &[Keyword::TRAN, Keyword::TRANSACTION]))
}

/// The words after `END` that close a block opened by no `BEGIN` or `CASE` (`END IF`, `END LOOP`):
/// the splitter counts no opener for them, as `IF` and `WHILE` open no block in every dialect.
const UNCOUNTED_BLOCKS: [&str; 5] = ["IF", "WHILE", "LOOP", "REPEAT", "FOR"];

fn is_word(token: Option<&Token>, words: &[Keyword]) -> bool {
    token.and_then(word).is_some_and(|k| words.contains(&k))
}

/// Whether the `END` at `i` closes a block the splitter did not count: `END IF ;` or `END LOOP
/// label ;`. An `END` that a statement such as T-SQL's `IF` follows with no `;` between is not one.
fn closes_uncounted(tokens: &[&TokenWithSpan], i: usize) -> bool {
    let at = |j: usize| tokens.get(j).map(|t| &t.token);
    let ends = |j: usize| matches!(at(j), None | Some(Token::SemiColon));
    let closer = matches!(at(i + 1), Some(Token::Word(w)) if w.quote_style.is_none() && UNCOUNTED_BLOCKS.iter().any(|b| w.value.eq_ignore_ascii_case(b)));
    closer && (ends(i + 2) || (matches!(at(i + 2), Some(Token::Word(_))) && ends(i + 3)))
}

/// The words after an `IS` or `AS` in a routine's head that start no declaration: a body of one
/// statement (SQL Server's `AS SELECT ...`), a body in another language, `EXECUTE AS`'s principal,
/// and an `IS NULL` test.
const NO_DECLARATION: [&str; 31] = [
    "CREATE",
    "ALTER",
    "DROP",
    "GRANT",
    "REVOKE",
    "SELECT",
    "INSERT",
    "UPDATE",
    "DELETE",
    "MERGE",
    "WITH",
    "VALUES",
    "TABLE",
    "RETURN",
    "RETURNS",
    "SET",
    "EXEC",
    "EXECUTE",
    "IF",
    "WHILE",
    "DECLARE",
    "TRUNCATE",
    "CALL",
    "PRINT",
    "RAISERROR",
    "THROW",
    "LANGUAGE",
    "EXTERNAL",
    "CALLER",
    "OWNER",
    "NOT",
];

/// Whether the `IS` or `AS` before `i` opens a declaration section, as Oracle's PL/SQL writes a
/// function or a procedure (`IS v NUMBER; BEGIN ... END;`): a name and a type, two words that start
/// no statement, as `ROLLBACK TRANSACTION` does. A trigger has none: Oracle's opens with `DECLARE`. Its `;` ends no statement; the `BEGIN` after it continues the same block.
fn opens_declarations(tokens: &[&TokenWithSpan], i: usize) -> bool {
    let at = |j: usize| tokens.get(j).map(|t| &t.token);
    let named = matches!(at(i), Some(Token::Word(w)) if w.quote_style.is_none() && w.keyword != Keyword::BEGIN && w.keyword != Keyword::NULL);
    let transaction =
        is_text(at(i), &["COMMIT", "ROLLBACK", "SAVE"]) && is_word(at(i + 1), &TRANSACTION_WORDS);
    named
        && !transaction
        && !is_text(at(i), &NO_DECLARATION)
        && matches!(at(i + 1), Some(Token::Word(_)))
}

/// Whether the token at `i` is a line of its own that separates statements: Oracle's `/` or SQL
/// Server's `GO`.
fn separates(tokens: &[&TokenWithSpan], i: usize) -> bool {
    let t = tokens[i];
    let alone = (i == 0 || tokens[i - 1].span.end.line < t.span.start.line)
        && tokens
            .get(i + 1)
            .is_none_or(|n| n.span.start.line > t.span.end.line);
    alone && (t.token == Token::Div || is_text(Some(&t.token), &["GO"]))
}

/// Writes spaces over the data of a `COPY ... FROM STDIN` that starts and ends at `data` in `text`,
/// its line ends kept: a statement that starts on the COPY's line and goes on after the data holds
/// the data in its text.
fn blank_data(text: &mut Cow<'_, str>, data: Range<usize>) {
    let blank: String = text[data.clone()]
        .bytes()
        .map(|b| match b {
            b'\n' | b'\r' => char::from(b),
            _ => ' ',
        })
        .collect();
    text.to_mut().replace_range(data, &blank);
}

/// The command of MySQL's client that names what ends each statement after it.
const DELIMITER: &str = "DELIMITER";

/// A text as MySQL's client reads its `DELIMITER` commands.
struct Delimited {
    /// The text with each command blanked, and each delimiter it names written as a `;` and spaces,
    /// so no offset moves.
    text: String,
    /// Where those delimiters are.
    ends: HashSet<usize>,
    /// The parts of the text a delimiter other than `;` holds in, in order.
    parts: Vec<Range<usize>>,
}

impl Delimited {
    fn holds(&self, at: usize) -> bool {
        let i = self.parts.partition_point(|part| part.end <= at);
        self.parts.get(i).is_some_and(|part| part.contains(&at))
    }
}

/// The delimiter the line `line` sets, when it is a `DELIMITER` command: its first word.
fn delimiter_command(line: &str) -> Option<&str> {
    let line = line.trim_start();
    let word = line.get(..DELIMITER.len())?;
    let rest = &line[DELIMITER.len()..];
    if !word.eq_ignore_ascii_case(DELIMITER) || !rest.starts_with([' ', '\t']) {
        return None;
    }
    rest.split_whitespace()
        .next()
        .filter(|d| d.is_ascii() && !d.contains(['\\', '\'', '"', '`']))
}

/// Where the string, quoted name or comment that starts at `at` ends, as MySQL writes them; None
/// when none starts there. The flag says whether it is part of a statement, as a comment is not.
fn mysql_quoted(bytes: &[u8], at: usize) -> Option<(usize, bool)> {
    let find = |from: usize, end: &[u8]| {
        bytes[from..]
            .windows(end.len())
            .position(|w| w == end)
            .map_or(bytes.len(), |i| from + i + end.len())
    };
    let rest = &bytes[at..];
    match rest[0] {
        quote @ (b'\'' | b'"' | b'`') => {
            let mut i = at + 1;
            while i < bytes.len() && bytes[i] != quote {
                i += 1 + usize::from(bytes[i] == b'\\' && quote != b'`');
            }
            Some(((i + 1).min(bytes.len()), true))
        }
        b'#' => Some((find(at, b"\n"), false)),
        b'-' if rest.starts_with(b"--") && rest.get(2).is_none_or(u8::is_ascii_whitespace) => {
            Some((find(at, b"\n"), false))
        }
        b'/' if rest.starts_with(b"/*") => Some((find(at + 2, b"*/"), false)),
        _ => None,
    }
}

/// `text` as MySQL's client reads its `DELIMITER` commands, each a line of its own where no
/// statement is open; None for a text with none.
fn delimited(text: &str) -> Option<Delimited> {
    if !text.lines().any(|line| delimiter_command(line).is_some()) {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = bytes.to_vec();
    let mut ends = HashSet::new();
    let mut parts: Vec<Range<usize>> = Vec::new();
    let mut found = false;
    let mut delimiter = ";";
    // Where the part `delimiter` holds in starts, whether a statement is open, and whether a line starts.
    let mut from = 0;
    let mut open = false;
    let mut line_start = true;
    let mut i = 0;
    while i < bytes.len() {
        if line_start && !open {
            let end = text[i..].find('\n').map_or(text.len(), |n| i + n);
            if let Some(next) = delimiter_command(&text[i..end]) {
                if delimiter != ";" {
                    parts.push(from..i);
                }
                found = true;
                delimiter = next;
                for b in out[i..end].iter_mut().filter(|b| **b != b'\r') {
                    *b = b' ';
                }
                (from, i) = (end, end);
                continue;
            }
        }
        line_start = bytes[i] == b'\n';
        if bytes[i..].starts_with(delimiter.as_bytes()) {
            if delimiter != ";" {
                out[i..i + delimiter.len()].fill(b' ');
                out[i] = b';';
                ends.insert(i);
            }
            open = false;
            i += delimiter.len();
        } else if let Some((end, quoted)) = mysql_quoted(bytes, i) {
            open |= quoted;
            line_start = bytes[end - 1] == b'\n';
            i = end;
        } else {
            open |= !bytes[i].is_ascii_whitespace();
            i += 1;
            while !text.is_char_boundary(i) {
                i += 1;
            }
        }
    }
    if delimiter != ";" {
        parts.push(from..text.len());
    }
    found.then(|| Delimited {
        text: String::from_utf8(out).expect("whole characters are written over"),
        ends,
        parts,
    })
}

/// The text's statements, split at each `;` that ends one and at each separator line, whether
/// the text is separated by such lines, `separated` when the caller gives it, else from the text,
/// and the text the statements are read from, with each COPY's data and `DELIMITER` command blanked and no offset
/// moved.
fn split(text: &str, separated: Option<bool>) -> (Vec<Piece>, bool, Cow<'_, str>) {
    let Some(delimited) = delimited(text) else {
        return split_by(text, separated, None);
    };
    let (pieces, separated, read) = split_by(&delimited.text, separated, Some(&delimited));
    (pieces, separated, Cow::Owned(read.into_owned()))
}

/// `split`, `delimited` saying which delimiters MySQL's client reads in the text, when it has any.
fn split_by<'a>(
    text: &'a str,
    separated: Option<bool>,
    delimited: Option<&Delimited>,
) -> (Vec<Piece>, bool, Cow<'a, str>) {
    let dialect = GenericDialect {};
    let tokens: Vec<TokenWithSpan> = match Tokenizer::new(&dialect, text).tokenize_with_location() {
        Ok(tokens) => tokens,
        Err(_) => {
            let line = text.lines().position(|l| !l.trim().is_empty()).unwrap_or(0) as u64 + 1;
            return (
                vec![Piece {
                    start: 0,
                    end: text.len(),
                    text_end: text.len(),
                    line,
                    end_line: text.lines().count().max(1) as u64,
                }],
                separated.unwrap_or(false),
                Cow::Borrowed(text),
            );
        }
    };
    let mut offsets = ByteOffsets::new(text);
    let mut read = Cow::Borrowed(text);
    // The tokenizer gives a COPY's data before the `;` and the rest of its line, which stand before
    // it in the text. The data is no part of a statement, and the tokens left are in the text's order.
    for data in tokens
        .iter()
        .filter(|t| matches!(t.token, Token::CopyData { .. }))
    {
        let start = offsets.at(data.span.start);
        blank_data(&mut read, start..offsets.at(data.span.end));
    }
    let tokens: Vec<&TokenWithSpan> = tokens
        .iter()
        .filter(|t| {
            !matches!(
                t.token,
                Token::Whitespace(_) | Token::EOF | Token::CopyData { .. }
            )
        })
        .collect();
    let plain: Vec<&Token> = tokens.iter().map(|t| &t.token).collect();
    // A text with separator lines runs each piece of code that runs in the store to the next one, as
    // SQL*Plus and SQL Server's tools read it: its body's `;` end nothing. A statement cut out of
    // such a text has no separator line left, so its caller says how the whole text reads.
    let separated = separated.unwrap_or_else(|| (0..tokens.len()).any(|i| separates(&tokens, i)));
    let mut pieces = Vec::new();
    let mut current: Option<Piece> = None;
    // Inside code that runs in the store: whether its body has begun, how many blocks are open, how
    // many parentheses, and whether a declaration section waits for its `BEGIN`.
    let mut routine: Option<Kind> = None;
    let mut body = false;
    let mut depth = 0usize;
    let mut parens = 0usize;
    let mut declaring = false;
    for (i, t) in tokens.iter().enumerate() {
        let at = offsets.at(t.span.start);
        let to = offsets.at(t.span.end);
        let separator = separates(&tokens, i);
        // A delimiter that MySQL's client reads ends a statement whatever holds it, and code that runs
        // in the store runs to it, as to a separator line.
        let delimiter = delimited.is_some_and(|d| d.ends.contains(&at));
        let whole = separated || delimited.is_some_and(|d| d.holds(at));
        let ends = routine.is_none() || (!whole && (!body || depth == 0));
        if separator || delimiter || (t.token == Token::SemiColon && ends) {
            if let Some(mut piece) = current.take() {
                if !separator {
                    piece.end = to;
                    piece.end_line = t.span.end.line;
                }
                pieces.push(piece);
            }
            routine = None;
            body = false;
            depth = 0;
            parens = 0;
            declaring = false;
            continue;
        }
        // The head alone says whether a statement is code that runs in the store: a table or a
        // column named like a routine's kind makes no routine.
        if current.is_none() {
            routine = head_at(&plain[i..]).map(|(kind, _)| kind);
        }
        let piece = current.get_or_insert(Piece {
            start: at,
            end: to,
            text_end: to,
            line: t.span.start.line,
            end_line: t.span.end.line,
        });
        piece.end = to;
        piece.text_end = to;
        piece.end_line = t.span.end.line;
        match t.token {
            Token::LParen => parens += 1,
            Token::RParen => parens = parens.saturating_sub(1),
            _ => {}
        }
        let Some(k) = word(&t.token) else { continue };
        if let Some(kind) = routine {
            let after_end = i > 0 && is_word(Some(&tokens[i - 1].token), &[Keyword::END]);
            match k {
                Keyword::BEGIN if !begins_transaction(&tokens, i + 1) => {
                    body = true;
                    if declaring {
                        declaring = false;
                    } else {
                        depth += 1;
                    }
                }
                Keyword::IS | Keyword::AS
                    if !body
                        && parens == 0
                        && kind != Kind::Trigger
                        && opens_declarations(&tokens, i + 1) =>
                {
                    body = true;
                    depth = 1;
                    declaring = true;
                }
                // `END CASE` closes a CASE statement; its CASE opens nothing.
                Keyword::CASE if !after_end => depth += 1,
                Keyword::END if !closes_uncounted(&tokens, i) => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
    }
    if let Some(piece) = current.take() {
        pieces.push(piece);
    }
    (pieces, separated, read)
}

/// The words that may stand between `CREATE` and the kind of code a statement creates, as the
/// dialects write them: `OR REPLACE`, `OR ALTER`, `TEMP`, `TEMPORARY`, Oracle's `EDITIONABLE` and
/// `NONEDITIONABLE`, PostgreSQL's `CONSTRAINT` of a trigger. MySQL's `DEFINER = user` is read apart.
const HEAD_MODIFIERS: [&str; 8] = [
    "CONSTRAINT",
    "OR",
    "REPLACE",
    "ALTER",
    "TEMP",
    "TEMPORARY",
    "EDITIONABLE",
    "NONEDITIONABLE",
];

/// Whether a token is an unquoted word written as one of `words`, in any letter case.
fn is_text(token: Option<&Token>, words: &[&str]) -> bool {
    matches!(token, Some(Token::Word(w)) if w.quote_style.is_none() && words.iter().any(|x| w.value.eq_ignore_ascii_case(x)))
}

fn kind_of(token: &Token) -> Option<Kind> {
    match word(token)? {
        Keyword::TRIGGER => Some(Kind::Trigger),
        Keyword::FUNCTION => Some(Kind::Function),
        // SQL Server's `PROC` is its short form of `PROCEDURE`.
        Keyword::PROCEDURE | Keyword::PROC => Some(Kind::Procedure),
        _ => None,
    }
}

/// Where a `DEFINER = user` clause that starts at `i` ends: the user is a word or a string, with
/// `@` and a host after it, or `CURRENT_USER` with or without `()`.
fn definer_end(tokens: &[&Token], i: usize) -> Option<usize> {
    let value = |j: usize| {
        matches!(
            tokens.get(j),
            Some(Token::Word(_) | Token::SingleQuotedString(_) | Token::DoubleQuotedString(_))
        )
    };
    if tokens.get(i + 1) != Some(&&Token::Eq) || !value(i + 2) {
        return None;
    }
    let mut end = i + 3;
    if tokens.get(end) == Some(&&Token::AtSign) && value(end + 1) {
        end += 2;
    }
    if tokens.get(end) == Some(&&Token::LParen) && tokens.get(end + 1) == Some(&&Token::RParen) {
        end += 2;
    }
    Some(end)
}

/// The kind of code a statement's head says it creates, and where its name starts: `CREATE`, the
/// words a dialect puts before the kind, the kind, and `IF NOT EXISTS`.
fn head_at(tokens: &[&Token]) -> Option<(Kind, usize)> {
    if tokens.first().and_then(|t| word(t)) != Some(Keyword::CREATE) {
        return None;
    }
    let mut i = 1;
    let kind = loop {
        let token = *tokens.get(i)?;
        if let Some(kind) = kind_of(token) {
            break kind;
        }
        if is_text(Some(token), &["DEFINER"]) {
            i = definer_end(tokens, i)?;
        } else if is_text(Some(token), &HEAD_MODIFIERS) {
            i += 1;
        } else {
            return None;
        }
    };
    i += 1;
    let at = |j: usize| tokens.get(j).copied();
    if is_word(at(i), &[Keyword::IF])
        && is_word(at(i + 1), &[Keyword::NOT])
        && is_word(at(i + 2), &[Keyword::EXISTS])
    {
        i += 3;
    }
    Some((kind, i))
}

/// The last part of the name that starts at `i`, as written: parts are words, quoted or not, or a
/// word in `[ ]`, joined by `.`; and where the name ends.
fn head_name(tokens: &[&Token], mut i: usize) -> Option<(String, usize)> {
    loop {
        let part = match (tokens.get(i), tokens.get(i + 1), tokens.get(i + 2)) {
            (Some(Token::Word(w)), _, _) => {
                i += 1;
                w.value.clone()
            }
            (Some(Token::LBracket), Some(Token::Word(w)), Some(Token::RBracket)) => {
                i += 3;
                w.value.clone()
            }
            _ => return None,
        };
        if tokens.get(i) == Some(&&Token::Period) {
            i += 1;
        } else {
            return Some((part, i));
        }
    }
}

/// A statement that creates a procedure as the parser wants one: with the `;` after the last
/// statement of its body, which may be left out, and without the parameters and options SQL Server
/// writes between its name and its body's `AS`, which the parser reads only in part (it wants the
/// parameters in parentheses) and which name no table. SQL Server's parameters start with `@`, and
/// no other dialect writes `WITH` there. None for any other statement.
fn plain_procedure(text: &str) -> Option<String> {
    let tokens = Tokenizer::new(&GenericDialect {}, text)
        .tokenize_with_location()
        .ok()?;
    let tokens: Vec<&TokenWithSpan> = tokens
        .iter()
        .filter(|t| !matches!(t.token, Token::Whitespace(_) | Token::EOF))
        .collect();
    let plain: Vec<&Token> = tokens.iter().map(|t| &t.token).collect();
    let (Kind::Procedure, name) = head_at(&plain)? else {
        return None;
    };
    let (_, from) = head_name(&plain, name)?;
    let parameter = |i: usize| matches!(plain.get(i), Some(Token::Word(w)) if w.quote_style.is_none() && w.value.starts_with('@'));
    let bracketed = plain.get(from) == Some(&&Token::LParen) && parameter(from + 1);
    let closed = plain.last() == Some(&&Token::SemiColon);
    // On a line of its own, as the text may end in a comment.
    let end = if closed { "" } else { "\n;" };
    if !bracketed && !parameter(from) && !is_word(plain.get(from).copied(), &[Keyword::WITH]) {
        return (!closed).then(|| format!("{text}{end}"));
    }
    let mut parens = 0usize;
    let body = (from..plain.len()).find(|&i| {
        match plain[i] {
            Token::LParen => parens += 1,
            Token::RParen => parens = parens.saturating_sub(1),
            _ => {}
        }
        // `@a AS INT` declares a parameter, and `EXECUTE AS OWNER` is an option.
        parens == 0
            && is_word(Some(plain[i]), &[Keyword::AS])
            && !parameter(i - 1)
            && !is_word(Some(plain[i - 1]), &[Keyword::EXECUTE, Keyword::EXEC])
    })?;
    let mut offsets = ByteOffsets::new(text);
    let from = offsets.at(tokens[from].span.start);
    let body = offsets.at(tokens[body].span.start);
    Some(format!("{} {}{end}", &text[..from], &text[body..]))
}

/// The code that runs in the store a statement creates, from its head alone: its kind and name, no
/// table. None for a statement whose head creates no such code, and for a name holding the hole.
fn head(text: &str, names: &Names) -> Option<Routine> {
    let tokens = Tokenizer::new(&GenericDialect {}, text).tokenize().ok()?;
    let tokens: Vec<&Token> = tokens
        .iter()
        .filter(|t| !matches!(t, Token::Whitespace(_) | Token::EOF))
        .collect();
    let (kind, at) = head_at(&tokens)?;
    let (name, _) = head_name(&tokens, at)?;
    if !names.hole.is_empty() && name.to_lowercase().contains(names.hole) {
        return None;
    }
    Some(Routine {
        kind,
        name,
        on: None,
        refs: BTreeSet::new(),
    })
}

fn json_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn json_to(out: &mut String, to: &To) {
    match to {
        To::Table(n) => {
            out.push_str("{\"to\":\"table\",\"name\":");
            json_string(out, n);
            out.push('}');
        }
        To::Store => out.push_str("{\"to\":\"store\"}"),
    }
}

fn json_refs(out: &mut String, refs: &BTreeSet<Ref>) {
    out.push('[');
    for (i, r) in refs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(if r.write {
            "{\"op\":\"write\","
        } else {
            "{\"op\":\"read\","
        });
        if r.creates {
            out.push_str("\"creates\":true,");
        }
        out.push_str("\"at\":");
        json_to(out, &r.to);
        out.push('}');
    }
    out.push(']');
}

fn json_routine(out: &mut String, routine: &Routine) {
    out.push_str(&format!("{{\"kind\":\"{}\",\"name\":", routine.kind.word()));
    json_string(out, &routine.name);
    out.push_str(",\"on\":");
    match &routine.on {
        Some(on) => json_to(out, on),
        None => out.push_str("null"),
    }
    out.push_str(",\"refs\":");
    json_refs(out, &routine.refs);
    out.push('}');
}

fn json_names(out: &mut String, names: &[String]) {
    out.push('[');
    for (i, name) in names.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        json_string(out, name);
    }
    out.push(']');
}

/// A shape as JSON: `op` (`create` or `alter`), `table`, `columns` (each `name`, `type`, `notnull`,
/// `primary`), `foreign` (each foreign key's `columns`, `table` and `referred` columns), and for an
/// ALTER, `reshapes`.
fn json_shape(out: &mut String, shape: &Shape) {
    out.push_str(match shape.op {
        ShapeOp::Create => "{\"op\":\"create\",\"table\":",
        ShapeOp::Alter => "{\"op\":\"alter\",\"table\":",
    });
    json_string(out, &shape.table);
    out.push_str(",\"columns\":[");
    for (i, column) in shape.columns.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        json_string(out, &column.name);
        out.push_str(",\"type\":");
        json_string(out, &column.data_type);
        out.push_str(&format!(
            ",\"notnull\":{},\"primary\":{}}}",
            column.notnull, column.primary
        ));
    }
    out.push_str("],\"foreign\":[");
    for (i, key) in shape.foreign_keys.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"columns\":");
        json_names(out, &key.columns);
        out.push_str(",\"table\":");
        json_string(out, &key.table);
        out.push_str(",\"referred\":");
        json_names(out, &key.referred);
        out.push('}');
    }
    out.push(']');
    if shape.op == ShapeOp::Alter {
        out.push_str(&format!(",\"reshapes\":{}", shape.reshapes));
    }
    out.push('}');
}

/// Converts byte offsets of a text to offsets in UTF-16 code units, the unit a JavaScript string
/// counts in, walking the text once when they are given in increasing order.
struct Utf16Offsets<'a> {
    text: &'a str,
    byte: usize,
    unit: usize,
}

impl Utf16Offsets<'_> {
    fn at(&mut self, byte: usize) -> usize {
        if byte < self.byte {
            (self.byte, self.unit) = (0, 0);
        }
        self.unit += self.text[self.byte..byte].encode_utf16().count();
        self.byte = byte;
        self.unit
    }
}

/// The statements of `text` as JSON: each one's first and last line, where its text starts and ends
/// (`from` and `to`, offsets in UTF-16 code units, without the `;` that ends it), whether it was read, how many
/// of the dialects (`of`) parsed it, whether the general one did and whether it is `complete`
/// (false for the shapes a label may take, which a caller reading a string of code drops), its tables, and the code that
/// runs in the store it creates (`routines`: each one's kind, name, table it fires on and tables),
/// and the table's `shape` it states, when it states one the dialects agree on (`json_shape`).
/// A statement not read whose head creates such code has it as `head`, with no tables. Each says
/// whether its text is `separated` by GO or `/` lines: as `separated` says, or worked out from the
/// text when it is `None`.
pub fn analyze(text: &str, hole: &str, separated: Option<bool>) -> String {
    let names = Names { hole };
    let dialects = dialects();
    let mut out = String::from("[");
    let mut first = true;
    let mut offsets = Utf16Offsets {
        text,
        byte: 0,
        unit: 0,
    };
    let (pieces, separated, text) = split(text, separated);
    for piece in pieces {
        let statement = &text[piece.start..piece.end];
        let tables = agreed(statement, &names, &dialects)
            .or_else(|| agreed(&plain_procedure(statement)?, &names, &dialects));
        if !first {
            out.push(',');
        }
        first = false;
        let (from, to) = (offsets.at(piece.start), offsets.at(piece.text_end));
        out.push_str(&format!(
            "{{\"line\":{},\"end\":{},\"from\":{},\"to\":{},\"separated\":{},\"read\":{},\"of\":{}",
            piece.line,
            piece.end_line,
            from,
            to,
            separated,
            tables.is_some(),
            dialects.len()
        ));
        if let Some((t, parsed, general, complete, shape)) = tables {
            out.push_str(&format!(
                ",\"parsed\":{},\"general\":{},\"complete\":{}",
                parsed, general, complete
            ));
            out.push_str(",\"refs\":");
            json_refs(&mut out, &t.refs);
            out.push_str(",\"routines\":[");
            for (i, routine) in t.routines.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                json_routine(&mut out, routine);
            }
            out.push(']');
            if let Some(shape) = &shape {
                out.push_str(",\"shape\":");
                json_shape(&mut out, shape);
            }
        } else if let Some(routine) = head(statement, &names) {
            out.push_str(",\"head\":");
            json_routine(&mut out, &routine);
        }
        out.push('}');
    }
    out.push(']');
    out
}

// The WebAssembly interface: the caller writes the text and the hole marker into memory it got
// from `block_alloc`, calls `analyze_json`, and reads the answer at the pointer it returns: a 4-byte
// little-endian length, then that many bytes of UTF-8 JSON. It frees each block with `block_free`.

#[unsafe(no_mangle)]
pub extern "C" fn block_alloc(len: usize) -> *mut u8 {
    let mut block = Vec::<u8>::with_capacity(len.max(1));
    let ptr = block.as_mut_ptr();
    std::mem::forget(block);
    ptr
}

/// # Safety
/// `ptr` and `len` are a block `block_alloc` returned, or one `analyze_json` returned with its length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn block_free(ptr: *mut u8, len: usize) {
    unsafe { drop(Vec::from_raw_parts(ptr, 0, len.max(1))) };
}

/// # Safety
/// Each pointer and length is a block `block_alloc` returned, holding UTF-8. `separated` is 1 or 0
/// to say whether the text is separated by GO or `/` lines, and any other value to work it out.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn analyze_json(
    text: *const u8,
    text_len: usize,
    hole: *const u8,
    hole_len: usize,
    separated: i32,
) -> *mut u8 {
    let text =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(text, text_len)).unwrap_or("") };
    let hole =
        unsafe { std::str::from_utf8(std::slice::from_raw_parts(hole, hole_len)).unwrap_or("") };
    let separated = match separated {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    };
    let answer = analyze(text, &hole.to_lowercase(), separated);
    let mut block = Vec::with_capacity(answer.len() + 4);
    block.extend_from_slice(&(answer.len() as u32).to_le_bytes());
    block.extend_from_slice(answer.as_bytes());
    let mut block = block.into_boxed_slice();
    let ptr = block.as_mut_ptr();
    std::mem::forget(block);
    ptr
}
