#!/bin/bash
# Every way bash writes a function definition, read by the code graph and by shfmt alike.

greet() { echo "hi $1"; }
function plain { echo plain; }
function both() { echo both; }
function spaced () { echo spaced; }
gap ()
{
  echo gap
}
function later
{
  echo later
}
sub() ( cd /tmp && pwd )
cond() if [[ -n $1 ]]; then echo yes; else echo no; fi
check() [[ -n $1 ]]
sum() (( $1 + 1 ))
each() for x in "$@"; do echo "$x"; done
spin() while false; do :; done
count() until true; do :; done
pick() case $1 in a) echo a ;; *) echo other ;; esac
menu() select x in a b; do break; done
steps() for ((i = 0; i < 2; i++)); do echo "$i"; done
one() { :; }; two() { :; }
my-name() { :; }
my.name() { :; }
my:name() { :; }
ns::name() { :; }
quiet() { echo quiet; } >/dev/null 2>&1
twice() { echo first; }
twice() { echo second; }
