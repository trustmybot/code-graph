#!/bin/bash
# Definition text in a comment, a string, a here-document and a command's words, beside bodies tree-sitter-bash
# 0.25 cannot read: none of it defines a function.

noisy() {
  [ a b ]
  # comment_head() { :; }
  echo 'single_head() { :; }'
  echo "double_head() { :; }"
  cat <<EOT
heredoc_head() { :; }
function heredoc_keyword { :; }
EOT
  echo function word_head
}

function keyword_only {
  [ x y ]
}

function keyword_parens() {
  [ x y ]
}

last_one() { echo "last"; }
