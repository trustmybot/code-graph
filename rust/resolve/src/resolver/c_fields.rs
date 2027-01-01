//! The field an access in C or C++ names (`CAccess`): the object's type is looked up as a use of it
//! written there is, and each member read from it in that type and, when the type has none of the
//! name, in its bases ([class.member.lookup]). A name alone is looked up in the class around and in
//! those around that one ([basic.lookup.unqual]). What one step does not prove, the access does not.
use super::c_types::{CTypes, Found, LOOKUP_DEPTH, Place, View, around};
use super::*;
use code_graph_extract::contract::{
    CAccess, CMember, CName, CNameIs, CObject, CStep, CTyped, HeaderFacts,
};

/// What a class has under a name.
enum Holds<'a> {
    Absent,
    /// It may have a member of the name that is no proven field.
    Unproven,
    /// A field, and the scope of the class that declares it.
    Field(&'a CMember, String),
}

/// The members of the C and C++ types of a commit, and where each class is declared.
#[derive(Default)]
pub(super) struct CMembers {
    /// The members of each type, by its candidate's id.
    of: HashMap<usize, Vec<Place>>,
    classes: HashMap<usize, Place>,
}

impl CMembers {
    pub(super) fn new(files: &[HeaderFacts]) -> Self {
        let mut all = Self::default();
        for (file, facts) in files.iter().enumerate() {
            for (at, member) in facts.members.iter().enumerate() {
                all.of.entry(member.of).or_default().push((file, at));
            }
            for (at, name) in facts.names.iter().enumerate() {
                if let CNameIs::Type { row, tag: true, .. } = &name.is {
                    all.classes.insert(*row, (file, at));
                }
            }
        }
        all
    }
}

impl CTypes {
    /// The field an access written in the file `from` names, by its candidate's id.
    pub(super) fn field_of(&self, from: &str, name: &str, access: &CAccess) -> Option<usize> {
        let from = self.place_of(from)?;
        let view = self.view(from, &access.when);
        let on_the_way = access.steps.iter().map(|CStep(name, _)| name.as_str());
        if on_the_way
            .chain([name])
            .any(|name| self.is_macro(&view, name))
        {
            return None;
        }
        let mut steps = access.steps.iter();
        // The type at hand, the scope of its members, and how many pointers to it there are.
        let mut at = match &access.object {
            CObject::This => {
                let (id, scope) = self.class_in(&view, &access.scope)?;
                (id, scope, 1)
            }
            CObject::Typed(typed) => self.typed(&view, from, access, typed)?,
            CObject::Bare { variable, until } => {
                let first = steps.next();
                let found = self.bare(
                    &view,
                    &access.scope,
                    first.map_or(name, |s| &s.0),
                    until.as_deref(),
                );
                match (found, first) {
                    (Holds::Field(field, _), None) => return field.field,
                    (Holds::Field(field, scope), Some(_)) => self.type_in(&view, field, &scope)?,
                    (Holds::Absent, Some(_)) => {
                        self.typed(&view, from, access, variable.as_ref()?)?
                    }
                    _ => return None,
                }
            }
        };
        for CStep(name, through) in steps {
            let (id, scope, pointers) = &at;
            if pointers != through {
                return None;
            }
            let Holds::Field(field, scope) = self.member(&view, *id, scope, name, LOOKUP_DEPTH)
            else {
                return None;
            };
            at = self.type_in(&view, field, &scope)?;
        }
        let (id, scope, pointers) = at;
        if pointers != access.through {
            return None;
        }
        match self.member(&view, id, &scope, name, LOOKUP_DEPTH) {
            Holds::Field(field, _) => field.field,
            _ => None,
        }
    }

    /// The type a value the access reads in the file `from` is declared with.
    fn typed(
        &self,
        view: &View,
        from: usize,
        access: &CAccess,
        typed: &CTyped,
    ) -> Option<(usize, String, i32)> {
        let (id, scope) = match &typed.at {
            Some((scope, when)) => self.seen_type(&self.view(from, when), scope, &typed.name)?,
            None => self.seen_type(view, &access.scope, &typed.name)?,
        };
        Some((id, scope, typed.pointers))
    }

    /// The type a field is declared with, looked up in `scope`, that of its class.
    fn type_in(&self, view: &View, field: &CMember, scope: &str) -> Option<(usize, String, i32)> {
        let (name, pointers) = field.is.as_ref()?;
        let (id, inner) = self.seen_type(view, scope, name)?;
        Some((id, inner, *pointers))
    }

    fn seen_type(&self, view: &View, scope: &str, name: &CName) -> Option<(usize, String)> {
        if name.path.iter().any(|part| self.is_macro(view, part)) {
            return None;
        }
        match self.look_up(view, scope, name, LOOKUP_DEPTH) {
            Found::Type(id, inner) => Some((id, inner)),
            _ => None,
        }
    }

    /// The class whose scope `scope` is.
    fn class_in(&self, view: &View, scope: &str) -> Option<(usize, String)> {
        let own = scope.rsplit("::").next().filter(|own| !own.is_empty())?;
        let seen = self.seen(view, around(scope), own);
        match self.settle(view, around(scope), own, &seen, LOOKUP_DEPTH) {
            Found::Type(id, inner) if inner == scope => Some((id, inner)),
            _ => None,
        }
    }

    /// What the name `name` alone means in `scope`, when it is a member's: the nearest class that has a
    /// member of the name decides, whatever the member is. The template of the class `until` has a
    /// parameter of the name, which comes before what is around that class.
    fn bare<'a>(&'a self, view: &View, scope: &str, name: &str, until: Option<&str>) -> Holds<'a> {
        let mut at = scope;
        while !at.is_empty() {
            let own = at.rsplit("::").next().unwrap_or(at);
            let seen = self.seen(view, around(at), own);
            if seen.iter().any(|p| *self.is_of(*p) == CNameIs::Namespace) {
                return Holds::Absent;
            }
            let Some((id, inner)) = self.class_in(view, at) else {
                return Holds::Unproven;
            };
            match self.member(view, id, &inner, name, LOOKUP_DEPTH) {
                Holds::Absent if until == Some(at) || self.is_open(id) => {
                    return Holds::Unproven;
                }
                Holds::Absent => at = around(at),
                found => return found,
            }
        }
        Holds::Absent
    }

    /// Whether the class `id` may have a member of any name.
    fn is_open(&self, id: usize) -> bool {
        let place = self.members.classes.get(&id);
        place.is_some_and(|place| matches!(self.is_of(*place), CNameIs::Type { open: true, .. }))
    }

    /// What the type `id`, whose members are in `scope`, has under `name`, itself or from its bases.
    fn member<'a>(
        &'a self,
        view: &View,
        id: usize,
        scope: &str,
        name: &str,
        depth: usize,
    ) -> Holds<'a> {
        let Some(depth) = depth.checked_sub(1) else {
            return Holds::Unproven;
        };
        let all = self.members.of.get(&id).into_iter().flatten();
        let mut own: Vec<&CMember> = Vec::new();
        let mut may_have_any = false;
        for &(file, at) in all {
            let member = &self.files[file].members[at];
            if member.name == name && !view.excludes(&member.when) {
                own.push(member);
            }
            may_have_any |= member.name.is_empty();
        }
        // Two of one name are in two groups of a conditional.
        let held: Vec<&CMember> = match own[..] {
            [_] => own.clone(),
            _ => own
                .iter()
                .filter(|m| view.holds(&m.when))
                .copied()
                .collect(),
        };
        match (&own[..], &held[..]) {
            ([], _) => {}
            (_, [one]) if one.field.is_some() => return Holds::Field(one, scope.to_string()),
            _ => return Holds::Unproven,
        }
        // A class's own name is a name in it ([class.pre] p2), as its types' are.
        if may_have_any
            || scope.rsplit("::").next() == Some(name)
            || !self.seen(view, scope, name).is_empty()
        {
            return Holds::Unproven;
        }
        let Some(&place) = self.members.classes.get(&id) else {
            return Holds::Absent;
        };
        let CNameIs::Type { bases, .. } = self.is_of(place) else {
            return Holds::Unproven;
        };
        let mut found = Holds::Absent;
        for base in bases {
            let Some((id, inner)) = base
                .as_ref()
                .and_then(|base| self.seen_type(view, around(scope), base))
            else {
                return Holds::Unproven;
            };
            match (self.member(view, id, &inner, name, depth), &found) {
                (Holds::Absent, _) => {}
                (Holds::Field(field, scope), Holds::Absent) => found = Holds::Field(field, scope),
                (Holds::Field(field, _), Holds::Field(known, _)) if field.field == known.field => {}
                _ => return Holds::Unproven,
            }
        }
        found
    }
}

impl Resolver {
    /// The field of the repo an access written in the C or C++ file `from` names.
    pub(super) fn c_field(&self, from: &str, name: &str, access: &CAccess) -> Option<u64> {
        self.c_types
            .field_of(from, name, access)
            .map(|id| id as u64)
    }
}
