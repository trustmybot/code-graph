//! The type a name in a C or C++ file means, among those the file itself and the headers of the repo
//! it includes declare (`HeaderFacts`). C has one scope outside its functions, where a name after
//! `struct` is told apart from any other (C11 6.2.3); C++ looks a name up in the class and the
//! namespaces around it, innermost first ([basic.lookup.unqual]). The first scope that has the name
//! decides, and a name two declarations may give is of neither. A declaration or an `#include` under a
//! condition gives a name only where the use is under that condition too.
use super::c_fields::CMembers;
use super::*;
use code_graph_extract::c::type_uses::{by_language, last_of, split_scope};
use code_graph_extract::contract::{CInclude, CName, CNameIs, CUse, HeaderFacts};
use std::rc::Rc;

/// The headers of the C and the POSIX standard library (C11 7.1.2; POSIX.1-2017, "Headers"): one
/// included in `<` and `>` is the system's, whatever file of the repo has its name.
const STANDARD_HEADERS: &[&str] = &[
    "aio.h",
    "arpa/inet.h",
    "assert.h",
    "complex.h",
    "cpio.h",
    "ctype.h",
    "dirent.h",
    "dlfcn.h",
    "errno.h",
    "fcntl.h",
    "fenv.h",
    "float.h",
    "fmtmsg.h",
    "fnmatch.h",
    "ftw.h",
    "glob.h",
    "grp.h",
    "iconv.h",
    "inttypes.h",
    "iso646.h",
    "langinfo.h",
    "libgen.h",
    "limits.h",
    "locale.h",
    "math.h",
    "monetary.h",
    "mqueue.h",
    "ndbm.h",
    "net/if.h",
    "netdb.h",
    "netinet/in.h",
    "netinet/tcp.h",
    "nl_types.h",
    "poll.h",
    "pthread.h",
    "pwd.h",
    "regex.h",
    "sched.h",
    "search.h",
    "semaphore.h",
    "setjmp.h",
    "signal.h",
    "spawn.h",
    "stdalign.h",
    "stdarg.h",
    "stdatomic.h",
    "stdbool.h",
    "stddef.h",
    "stdint.h",
    "stdio.h",
    "stdlib.h",
    "stdnoreturn.h",
    "string.h",
    "strings.h",
    "stropts.h",
    "sys/ipc.h",
    "sys/mman.h",
    "sys/msg.h",
    "sys/resource.h",
    "sys/select.h",
    "sys/sem.h",
    "sys/shm.h",
    "sys/socket.h",
    "sys/stat.h",
    "sys/statvfs.h",
    "sys/time.h",
    "sys/times.h",
    "sys/types.h",
    "sys/uio.h",
    "sys/un.h",
    "sys/utsname.h",
    "sys/wait.h",
    "syslog.h",
    "tar.h",
    "termios.h",
    "tgmath.h",
    "threads.h",
    "time.h",
    "uchar.h",
    "ulimit.h",
    "unistd.h",
    "utime.h",
    "utmpx.h",
    "wchar.h",
    "wctype.h",
    "wordexp.h",
];

/// How many names a lookup may pass through before it gives up, as in a chain of typedefs.
pub(super) const LOOKUP_DEPTH: usize = 32;

/// A file and the conditions a use in it is under.
type Seat = (usize, Vec<String>);

/// One declaration of a name: its file, and its place among that file's.
pub(super) type Place = (usize, usize);

/// The files an `#include` may name.
struct Included {
    files: Vec<usize>,
    /// Whether it names the one file on proof.
    is_proven: bool,
    when: Vec<String>,
}

/// What the C and C++ files of a commit declare and include.
#[derive(Default)]
pub(super) struct CTypes {
    pub(super) files: Vec<HeaderFacts>,
    index: HashMap<String, usize>,
    includes: Vec<Vec<Included>>,
    /// The declarations of each name, by its scope and the name.
    declared: HashMap<(String, String), Vec<Place>>,
    macros: HashMap<String, Vec<usize>>,
    /// What the files last asked about see: a use is asked after another of its file.
    views: RefCell<HashMap<Seat, Rc<View>>>,
    pub(super) members: CMembers,
}

/// The files whose names a use sees.
pub(super) struct View {
    cpp: bool,
    when: Vec<String>,
    /// Those it includes on proof, itself first, through files that do so too.
    sure: HashSet<usize>,
    /// Those it may include under any condition, `sure` among them.
    maybe: HashSet<usize>,
}

impl View {
    /// Whether what is written under `when` is there wherever the use is.
    pub(super) fn holds(&self, when: &[String]) -> bool {
        when.iter()
            .all(|w| self.when.contains(w) || by_language(w, self.cpp) == Some(true))
    }

    /// Whether what is written under `when` is in no program the use is in.
    pub(super) fn excludes(&self, when: &[String]) -> bool {
        when.iter().any(|w| by_language(w, self.cpp) == Some(false))
    }
}

/// What a name is found to be.
#[derive(Clone, PartialEq, Eq)]
pub(super) enum Found {
    /// No scope looked in has it.
    Absent,
    /// It is there, and not proven to be one type.
    Unproven,
    /// A type, by its candidate's id, with the scope its members are in.
    Type(usize, String),
    Namespace(String),
}

/// `name` inside `scope`.
fn inside(scope: &str, name: &str) -> String {
    if scope.is_empty() {
        name.to_string()
    } else {
        format!("{scope}::{name}")
    }
}

/// The scope around `scope`, '' for the outermost.
pub(super) fn around(scope: &str) -> &str {
    split_scope(scope).0
}

impl CTypes {
    pub(super) fn new(
        exports: &HashMap<String, Vec<ExtractedExport>>,
        tree_files: &HashSet<String>,
    ) -> Self {
        let mut own: Vec<(&String, &HeaderFacts)> = exports
            .iter()
            .flat_map(|(path, list)| list.iter().map(move |e| (path, e)))
            .filter_map(|(path, e)| match e {
                ExtractedExport::Header(facts) => Some((path, &**facts)),
                _ => None,
            })
            .collect();
        let mut types = Self::default();
        if own.is_empty() {
            return types;
        }
        own.sort_by_key(|(path, _)| *path);
        for (at, (path, _)) in own.iter().enumerate() {
            types.index.insert((*path).clone(), at);
        }
        let paths: HashSet<&String> = tree_files.iter().chain(types.index.keys()).collect();
        let mut by_base: HashMap<String, Vec<&String>> = HashMap::new();
        for path in &paths {
            by_base.entry(posix::basename(path)).or_default().push(path);
        }
        for (path, facts) in &own {
            let list = facts.includes.iter();
            types.includes.push(
                list.map(|i| types.included(path, i, &paths, &by_base))
                    .collect(),
            );
        }
        for (at, (_, facts)) in own.iter().enumerate() {
            for (place, name) in facts.names.iter().enumerate() {
                let key = (name.scope.clone(), name.name.clone());
                types.declared.entry(key).or_default().push((at, place));
            }
            for name in &facts.macros {
                types.macros.entry(name.clone()).or_default().push(at);
            }
        }
        types.files = own.into_iter().map(|(_, facts)| facts.clone()).collect();
        types.members = CMembers::new(&types.files);
        types
    }

    /// The files an `#include` written in `from` may name: the one at its path from the folder of
    /// `from`, else each whose path ends with it, as a folder the compiler is told to search has it.
    fn included(
        &self,
        from: &str,
        include: &CInclude,
        paths: &HashSet<&String>,
        by_base: &HashMap<String, Vec<&String>>,
    ) -> Included {
        let place = |path: &String| self.index.get(path).copied();
        let of = |files: Vec<usize>, is_proven: bool| Included {
            files,
            is_proven,
            when: include.when.clone(),
        };
        let beside = posix::normalize(&posix::join(&[&posix::dirname(from), &include.path]));
        if !include.system && paths.contains(&beside) {
            return of(place(&beside).into_iter().collect(), true);
        }
        let written = posix::normalize(&include.path);
        let end = format!("/{}", written.trim_start_matches("../"));
        let ending: Vec<&String> = by_base
            .get(&posix::basename(&written))
            .into_iter()
            .flatten()
            .copied()
            .filter(|p| **p == end[1..] || p.ends_with(&end))
            .collect();
        let is_standard = include.system && STANDARD_HEADERS.contains(&include.path.as_str());
        let is_proven = ending.len() == 1 && !is_standard;
        of(ending.into_iter().filter_map(place).collect(), is_proven)
    }

    /// The files seen from `from` where the conditions `when` hold.
    pub(super) fn view(&self, from: usize, when: &[String]) -> Rc<View> {
        let key = (from, when.to_vec());
        if let Some(known) = self.views.borrow().get(&key) {
            return known.clone();
        }
        let mut view = View {
            cpp: self.files[from].cpp,
            when: when.to_vec(),
            sure: HashSet::new(),
            maybe: HashSet::new(),
        };
        view.sure = self.reached(from, |i| i.is_proven && view.holds(&i.when));
        view.maybe = self.reached(from, |i| !view.excludes(&i.when));
        let view = Rc::new(view);
        let mut views = self.views.borrow_mut();
        if views.keys().any(|(file, _)| *file != from) {
            views.clear();
        }
        views.insert(key, view.clone());
        view
    }

    /// The files reached from `from` through each `#include` that `takes` takes, itself first.
    fn reached(&self, from: usize, takes: impl Fn(&Included) -> bool) -> HashSet<usize> {
        let mut seen = HashSet::from([from]);
        let mut ahead = vec![from];
        while let Some(at) = ahead.pop() {
            for include in self.includes[at].iter().filter(|i| takes(i)) {
                ahead.extend(include.files.iter().copied().filter(|f| seen.insert(*f)));
            }
        }
        seen
    }

    pub(super) fn place_of(&self, file: &str) -> Option<usize> {
        self.index.get(file).copied()
    }

    /// Whether a file `view` may see defines `name` as a macro.
    pub(super) fn is_macro(&self, view: &View, name: &str) -> bool {
        let mut files = self.macros.get(name).into_iter().flatten();
        files.any(|file| view.maybe.contains(file))
    }

    /// The type a use written in the file `from` names, by its candidate's id.
    fn type_of(&self, from: &str, written: &CUse) -> Option<usize> {
        let from = self.place_of(from)?;
        let view = self.view(from, &written.when);
        let is_macro = |name: &String| self.is_macro(&view, name);
        if written.name.path.iter().any(is_macro) {
            return None;
        }
        match self.look_up(&view, &written.scope, &written.name, LOOKUP_DEPTH) {
            Found::Type(id, _) => Some(id),
            _ => None,
        }
    }

    /// What `name` is, written in `scope`: its first name in the innermost scope that has it, then
    /// each next one in what the one before it is.
    pub(super) fn look_up(&self, view: &View, scope: &str, name: &CName, depth: usize) -> Found {
        let Some((first, rest)) = name.path.split_first() else {
            return Found::Absent;
        };
        let Some(depth) = depth.checked_sub(1) else {
            return Found::Unproven;
        };
        let tag = |is_last: bool| name.tag && is_last;
        let mut at = if name.global { "" } else { scope };
        let mut found = loop {
            if !at.is_empty() && !self.is_scope(view, at) {
                return Found::Unproven;
            }
            match self.in_scope(view, at, first, tag(rest.is_empty()), depth) {
                Found::Absent if !at.is_empty() => at = around(at),
                found => break found,
            }
        };
        for (i, next) in rest.iter().enumerate() {
            let (Found::Type(_, inner) | Found::Namespace(inner)) = found else {
                return found;
            };
            found = self.in_scope(view, &inner, next, tag(i + 1 == rest.len()), depth);
        }
        found
    }

    /// The declarations of `name` in `scope` that `view` may see.
    pub(super) fn seen(&self, view: &View, scope: &str, name: &str) -> Vec<Place> {
        self.declared
            .get(&(scope.to_string(), name.to_string()))
            .into_iter()
            .flatten()
            .filter(|(file, at)| {
                view.maybe.contains(file) && !view.excludes(&self.files[*file].names[*at].when)
            })
            .copied()
            .collect()
    }

    pub(super) fn is_of(&self, (file, at): Place) -> &CNameIs {
        &self.files[file].names[at].is
    }

    /// Whether `scope` is a namespace, or the one class of its name.
    fn is_scope(&self, view: &View, scope: &str) -> bool {
        let name = last_of(scope);
        let seen = self.seen(view, around(scope), name);
        seen.iter().any(|p| *self.is_of(*p) == CNameIs::Namespace) || self.class_at(&seen).is_some()
    }

    /// The one class among declarations of a name, with its bases.
    fn class_at(&self, places: &[Place]) -> Option<&[Option<CName>]> {
        let classes: Vec<&[Option<CName>]> = places
            .iter()
            .filter_map(|p| match self.is_of(*p) {
                CNameIs::Type {
                    tag: true, bases, ..
                } => Some(bases.as_slice()),
                _ => None,
            })
            .collect();
        sole(&classes)
    }

    /// What `scope` itself has under `name`: what it declares, else what its bases or the namespaces
    /// it nominates have. With `tag`, only a name a `struct` or another such word may stand before.
    fn in_scope(&self, view: &View, scope: &str, name: &str, tag: bool, depth: usize) -> Found {
        let Some(depth) = depth.checked_sub(1) else {
            return Found::Unproven;
        };
        let mut seen = self.seen(view, scope, name);
        // In C a name after `struct` and a plain one are two (C11 6.2.3); in C++ the class is both.
        seen.retain(|p| {
            let is_tag = matches!(
                self.is_of(*p),
                CNameIs::Type { tag: true, .. } | CNameIs::Forward
            );
            is_tag == tag || view.cpp && !tag
        });
        if !seen.is_empty() {
            return self.settle(view, scope, name, &seen, depth);
        }
        let own = last_of(scope);
        let class = self.seen(view, around(scope), own);
        // A class's own name is a name in it, and comes before those of its bases ([class.pre] p2;
        // [class.member.lookup]). In a specialization the template's name, with arguments, is the template
        // ([temp.local] p1), which the scope around has; the extractor settles the name alone.
        if self.class_at(&class).is_some() {
            if own == name {
                return self.settle(view, around(scope), own, &class, depth);
            }
            if own
                .strip_prefix(name)
                .is_some_and(|rest| rest.starts_with('<'))
            {
                return Found::Absent;
            }
        }
        let bases = self.class_at(&class).unwrap_or_default();
        let mut found = Found::Absent;
        for base in bases {
            let Some(base) = base else {
                return Found::Unproven;
            };
            let Found::Type(id, inner) = self.look_up(view, around(scope), base, depth) else {
                return Found::Unproven;
            };
            // A class's own name is a name in it ([class.pre] p2).
            let given = if last_of(&inner) == name {
                Found::Type(id, inner)
            } else {
                self.in_scope(view, &inner, name, tag, depth)
            };
            match given {
                Found::Absent => {}
                given if found == Found::Absent || found == given => found = given,
                _ => return Found::Unproven,
            }
        }
        if !bases.is_empty() || !class.is_empty() && self.class_at(&class).is_some() {
            return found;
        }
        let nominated = self.nominated(view, scope);
        for target in nominated {
            let inner = match self.look_up(view, scope, target, depth) {
                Found::Namespace(inner) if inner != scope => inner,
                _ => continue,
            };
            match self.in_scope(view, &inner, name, tag, depth) {
                Found::Absent => {}
                given if found == Found::Absent || found == given => found = given,
                _ => return Found::Unproven,
            }
        }
        found
    }

    /// The namespaces whose names are seen in `scope`.
    fn nominated<'a>(&'a self, view: &View, scope: &str) -> Vec<&'a CName> {
        let mut all: Vec<&CName> = Vec::new();
        for file in &view.maybe {
            for (at, target) in &self.files[*file].nominated {
                if at == scope && !all.contains(&target) {
                    all.push(target);
                }
            }
        }
        all
    }

    /// What the declarations `seen` of a name of `scope` say it is, together.
    pub(super) fn settle(
        &self,
        view: &View,
        scope: &str,
        name: &str,
        seen: &[Place],
        depth: usize,
    ) -> Found {
        let mut found: Vec<Found> = Vec::new();
        let mut is_sure = false;
        let mut only_forward = true;
        for &(file, at) in seen {
            let declared = &self.files[file].names[at];
            is_sure |= view.sure.contains(&file) && view.holds(&declared.when);
            let one = match &declared.is {
                CNameIs::Forward => continue,
                CNameIs::Type { row, .. } => Found::Type(*row, inside(scope, name)),
                CNameIs::Namespace => Found::Namespace(inside(scope, name)),
                CNameIs::Derived => Found::Unproven,
                CNameIs::Same(target) => match self.look_up(view, scope, target, depth) {
                    Found::Absent => Found::Unproven,
                    found => found,
                },
            };
            only_forward = false;
            let is_new = match &one {
                Found::Type(id, _) => !found
                    .iter()
                    .any(|f| matches!(f, Found::Type(known, _) if known == id)),
                one => !found.contains(one),
            };
            if is_new {
                found.push(one);
            }
        }
        if !is_sure {
            return Found::Unproven;
        }
        if only_forward {
            return self.completed(view, scope, name);
        }
        match found.pop() {
            Some(one) if found.is_empty() => one,
            _ => Found::Unproven,
        }
    }

    /// The type a declaration with no body, `struct foo;`, is of: the one definition of that name in
    /// the repo, which every file means by it (C11 6.2.7 p1; [basic.def.odr]). One under a condition
    /// the use is not under may be left out where the use is not.
    fn completed(&self, view: &View, scope: &str, name: &str) -> Found {
        let all = self.declared.get(&(scope.to_string(), name.to_string()));
        let defined: Vec<(usize, &[String])> = all
            .into_iter()
            .flatten()
            .filter_map(|&(file, at)| {
                let declared = &self.files[file].names[at];
                match declared.is {
                    CNameIs::Type {
                        row,
                        tag: true,
                        internal: false,
                        ..
                    } => Some((row, &declared.when[..])),
                    _ => None,
                }
            })
            .collect();
        match defined[..] {
            [(row, when)] if view.holds(when) => Found::Type(row, inside(scope, name)),
            _ => Found::Unproven,
        }
    }
}

impl Resolver {
    /// The type of the repo a use written in the C or C++ file `from` names.
    pub(super) fn c_type(&self, from: &str, written: &CUse) -> Option<u64> {
        self.c_types.type_of(from, written).map(|id| id as u64)
    }
}
