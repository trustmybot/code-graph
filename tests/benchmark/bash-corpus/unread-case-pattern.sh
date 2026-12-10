#!/bin/bash
# A case pattern with a glob and then a quoted part holding a blank, which tree-sitter-bash 0.25 lexes so the
# quotes after it pair wrongly.

take_flag() {
  case "$1" in
    --name=*' '*) shift ;;
    '--mode '*) shift ;;
  esac
  echo 'done with flags'
}

after_flag() {
  echo 'after'
}

function also_after { echo 'also'; }
