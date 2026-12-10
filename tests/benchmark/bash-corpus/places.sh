#!/usr/bin/env bash
# Function definitions written inside other commands: bash makes each a function of the whole shell
# once its definition runs.
set -euo pipefail

outer() {
  inner() {
    deepest() { echo deep; }
    deepest
  }
  inner
  loop_inner() for f in "$@"; do echo "$f"; done
}

if [[ ${1:-} == on ]]; then
  in_if() { echo if; }
elif true; then
  in_elif() { echo elif; }
else
  in_else() { echo else; }
fi

for i in 1 2; do
  in_for() { echo "$i"; }
done

while read -r line; do
  in_while() { echo "$line"; }
done </dev/null

until true; do in_until() { :; }; done

( in_subshell() { echo sub; } )
{ in_group() { echo group; }; }

case ${2:-} in
  start) in_case() { echo start; } ;;
  *) ;;
esac

result=$(in_substitution() { echo sub; }; in_substitution)
true && in_and() { :; }
false || in_or() { :; }
echo "$result" | { in_pipe() { :; }; in_pipe; }
