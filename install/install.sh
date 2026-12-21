#!/bin/sh
# Installs the code-graph command on macOS or Linux from a GitHub release of trustmybot/code-graph,
# with no npm or Node (docs/RELEASE.md, "The release assets"):
#   curl -fsSL https://github.com/trustmybot/code-graph/releases/latest/download/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --dev
#   curl -fsSL .../install.sh | sh -s -- --version 0.1.0-dev.18.gh52
# It downloads this machine's archive, code-graph-<target>.tar.gz, and SHA256SUMS from the release,
# checks the archive against its line, unpacks it into <prefix>/lib/code-graph/<version>/, points
# <prefix>/lib/code-graph/current at that folder and links <prefix>/bin/code-graph to
# current/code-graph. It never edits a shell profile.
set -eu

REPO="trustmybot/code-graph"
SUPPORTED="darwin-arm64, darwin-x64, linux-x64-gnu, linux-arm64-gnu, linux-x64-musl"

usage() {
  cat <<EOF
Install the code-graph command from a GitHub release of $REPO.

usage: install.sh [--version X | --dev] [--prefix DIR] [--base-url URL] [--api-url URL]

  --version X     install the release tagged vX, such as 0.1.0-dev.18.gh52
  --dev           install the newest dev prerelease
                  (with neither, the latest stable release)
  --prefix DIR    install into DIR/lib/code-graph and link DIR/bin/code-graph
                  (default: \$HOME/.local)
  --base-url URL  download the release assets from URL/<tag>/ instead of
                  https://github.com/$REPO/releases/download
  --api-url URL   look up the latest or newest dev release at URL instead of
                  https://api.github.com/repos/$REPO
  --help          print this help

Supported targets: $SUPPORTED.
EOF
}

die() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

version=""
dev=0
prefix="${HOME:-}/.local"
base_url="https://github.com/$REPO/releases/download"
api_url="https://api.github.com/repos/$REPO"

# The value of an option that takes one, or a usage error when it is missing.
need_value() {
  [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value; see --help"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) need_value "$@"; version="$2"; shift 2 ;;
    --version=*) version="${1#--version=}"; shift ;;
    --dev) dev=1; shift ;;
    --prefix) need_value "$@"; prefix="$2"; shift 2 ;;
    --prefix=*) prefix="${1#--prefix=}"; shift ;;
    --base-url) need_value "$@"; base_url="$2"; shift 2 ;;
    --base-url=*) base_url="${1#--base-url=}"; shift ;;
    --api-url) need_value "$@"; api_url="$2"; shift 2 ;;
    --api-url=*) api_url="${1#--api-url=}"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option $1; see --help" ;;
  esac
done

[ -n "$version" ] && [ "$dev" -eq 1 ] && die "--version and --dev pick the release two ways; give one"
[ -n "$prefix" ] || die "no prefix: HOME is not set, so give --prefix DIR"

# The release target of this machine, as the archives name it.
detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
  esac
  case "$os" in
    Darwin)
      case "$arch" in
        arm64 | x64) echo "darwin-$arch"; return ;;
      esac
      ;;
    Linux)
      libc=gnu
      if [ -e /etc/alpine-release ] || (ldd --version 2>&1 | grep -qi musl); then libc=musl; fi
      case "$arch-$libc" in
        x64-gnu | arm64-gnu | x64-musl) echo "linux-$arch-$libc"; return ;;
      esac
      ;;
  esac
  die "no code-graph build for $os $(uname -m)${libc:+ ($libc)}; the supported targets are $SUPPORTED"
}

# Downloads URL to FILE with curl, or wget when curl is missing; fails quietly so the caller can explain.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    die "neither curl nor wget is installed; install one and run install.sh again"
  fi
}

# The tag of the newest prerelease in a GitHub API release list, newest first; empty when none.
# Each release's own tag_name comes before its prerelease field, and no nested object has either.
newest_prerelease() {
  tr ',{}' '[\n*]' <"$1" | awk '
    /"tag_name"[[:space:]]*:/ { tag = $0; sub(/^[^:]*:[[:space:]]*"/, "", tag); sub(/".*$/, "", tag) }
    /"prerelease"[[:space:]]*:[[:space:]]*true/ { if (tag != "") { print tag; exit } }
  '
}

# The tag_name of a GitHub API release object; empty when none.
tag_of() {
  tr ',{}' '[\n*]' <"$1" | awk '
    /"tag_name"[[:space:]]*:/ { tag = $0; sub(/^[^:]*:[[:space:]]*"/, "", tag); sub(/".*$/, "", tag); print tag; exit }
  '
}

target="$(detect_target)"
archive="code-graph-$target.tar.gz"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/code-graph-install.XXXXXX")"
staging=""
cleanup() {
  rm -rf "$tmp"
  if [ -n "$staging" ]; then rm -rf "$staging"; fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

if [ -n "$version" ]; then
  tag="v$version"
elif [ "$dev" -eq 1 ]; then
  fetch "$api_url/releases" "$tmp/releases.json" || die "could not list the releases at $api_url/releases"
  tag="$(newest_prerelease "$tmp/releases.json")"
  [ -n "$tag" ] || die "$REPO has no dev prerelease yet; give a version with --version X"
else
  if ! fetch "$api_url/releases/latest" "$tmp/latest.json"; then
    die "found no stable release of code-graph at $api_url/releases/latest; until the first one, install the newest dev build with --dev, or a release with --version X"
  fi
  tag="$(tag_of "$tmp/latest.json")"
  [ -n "$tag" ] || die "the latest release at $api_url/releases/latest names no tag; install with --dev or --version X instead"
fi
version="${tag#v}"
# The version names a folder that is replaced whole, so it must be a SemVer-like name and nothing else.
case "$version" in
  [0-9]*) ;;
  *) die "release tag $tag is not v<version>, such as v0.1.0" ;;
esac
case "$version" in
  *[!0-9A-Za-z.+-]* | *..*) die "release tag $tag is not v<version>, such as v0.1.0" ;;
esac

fetch "$base_url/$tag/$archive" "$tmp/$archive" || die "could not download $base_url/$tag/$archive: is $tag a release of $REPO?"
fetch "$base_url/$tag/SHA256SUMS" "$tmp/SHA256SUMS" || die "could not download $base_url/$tag/SHA256SUMS"

# The archive's own line, in either of sha256sum's text and binary forms.
grep -E "^[0-9a-fA-F]{64} [ *]$archive\$" "$tmp/SHA256SUMS" >"$tmp/archive.sha256" || true
[ -s "$tmp/archive.sha256" ] || die "SHA256SUMS of $tag has no line for $archive; nothing was installed"
if command -v sha256sum >/dev/null 2>&1; then
  check_sum() { sha256sum -c archive.sha256; }
elif command -v shasum >/dev/null 2>&1; then
  check_sum() { shasum -a 256 -c archive.sha256; }
else
  die "neither sha256sum nor shasum is installed, so the download cannot be checked; nothing was installed"
fi
(cd "$tmp" && check_sum >/dev/null 2>&1) || die "$archive does not match its SHA-256 in SHA256SUMS of $tag; nothing was installed"

mkdir -p "$prefix/lib/code-graph" "$prefix/bin"
prefix="$(cd "$prefix" && pwd)"
lib="$prefix/lib/code-graph"
staging="$(mktemp -d "$lib/.install.XXXXXX")"
tar -xzf "$tmp/$archive" -C "$staging" || die "could not unpack $archive; nothing was installed"
[ -f "$staging/code-graph-$target/code-graph" ] || die "$archive holds no code-graph-$target/code-graph; nothing was installed"

rm -rf "${lib:?}/$version"
mv "$staging/code-graph-$target" "$lib/$version"
rm -f "$lib/current"
ln -s "$version" "$lib/current"
rm -f "$prefix/bin/code-graph"
ln -s "$lib/current/code-graph" "$prefix/bin/code-graph"

echo "Installed code-graph $version ($target) into $lib/$version"
echo "Linked $prefix/bin/code-graph"
case ":${PATH:-}:" in
  *":$prefix/bin:"*) ;;
  *)
    echo "$prefix/bin is not on your PATH; add this line to your shell profile:"
    # The line is printed for the user to copy, with $PATH left unexpanded.
    # shellcheck disable=SC2016
    printf '  export PATH="%s:$PATH"\n' "$prefix/bin"
    ;;
esac
