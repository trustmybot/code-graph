#!/bin/sh
# A for loop with no in list, its do on the next line, and a [ command with two operands and no operator,
# which tree-sitter-bash 0.25 reads as a test expression it cannot parse.

first_words () {
for word
do
    echo "$word"
done
}

compare_each () {
for word
do
    [ 1 $word 2 ] && echo "match"
done
}

compare_twice () {
for word in "$@"
do
    [ 2 $word 1 ] && echo "match"
done ; echo
} # after the body

compare_each 3 -lt
