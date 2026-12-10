#!/bin/sh
# Text that only looks like a function definition: none of it defines one.

cat <<EOT
heredoc_fn() { :; }
function heredoc_kw { :; }
EOT

cat <<-'RAW'
	raw_fn() { :; }
	RAW

echo 'single_fn() { :; }'
echo "double_fn() { :; }"
echo "function quoted_kw { :; }"
# comment_fn() { :; }
echo function word_fn
array=(one two)
call_only "${array[@]}"
x="$(printf '%s' 'paren_fn() { :; }')"
real() { echo "$x"; }
