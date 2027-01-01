//! A reader for SCIP index files, the open format rust-analyzer's `scip` command writes
//! (https://github.com/sourcegraph/scip, scip.proto). It
//! decodes only what type-based resolution for Rust reads: each document's path, position encoding
//! and occurrences, and each symbol's kind. Protobuf's wire format is read by hand, so code-graph
//! carries no package for it.
use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

/// One occurrence of a symbol in a document. Lines and characters are 0-based, as SCIP writes them.
#[derive(Clone, Debug, PartialEq)]
pub struct Occurrence {
    pub line: u64,
    pub start: u64,
    pub end_line: u64,
    pub end: u64,
    pub symbol: String,
    pub roles: u64,
}

/// A document of the index: its path from the project's root, its position encoding, and what it holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ScipDocument {
    pub path: String,
    pub encoding: u64,
    pub occurrences: Vec<Occurrence>,
    pub kinds: HashMap<String, u64>,
}

/// SymbolRole.Definition in scip.proto: the occurrence defines the symbol.
pub const ROLE_DEFINITION: u64 = 1;

/// PositionEncoding in scip.proto: a character is a UTF-16 code unit (else, for rust-analyzer, a UTF-8 byte).
pub const ENCODING_UTF16: u64 = 2;

/// SymbolInformation.Kind in scip.proto: an enum's variant.
pub const KIND_ENUM_MEMBER: u64 = 12;

/// SymbolInformation.Kind in scip.proto: a field of a struct, a union or a variant.
pub const KIND_FIELD: u64 = 15;

/// SymbolInformation.Kind in scip.proto that holds a value, as rust-analyzer gives them: Constant,
/// Field and StaticVariable.
pub const VALUE_KINDS: [u64; 3] = [8, KIND_FIELD, 82];

// Field numbers in scip.proto.
const INDEX_DOCUMENTS: u64 = 2;
const DOCUMENT_RELATIVE_PATH: u64 = 1;
const DOCUMENT_OCCURRENCES: u64 = 2;
const DOCUMENT_SYMBOLS: u64 = 3;
const DOCUMENT_POSITION_ENCODING: u64 = 6;
const OCCURRENCE_RANGE: u64 = 1;
const OCCURRENCE_SYMBOL: u64 = 2;
const OCCURRENCE_ROLES: u64 = 3;
const SYMBOL_INFORMATION_SYMBOL: u64 = 1;
const SYMBOL_INFORMATION_KIND: u64 = 5;

// Protobuf's wire types.
const WIRE_VARINT: u64 = 0;
const WIRE_FIXED64: u64 = 1;
const WIRE_BYTES: u64 = 2;
const WIRE_FIXED32: u64 = 5;

/// One field: its number, its varint (0 for bytes), and its bytes (None for a varint).
struct Field<'a> {
    no: u64,
    varint: u64,
    bytes: Option<&'a [u8]>,
}

/// Reads a varint at `at`; returns it and the offset after it.
fn varint(buf: &[u8], at: usize) -> Result<(u64, usize), String> {
    let mut out: u64 = 0;
    let mut shift = 0u32;
    for (i, b) in buf.iter().enumerate().skip(at) {
        if shift < 64 {
            out |= u64::from(b & 0x7f) << shift;
        }
        if b & 0x80 == 0 {
            return Ok((out, i + 1));
        }
        shift += 7;
    }
    Err("scip: a varint runs past the end".to_string())
}

fn fields(buf: &[u8]) -> Result<Vec<Field<'_>>, String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < buf.len() {
        let (key, next) = varint(buf, i)?;
        i = next;
        let no = key / 8;
        match key % 8 {
            WIRE_VARINT => {
                let (value, after) = varint(buf, i)?;
                i = after;
                out.push(Field {
                    no,
                    varint: value,
                    bytes: None,
                });
            }
            WIRE_BYTES => {
                let (length, after) = varint(buf, i)?;
                let end = usize::try_from(length)
                    .ok()
                    .and_then(|length| after.checked_add(length))
                    .filter(|end| *end <= buf.len())
                    .ok_or_else(|| "scip: a field runs past the end".to_string())?;
                out.push(Field {
                    no,
                    varint: 0,
                    bytes: Some(&buf[after..end]),
                });
                i = end;
            }
            WIRE_FIXED64 => i += 8,
            WIRE_FIXED32 => i += 4,
            wire => return Err(format!("scip: unknown wire type {wire}")),
        }
    }
    Ok(out)
}

/// A repeated varint field, packed or not.
fn varints(f: &Field, into: &mut Vec<u64>) -> Result<(), String> {
    let Some(bytes) = f.bytes else {
        into.push(f.varint);
        return Ok(());
    };
    let mut i = 0;
    while i < bytes.len() {
        let (value, next) = varint(bytes, i)?;
        into.push(value);
        i = next;
    }
    Ok(())
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn occurrence(buf: &[u8]) -> Result<Option<Occurrence>, String> {
    let mut range: Vec<u64> = Vec::new();
    let mut symbol = String::new();
    let mut roles = 0;
    for f in fields(buf)? {
        match (f.no, f.bytes) {
            (OCCURRENCE_RANGE, _) => varints(&f, &mut range)?,
            (OCCURRENCE_SYMBOL, Some(bytes)) => symbol = text(bytes),
            (OCCURRENCE_ROLES, _) => roles = f.varint,
            _ => {}
        }
    }
    // A range is [line, start, end] on one line, or [line, start, endLine, end].
    Ok(match range[..] {
        [line, start, end] => Some(Occurrence {
            line,
            start,
            end_line: line,
            end,
            symbol,
            roles,
        }),
        [line, start, end_line, end] => Some(Occurrence {
            line,
            start,
            end_line,
            end,
            symbol,
            roles,
        }),
        _ => None,
    })
}

fn document(buf: &[u8]) -> Result<ScipDocument, String> {
    let mut doc = ScipDocument::default();
    for f in fields(buf)? {
        match (f.no, f.bytes) {
            (DOCUMENT_RELATIVE_PATH, Some(bytes)) => doc.path = text(bytes),
            (DOCUMENT_POSITION_ENCODING, _) => doc.encoding = f.varint,
            (DOCUMENT_OCCURRENCES, Some(bytes)) => {
                if let Some(o) = occurrence(bytes)? {
                    doc.occurrences.push(o);
                }
            }
            (DOCUMENT_SYMBOLS, Some(bytes)) => {
                let mut symbol = String::new();
                let mut kind = 0;
                for g in fields(bytes)? {
                    match (g.no, g.bytes) {
                        (SYMBOL_INFORMATION_SYMBOL, Some(bytes)) => symbol = text(bytes),
                        (SYMBOL_INFORMATION_KIND, _) => kind = g.varint,
                        _ => {}
                    }
                }
                if !symbol.is_empty() {
                    doc.kinds.insert(symbol, kind);
                }
            }
            _ => {}
        }
    }
    Ok(doc)
}

/// The documents of a whole SCIP index; an error says where its bytes break the wire format.
pub fn read_scip(bytes: &[u8]) -> Result<Vec<ScipDocument>, String> {
    let mut out = Vec::new();
    for f in fields(bytes)? {
        if let (INDEX_DOCUMENTS, Some(bytes)) = (f.no, f.bytes) {
            out.push(document(bytes)?);
        }
    }
    Ok(out)
}

/// Whether a symbol is local to a document: a variable, a parameter or a closure (scip.proto, "local").
pub fn is_local(symbol: &str) -> bool {
    symbol.starts_with("local ")
}

/// Whether a symbol names a function or a method: its last descriptor is a method descriptor,
/// `<name>(<disambiguator>).`.
pub fn is_function(symbol: &str) -> bool {
    !is_local(symbol) && symbol.ends_with(").")
}

/// The package a global symbol belongs to, `<manager> <name> <version>`: a symbol is
/// `<scheme> <manager> <name> <version> <descriptors>`, its first four parts each ending at a space.
pub fn package_of(symbol: &str) -> String {
    let parts: Vec<&str> = symbol.split(' ').take(4).collect();
    if parts.len() == 4 {
        format!("{} {} {}", parts[1], parts[2], parts[3])
    } else {
        String::new()
    }
}

/// A global symbol's descriptors, after its package; "" for a local.
fn descriptors_of(symbol: &str) -> String {
    let parts: Vec<&str> = symbol.split(' ').collect();
    if parts.len() < 5 || is_local(symbol) {
        String::new()
    } else {
        parts[4..].join(" ")
    }
}

/// A plain descriptor name (SCIP's symbol grammar, "simple-identifier"), `[\w+\-$]+` as JavaScript reads it.
const SIMPLE_NAME: &str = r"[A-Za-z0-9_+\-$]+";

/// A name in an implementation's brackets: plain, or in backticks with its generic arguments.
fn impl_part() -> String {
    format!(r"\[({SIMPLE_NAME}|`[^`]+`)\]")
}

static FREE_FUNCTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^(?:{SIMPLE_NAME}/)*{SIMPLE_NAME}\(\)\.$")).expect("a valid pattern")
});

static TRAIT_IMPL_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    let part = impl_part();
    Regex::new(&format!(
        r"^((?:{SIMPLE_NAME}/)*)impl#{part}{part}{SIMPLE_NAME}\(\)\.$"
    ))
    .expect("a valid pattern")
});

static TRAIT_IMPL_DESCRIPTOR: LazyLock<Regex> = LazyLock::new(|| {
    let part = impl_part();
    Regex::new(&format!(
        r"^(?:{SIMPLE_NAME}/)*impl#{part}{part}({SIMPLE_NAME}\([^)]*\)\.)$"
    ))
    .expect("a valid pattern")
});

static SIMPLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("^{SIMPLE_NAME}$")).expect("a valid pattern"));

/// Whether a symbol names a free function: namespaces, then a method descriptor `name().` with no
/// type or implementation it is in, as rust-analyzer writes a function item of a module.
pub fn is_free_function(symbol: &str) -> bool {
    FREE_FUNCTION.is_match(&descriptors_of(symbol))
}

/// A name in brackets without its backticks and generic arguments.
fn bare(part: &str) -> String {
    let unquoted = part.strip_prefix('`').unwrap_or(part);
    let unquoted = unquoted.strip_suffix('`').unwrap_or(unquoted);
    match unquoted.find('<') {
        Some(at) => unquoted[..at].to_string(),
        None => unquoted.to_string(),
    }
}

/// The type and the trait of a method of an implementation of a trait (`a/impl#[Tables][Default]default().`).
#[derive(Clone, Debug, PartialEq)]
pub struct TraitImplMethod {
    /// The symbol of the type it is for, in the same namespaces (`a/Tables#`).
    pub type_symbol: String,
    /// The trait's own name, generic arguments dropped.
    pub trait_name: String,
}

/// The type and the trait of a method of an implementation of a trait, as rust-analyzer writes
/// one; None for any other symbol.
pub fn trait_impl_method(symbol: &str) -> Option<TraitImplMethod> {
    let descriptors = descriptors_of(symbol);
    let found = TRAIT_IMPL_METHOD.captures(&descriptors)?;
    let type_name = bare(&found[2]);
    if !SIMPLE.is_match(&type_name) {
        return None;
    }
    Some(TraitImplMethod {
        type_symbol: format!(
            "{}{}{type_name}#",
            &symbol[..symbol.len() - descriptors.len()],
            &found[1]
        ),
        trait_name: bare(&found[3]),
    })
}

/// The method descriptor, `name().`, of a method an implementation of a trait defines, whatever
/// type it is for; None for any other symbol. Its trait's method is the trait's symbol then the
/// same descriptor.
pub fn trait_impl_method_descriptor(symbol: &str) -> Option<String> {
    TRAIT_IMPL_DESCRIPTOR
        .captures(&descriptors_of(symbol))
        .map(|found| found[3].to_string())
}

/// The crates of Rust's standard library, whose derive macros are built in (The Rust Reference, "Derive").
const STANDARD_CRATES: [&str; 3] = ["core", "alloc", "std"];

/// Whether a symbol is the built-in derive macro of the named trait: in a crate of the standard
/// library, its last descriptor `<trait>:`.
pub fn is_builtin_derive(symbol: &str, trait_name: &str) -> bool {
    let Some(name) = symbol.split(' ').nth(2) else {
        return false;
    };
    let descriptors = descriptors_of(symbol);
    STANDARD_CRATES.contains(&name)
        && (descriptors == format!("{trait_name}:")
            || descriptors.ends_with(&format!("/{trait_name}:")))
}

/// The symbol a type descriptor is in: `… E#V#` is in `… E#`. None when the symbol does not end in
/// a type descriptor (`name#`, the name plain or in backticks).
pub fn owner_of_type(symbol: &str) -> Option<String> {
    let units: Vec<u16> = symbol.encode_utf16().collect();
    if units.last() != Some(&u16::from(b'#')) {
        return None;
    }
    let tick = u16::from(b'`');
    let mut i = units.len() as isize - 2;
    if i >= 0 && units[i as usize] == tick {
        // A backticked name ends at its opening backtick; a backtick in it is written twice.
        i -= 1;
        while i >= 0 {
            if units[i as usize] != tick {
                i -= 1;
                continue;
            }
            if i >= 1 && units[i as usize - 1] == tick {
                i -= 2;
            } else {
                break;
            }
        }
        if i < 0 {
            return None;
        }
    } else {
        let plain = |u: u16| {
            u < 0x80 && {
                let c = u as u8 as char;
                c.is_ascii_alphanumeric() || c == '_' || c == '+' || c == '-' || c == '$'
            }
        };
        while i >= 0 && plain(units[i as usize]) {
            i -= 1;
        }
        i += 1;
    }
    let owner = String::from_utf16_lossy(&units[..i as usize]);
    (owner.ends_with('#') || owner.ends_with('/')).then_some(owner)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A varint's bytes.
    fn v(mut n: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let b = (n & 0x7f) as u8;
            n >>= 7;
            if n == 0 {
                out.push(b);
                return out;
            }
            out.push(b | 0x80);
        }
    }

    fn bytes_field(no: u64, body: &[u8]) -> Vec<u8> {
        let mut out = v(no * 8 + 2);
        out.extend(v(body.len() as u64));
        out.extend(body);
        out
    }

    fn varint_field(no: u64, value: u64) -> Vec<u8> {
        let mut out = v(no * 8);
        out.extend(v(value));
        out
    }

    #[test]
    fn an_index_reads_back() {
        let mut range = Vec::new();
        for n in [3, 4, 9] {
            range.extend(v(n));
        }
        let mut occ = bytes_field(1, &range);
        occ.extend(bytes_field(2, b"rust-analyzer cargo a 0.1.0 f()."));
        occ.extend(varint_field(3, 1));
        let mut info = bytes_field(1, b"rust-analyzer cargo a 0.1.0 E#V#");
        info.extend(varint_field(5, KIND_ENUM_MEMBER));
        let mut doc = bytes_field(1, b"src/lib.rs");
        doc.extend(bytes_field(2, &occ));
        doc.extend(bytes_field(3, &info));
        doc.extend(varint_field(6, 1));
        let index = bytes_field(2, &doc);
        let docs = read_scip(&index).unwrap();
        assert_eq!(docs.len(), 1);
        assert_eq!(docs[0].path, "src/lib.rs");
        assert_eq!(docs[0].encoding, 1);
        assert_eq!(
            docs[0].occurrences,
            vec![Occurrence {
                line: 3,
                start: 4,
                end_line: 3,
                end: 9,
                symbol: "rust-analyzer cargo a 0.1.0 f().".into(),
                roles: 1
            }]
        );
        assert_eq!(
            docs[0].kinds.get("rust-analyzer cargo a 0.1.0 E#V#"),
            Some(&KIND_ENUM_MEMBER)
        );
        assert_eq!(read_scip(&[0x0f]).unwrap_err(), "scip: unknown wire type 7");
        assert_eq!(
            read_scip(&[0x80]).unwrap_err(),
            "scip: a varint runs past the end"
        );
    }

    #[test]
    fn symbols_read_as_the_typescript_reads_them() {
        let s = "rust-analyzer cargo grove 0.1.0 ";
        assert!(is_free_function(&format!("{s}shelf/stack().")));
        assert!(!is_free_function(&format!("{s}Plum#ripen().")));
        assert_eq!(package_of(&format!("{s}x().")), "cargo grove 0.1.0");
        assert_eq!(package_of("local 3"), "");
        assert_eq!(
            trait_impl_method(&format!("{s}a/impl#[Tables][Default]default().")),
            Some(TraitImplMethod {
                type_symbol: format!("{s}a/Tables#"),
                trait_name: "Default".into()
            })
        );
        assert_eq!(
            trait_impl_method(&format!("{s}impl#[`Bag<T>`][`From<u8>`]from().")),
            Some(TraitImplMethod {
                type_symbol: format!("{s}Bag#"),
                trait_name: "From".into()
            })
        );
        assert_eq!(
            trait_impl_method_descriptor(&format!("{s}a/impl#[Circle][Shape]area().")),
            Some("area().".into())
        );
        assert_eq!(
            trait_impl_method_descriptor(&format!("{s}a/Circle#area().")),
            None
        );
        assert!(is_builtin_derive(
            "rust-analyzer cargo core 1.0 clone/Clone:",
            "Clone"
        ));
        assert!(!is_builtin_derive(
            "rust-analyzer cargo mine 1.0 Clone:",
            "Clone"
        ));
        assert_eq!(owner_of_type(&format!("{s}E#V#")), Some(format!("{s}E#")));
        assert_eq!(
            owner_of_type(&format!("{s}m/`a``b`#")),
            Some(format!("{s}m/"))
        );
        assert_eq!(owner_of_type(&format!("{s}f().")), None);
    }
}
