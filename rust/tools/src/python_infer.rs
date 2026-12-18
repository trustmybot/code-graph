//! The classes the tool leaves unknown, inferred from the code (docs/RUST_MIGRATION.md, "Step 10:
//! inferred return types and attributes").
/// Which inferring modules run: `returns` and `attributes` of `CODE_GRAPH_PYTHON_MODULES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Infer {
    pub returns: bool,
    pub attributes: bool,
}

impl Infer {
    pub const OFF: Infer = Infer {
        returns: false,
        attributes: false,
    };
}
