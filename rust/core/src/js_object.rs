//! Objects handed to JavaScript with their keys in the order the TypeScript lookup builds them.
//! The MCP tools answer with `JSON.stringify`, so key order is part of the answer. `#[napi(object)]`
//! sets every optional field after all the others, which moves a key TypeScript adds by a spread in
//! the middle of its literal to the end; a `HashMap` loses the order of a record's keys altogether.
use napi::bindgen_prelude::{Result, ToNapiValue, TypeName, ValueType};
use napi::{check_status, sys};
use std::ffi::CString;

/// A JavaScript object being built one key at a time, in the order of the calls.
pub struct ObjectBuilder {
    env: sys::napi_env,
    object: sys::napi_value,
}

impl ObjectBuilder {
    /// An empty object in `env`.
    pub fn new(env: sys::napi_env) -> Result<Self> {
        let mut object = std::ptr::null_mut();
        check_status!(
            unsafe { sys::napi_create_object(env, &mut object) },
            "Failed to create object"
        )?;
        Ok(Self { env, object })
    }

    /// Sets `key` to `value`.
    pub fn set<V: ToNapiValue>(&mut self, key: &str, value: V) -> Result<()> {
        let value = unsafe { V::to_napi_value(self.env, value) }?;
        let key = CString::new(key).map_err(|e| napi::Error::from_reason(e.to_string()))?;
        check_status!(
            unsafe { sys::napi_set_named_property(self.env, self.object, key.as_ptr(), value) },
            "Failed to set property"
        )
    }

    /// Sets `key` to `value` when there is one, as a TypeScript spread of `{ key: value }` only when present.
    pub fn set_present<V: ToNapiValue>(&mut self, key: &str, value: Option<V>) -> Result<()> {
        match value {
            Some(value) => self.set(key, value),
            None => Ok(()),
        }
    }

    /// The object built.
    pub fn finish(self) -> sys::napi_value {
        self.object
    }
}

/// A JavaScript object with dynamic keys, as `Object.fromEntries` builds it from these entries in
/// their order. JavaScript itself then puts integer-like keys first, ascending, as it does for the
/// TypeScript object.
pub struct JsRecord<V>(pub Vec<(String, V)>);

impl<V> TypeName for JsRecord<V> {
    fn type_name() -> &'static str {
        "Record"
    }

    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl<V: ToNapiValue> ToNapiValue for JsRecord<V> {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> Result<sys::napi_value> {
        let mut object = ObjectBuilder::new(env)?;
        for (key, value) in val.0 {
            object.set(&key, value)?;
        }
        Ok(object.finish())
    }
}

/// Implements `ToNapiValue` for an answer struct with its keys in the order given, each field named
/// with its JavaScript key; a field marked `present` is an `Option` set only when it holds a value.
macro_rules! to_js_in_order {
    ($ty:ident { $($field:ident : $key:literal $($present:ident)?),* $(,)? }) => {
        impl napi::bindgen_prelude::TypeName for $ty {
            fn type_name() -> &'static str {
                stringify!($ty)
            }

            fn value_type() -> napi::bindgen_prelude::ValueType {
                napi::bindgen_prelude::ValueType::Object
            }
        }

        impl napi::bindgen_prelude::ToNapiValue for $ty {
            unsafe fn to_napi_value(
                env: napi::sys::napi_env,
                val: Self,
            ) -> napi::bindgen_prelude::Result<napi::sys::napi_value> {
                let mut object = $crate::js_object::ObjectBuilder::new(env)?;
                $($crate::js_object::to_js_in_order!(@set object, $key, val.$field $(, $present)?);)*
                Ok(object.finish())
            }
        }
    };
    (@set $object:ident, $key:literal, $value:expr) => {
        $object.set($key, $value)?
    };
    (@set $object:ident, $key:literal, $value:expr, present) => {
        $object.set_present($key, $value)?
    };
}
pub(crate) use to_js_in_order;
