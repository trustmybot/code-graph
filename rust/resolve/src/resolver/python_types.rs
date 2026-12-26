//! The class a name in a Python type means when an import gives it: the module's own class, or a
//! class in the body of one, `Outer.Inner`. What the file itself declares, its extraction has found.
use super::*;

impl Resolver {
    /// What a use of a type written in the Python file `from` names: its `key`, looked up from the
    /// module in its hint. The first name is what a `from` import gives when the edge is bound by
    /// one, else an attribute of the module.
    pub(super) fn python_type(&self, from: &str, edge: &ExtractedEdge) -> Answer<u64> {
        let (Some(spec), Some(path)) = (edge.hint.as_deref(), edge.key.as_deref()) else {
            return Ok(None);
        };
        let mut module = Module::new(from, spec);
        for (at, name) in path.iter().enumerate() {
            let held = if at == 0 && edge.bound.as_deref() == Some("import") {
                self.held(&module, name, &mut HashSet::new())?
            } else {
                self.attribute_of(&module, name)?
            };
            match held {
                Some(Held::Module(next)) => module = next,
                Some(held) => {
                    let class = self.held_class(&held);
                    return Ok(class.map(|c| self.nested_class(c, &path[at + 1..]).id));
                }
                None => return Ok(None),
            }
        }
        Ok(None)
    }

    /// The class the names after `class` lead to, each a class in the body of the one before; a name
    /// that is no such class, as an enum's member is not, is of the last one that is.
    fn nested_class<'a>(&'a self, class: &'a Candidate, names: &[String]) -> &'a Candidate {
        let mut at = class;
        for name in names {
            let full = format!("{}.{name}", at.qualified_name);
            let inside: Vec<&Candidate> = self
                .named(&full)
                .filter(|c| c.path == at.path && c.is_class() && c.reach.is_none())
                .collect();
            match sole(&inside) {
                Some(next) => at = next,
                None => break,
            }
        }
        at
    }
}
