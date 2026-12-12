//! Answers serialized with their keys in the order the TypeScript lookup builds them. The MCP tools
//! answer with `JSON.stringify`, so key order is part of the answer: a key TypeScript adds by a
//! spread in the middle of its literal sits there, and a record keeps the order of its entries.
use serde::ser::{Serialize, SerializeMap, Serializer};

/// An object with dynamic keys, as `Object.fromEntries` builds it from these entries in their order.
/// JavaScript itself puts integer-like keys first, ascending, as it does for the TypeScript object.
pub struct JsRecord<V>(pub Vec<(String, V)>);

impl<V: Serialize> Serialize for JsRecord<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (key, value) in &self.0 {
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

/// Implements `Serialize` for an answer struct with its keys in the order given, each field named
/// with its JavaScript key; a field marked `present` is an `Option` written only when it holds a
/// value, and any other `Option` is written as null when it holds none.
macro_rules! to_js_in_order {
    ($ty:ident { $($field:ident : $key:literal $($present:ident)?),* $(,)? }) => {
        impl serde::Serialize for $ty {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                use serde::ser::SerializeMap;
                let mut object = serializer.serialize_map(None)?;
                $($crate::js_order::to_js_in_order!(@set object, $key, &self.$field $(, $present)?);)*
                object.end()
            }
        }
    };
    (@set $object:ident, $key:literal, $value:expr) => {
        $object.serialize_entry($key, $value)?
    };
    (@set $object:ident, $key:literal, $value:expr, present) => {
        if let Some(value) = $value {
            $object.serialize_entry($key, value)?
        }
    };
}
pub(crate) use to_js_in_order;

/// One of two shapes, as a TypeScript union of them: written as the shape it holds.
#[derive(Clone, Debug, PartialEq)]
pub enum Either<A, B> {
    A(A),
    B(B),
}

impl<A: Serialize, B: Serialize> Serialize for Either<A, B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Either::A(a) => a.serialize(serializer),
            Either::B(b) => b.serialize(serializer),
        }
    }
}

/// JavaScript's `null`, where a TypeScript answer sets a key to it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Null;

impl Serialize for Null {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_unit()
    }
}

#[cfg(test)]
mod tests {
    use super::{Either, JsRecord, Null};

    struct Answer {
        name: String,
        note: Option<String>,
        line: Option<i64>,
        state: Either<f64, Null>,
        counts: JsRecord<i64>,
    }

    to_js_in_order!(Answer {
        name: "name",
        note: "note" present,
        line: "line",
        state: "state",
        counts: "byState",
    });

    fn text(answer: &Answer) -> String {
        crate::json_text(answer).unwrap()
    }

    #[test]
    fn keys_come_in_the_order_given_a_present_key_only_when_set() {
        let answer = Answer {
            name: "a".into(),
            note: None,
            line: None,
            state: Either::B(Null),
            counts: JsRecord(vec![("z".into(), 1), ("a".into(), 2)]),
        };
        assert_eq!(
            text(&answer),
            r#"{"name":"a","line":null,"state":null,"byState":{"z":1,"a":2}}"#
        );
        let answer = Answer {
            note: Some("n".into()),
            line: Some(3),
            state: Either::A(2.0),
            ..answer
        };
        assert_eq!(
            text(&answer),
            r#"{"name":"a","note":"n","line":3,"state":2,"byState":{"z":1,"a":2}}"#
        );
    }
}
