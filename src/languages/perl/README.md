# Perl

The code graph's rules for the files GitHub Linguist's list and rules call Perl (trustmybot/tmb#154): its endings, such as `.pl` and `.pm`, once Linguist's heuristics tell them from Prolog and Raku, and a file whose first line names perl. Perl has no grammar here; its rules are patterns ([perl/mod.rs](../../../rust/extract/src/perl/mod.rs)).

## What it reads

- Each named sub with a body is one function node, with the `#` comment block above it as its doc ([code.rs](../../../rust/extract/src/perl/code.rs) first sets aside what is not code). By Perl's own syntax (perlsub, perlmod, perlclass):
  - Its name is `Package::name` for the package in force where it is written: the block of a `package Name {…}` holding it, or the last `package Name;` before it in its own block or a block around it, until that block or the file ends. A sub written with its package, `sub Foo::bar {…}`, keeps that name. In package `main`, or with no package statement, the name is bare.
  - A named sub inside another sub's body is still a name of its package, so the file holds it.
  - A prototype, a signature or attributes change nothing. `AUTOLOAD {…}` and `DESTROY {…}` written without `sub` are subs too.
  - With the class feature, `class Name {…}` and `class Name;` are packages, and a `method name {…}` in one is a function, `Name::name`.
  - None: a forward declaration (`sub name;`), an anonymous sub (`sub {…}`), a special block (`BEGIN`, `END` and the like), and `sub` text in POD, a comment, a quoted string, a quote-like operator, a regex, a here-document, or after `__END__` or `__DATA__`.
- Each `use constant` is a constant node, one per key of a constant block.

## Second parser

[perl.test.ts](../../../tests/unit/perl.test.ts) builds the graph from its fixtures and matches its Perl functions, by qualified name and start line, one to one with those PPI finds ([perl_ground_truth.pl](../../../tests/benchmark/perl_ground_truth.pl)). PPI only parses; nothing runs or compiles the code it reads. The test skips when `perl -MPPI -e1` fails. PPI 1.270 does not read the class feature, so those forms are proven by expectations written in the test.
