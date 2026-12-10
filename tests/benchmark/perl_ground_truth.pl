# The ground truth for Perl's functions (trustmybot/tmb#141): PPI, a Perl parser written apart from
# the code graph's Perl rules.
#
# Takes the paths of the files to read as arguments and writes, for each, the named subs with a body
# PPI finds, as `qualified name@start line`:
#
#     {"version": "1.270", "files": {path: {"functions": ["Pkg::name@3", ...]} or {"error": "why"}}}
#
# It only parses: PPI::Document reads the text, and nothing here runs, compiles or loads the code
# it reads (no `perl -c`, no B::Deparse, no B::Xref, no eval of the text).
#
# A sub is a PPI::Statement::Sub with a block: a forward declaration (`sub name;`) has none, and an
# anonymous sub (`sub {...}`) is no PPI::Statement::Sub. A special block (BEGIN, END, INIT, CHECK,
# UNITCHECK, written with `sub` or without) is a PPI::Statement::Scheduled: Perl runs it, no code
# calls it, so it is no function. A sub's qualified name is the name it is written with when that
# holds `::`, else `Package::name` for the package in force where it is written: the `package`
# statement whose block holds it, or the last `package Name;` before it in its own block or a block
# around it. In package `main`, or with no package statement, the name is bare.
use strict;
use warnings;
use JSON::PP;
use PPI;

# The package in force where `$el` is written, walking out through the blocks around it.
sub package_of {
  my ($el) = @_;
  for (my $node = $el; $node; $node = $node->parent) {
    my $parent = $node->parent;
    return $parent->namespace if $parent && $parent->isa('PPI::Statement::Package');
    for (my $sib = $node->sprevious_sibling; $sib; $sib = $sib->sprevious_sibling) {
      return $sib->namespace if $sib->isa('PPI::Statement::Package') && !$sib->find_first('PPI::Structure::Block');
    }
  }
  return 'main';
}

# `main::name`, `::name` and a bare name in `main` are all the bare name.
sub qualified {
  my ($sub) = @_;
  my $name = $sub->name;
  $name = package_of($sub) . '::' . $name unless $name =~ /::/;
  $name =~ s/^(?:main)?:://;
  return $name;
}

my %files;
for my $path (@ARGV) {
  my $text;
  if (open(my $fh, '<', $path)) {
    local $/;
    $text = <$fh>;
  }
  if (!defined $text) {
    $files{$path} = { error => "cannot read $path: $!" };
    next;
  }
  my $doc = eval { PPI::Document->new(\$text, readonly => 1) };
  if (!$doc) {
    $files{$path} = { error => $@ || PPI::Document->errstr || 'PPI cannot parse it' };
    next;
  }
  my $subs = $doc->find(sub { $_[1]->isa('PPI::Statement::Sub') && !$_[1]->isa('PPI::Statement::Scheduled') && $_[1]->block }) || [];
  $files{$path} = { functions => [ map { qualified($_) . '@' . $_->line_number } @$subs ] };
}
print JSON::PP->new->canonical->encode({ version => "$PPI::VERSION", files => \%files });
