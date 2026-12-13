//! The hash the TypeScript side writes as a body hash: `md5` in src/languages/kit.ts.

/// The MD5 of `text`'s UTF-8 bytes, as lower-case hex.
pub fn md5_hex(text: &str) -> String {
    format!("{:x}", md5::compute(text.as_bytes()))
}
