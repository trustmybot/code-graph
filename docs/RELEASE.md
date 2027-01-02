# Releasing

For maintainers: how a build of `@trustmybot/code-graph` moves from `dev` to an rc (release candidate) to stable as GitHub releases of trustmybot/code-graph. The page states only what the workflows in `.github/workflows` do. The channels, the tag style and the rules are trustmybot/tmb's; code-graph keeps its releases on its own repo instead of a releases repo, and publishes nothing to npm, so a release needs no npm account, login or token.

```mermaid
flowchart TD
    PR["pull request, ci.yml's test check"] -->|"squash merge"| DEV["dev branch"]
    DEV -->|"every push"| DR["dev-release.yml"]
    DR --> DC["GitHub prerelease vX.Y.Z-dev.n"]
    DEV -->|"started by hand"| RH["release.yml's checks, releasing nothing"]
    RH -->|"passed, or an admin's bypass"| RT["tag vX.Y.Z-rc.N on that commit"]
    RT --> RW["release.yml, running no check"]
    RH -->|"its packages, kept 90 days"| RW
    RW --> RC["GitHub prerelease vX.Y.Z-rc.N"]
    RC --> ST["tag vX.Y.Z on the rc's commit"]
    ST --> RW
    RW --> SC["GitHub release vX.Y.Z"]
```

## 1. Three channels as GitHub releases

**A push to `dev` releases a dev build. An rc or a stable release is released only by its tag.** Each channel is a GitHub release of trustmybot/code-graph, tagged `v<version>`, holding the same assets (section 3b): a tarball of `@trustmybot/code-graph`, a tarball of each of its platform packages (section 3a), all at one version, and a checksum file over them.

| Channel | Version | Made by | On GitHub | Install |
|---|---|---|---|---|
| dev | `X.Y.Z-dev.<n>.gh<PR>`; after an rc of `X.Y.Z`, `X.Y.Z-rc.N.dev.<n>.gh<PR>` | a push to `dev` (`dev-release.yml`) | a prerelease tagged `v<version>`, never marked latest | `npm install -g https://github.com/trustmybot/code-graph/releases/download/v0.2.0-dev.7.gh41/trustmybot-code-graph-0.2.0-dev.7.gh41.tgz` |
| rc | `X.Y.Z-rc.N` | a pushed tag `vX.Y.Z-rc.N` (`release.yml`) | a prerelease, never marked latest | `npm install -g https://github.com/trustmybot/code-graph/releases/download/v0.2.0-rc.1/trustmybot-code-graph-0.2.0-rc.1.tgz` |
| stable | `X.Y.Z` | a pushed tag `vX.Y.Z` (`release.yml`) | a release, marked latest only when it is the highest version | `npm install -g https://github.com/trustmybot/code-graph/releases/download/v0.2.0/trustmybot-code-graph-0.2.0.tgz` |

A person installs the main tarball's URL, `https://github.com/trustmybot/code-graph/releases/download/v<version>/trustmybot-code-graph-<version>.tgz`, with npm, pnpm, yarn or Bun; the package manager then fetches this platform's tarball from the same release (section 3b). The `code-graph` program is the Rust binary from this platform's package, an optional dependency, run by a Node launcher (`bin/code-graph.js`), so the command needs no Bun.

- **Example 1.** A pull request is squash-merged into `dev`. A new dev prerelease appears; the rc and stable releases do not change.
- **Example 2.** A maintainer pushes the tag `v0.2.0-rc.1`. GitHub gets the prerelease `v0.2.0-rc.1` with its assets.
- **Edge case.** A commit lands on a branch other than `dev`, with no tag. Nothing is released.
- **Edge case.** The placeholder packages already on npm under `@trustmybot` are not code-graph's builds; no workflow publishes to npm.

## 1a. What runs when

**A push to `dev` or `main` runs static checks and lint, a pull request adds the tests its change reaches, and `release.yml` runs everything, started by hand before an rc tag. The rc and stable tags inherit that run's result and run no check again.**

| Event | Workflow | What runs |
|---|---|---|
| a push to `dev` or `main` | `ci.yml`, jobs `static` and `test`, on Linux | Typecheck, the import boundaries, `cargo fmt --check`, `tests/lint` and the link check. No other test, no build of the Rust core, no language tool. A push to `dev` also makes the dev build (section 2). |
| a pull request | `ci.yml`, on Linux, several jobs side by side | The same, and the tests `bun run test:changed origin/<base>` picks, with only what they need built or installed. |
| a run started by hand before an rc tag (section 4) | `release.yml` (section 3) | The whole `bun test`; the Rust core's formatting, clippy and tests on Linux and macOS; each language tool, the tests of the crate that runs them and `install.ps1` on Windows; the six packages, `alpine`'s in its container. Nothing is released. |
| a tag `vX.Y.Z-rc.N` or `vX.Y.Z` | `release.yml` (section 3) | No check: the release alone, from the packages of the passed run on the tag's commit. Only when those are gone, the six packages are built and smoke-tested again. |

The jobs of `ci.yml`. `test` is the one check the rulesets require:

| Job | Waits for | What it does |
|---|---|---|
| `static` | nothing | Static checks and lint. The one job beside `test` that a push to `dev` or `main` runs. |
| `pick` | nothing | Picks the tests, and says which jobs below have something to run. |
| `core` | `pick` | Builds the Rust core once, the addon and the command, and hands them on as an artifact. Skipped when no picked test needs it. |
| `crates` | `pick` | The `cargo test` of each changed crate (`--crates`). Skipped when none changed. |
| `shard 1/4` to `shard 4/4` | `pick`, `core` | The picked bun tests, each file in exactly one shard (`--shard 2/4`). A small pick makes fewer shards. |
| `test` | all of them | Always runs. Passes only when each job succeeded, or was skipped because the pick had nothing for it. |

- **The shards** are spread by the script's `SECONDS`, how long each slow test file took on GitHub's runner. A file is never split, so the slowest one sets how soon the checks can end: `tests/unit/typescript/compiler-failures-node.test.ts`, or its twin on Bun, about 5 minutes each. Update a time when a file grows slow; a wrong one costs time, never a test.
- **The build of the Rust core** leaves out link-time optimization (`CARGO_PROFILE_RELEASE_*` in the `core` job), as nobody installs it. The packages of a release keep the profile of `rust/Cargo.toml`. A shard never builds: `CODE_GRAPH_HANDED_OVER_BUILD` makes a build started there fail, saying why.
- **The cache** keeps Cargo's registry and the dependencies' builds, by runner image, profile, pinned toolchain and `Cargo.lock` (the `cargo-cache` action). The repo's own crates are removed from it and always built from the checkout.
- **A newer push** to a pull request cancels its older run. A push to `dev` or `main` cancels none.

[scripts/test-changed.ts](../scripts/test-changed.ts) picks a pull request's tests from the files changed since the merge base, and prints each with why; `--list` prints and runs nothing.

| Changed | Runs |
|---|---|
| a crate of `rust/` | Its own `cargo test -p`, not its dependents', and the bun tests its row of the script's `COVERS` table names. |
| a folder of `src/languages`, `src/native`, a workflow, an installer | The bun tests its row names. |
| a file of `src/`, `scripts/` or a helper under `tests/` | The tests that import it. |
| a test file | Itself. |
| a frozen answer or a fixture | The tests that read it. |
| what any test can depend on, such as `package.json`, `Cargo.lock` or `tests/lib` | The script's `FIXED_SET`. |

A crate or a language folder without a row fails `tests/lint`, so add the row with the folder. So does a test file of `tests/unit` that no row, import, fixture or fixed set reaches: name it in the row of the code it tests, or in the script's `LEFT_OUT` with the reason.

- **Example.** A pull request changes `rust/read/src/near.rs`. It runs `cargo test -p code-graph-read` and `tests/unit/near-names.test.ts`.
- **Edge case.** Only prose changed. No test is picked, unless the page has a row because a test reads it, as `docs/USAGE.md` has, and the link check still runs.
- **Edge case.** A change breaks a test that its own rows, imports and fixtures do not lead to. The pull request passes, and the `test` job of `release.yml` fails, in the run by hand before the rc tag. Fix it on `dev`, and add the test to the row if the change should have reached it.
- **Edge case.** clippy, the tests on macOS and all the tests on Windows run only in `release.yml`'s run by hand, so what they find shows first there, before the rc tag (section 4).

## 2. Every push to `dev` makes a dev build

**Each push to `dev` runs `dev-release.yml`, which builds the six platform packages (section 3a), names the build with `scripts/dev-version.ts` and creates a GitHub prerelease tagged `v<dev version>` on the pushed commit, never marked latest, holding the assets (section 3b).** A maintainer can also start the run by hand on `dev`; started on another branch, it releases nothing. A newer push cancels a run still in progress. The run holds no test suite (section 1a). Of the six packages it runs only the two Linux glibc ones (section 3a). Its `publish` job has `contents: write` and nothing more.

| Part | Means |
|---|---|
| `X.Y.Z` | The version in `package.json`. |
| `rc.N` | The highest rc of `X.Y.Z` in the commit's history. Before the first one the version is `X.Y.Z-dev.<n>.gh<PR>`. |
| `<n>` | The count of first-parent commits on `dev` since the highest stable `vX.Y.Z` tag in the commit's history: one per merged pull request. rc and dev tags do not restart it. When a stable tag set on an earlier commit would count a build lower than the last one of the same `X.Y.Z` or `X.Y.Z-rc.N`, `n` is one more than that build's. `n` orders builds. |
| `gh<PR>` | The pull request whose merge produced the build, read from the commit subject. It is a label, not an order. |

**By SemVer, a dev build sorts above every release in its commit's history and below the next one.** Only tags in that history count, not every tag of the repo.

- **Example 1.** `0.2.0-dev.7.gh41` is the seventh merge to `dev` since the last stable tag, and pull request 41 produced it. No rc of `0.2.0` exists yet. Its prerelease is tagged `v0.2.0-dev.7.gh41`.
- **Example 2.** `v0.2.0-rc.1` is tagged on that commit, and pull request 42 is merged next. Its build is `0.2.0-rc.1.dev.8.gh42`. The order is `0.2.0-dev.7.gh41`, `0.2.0-rc.1`, `0.2.0-rc.1.dev.8.gh42`, `0.2.0-rc.2`, `0.2.0`.
- **Edge case.** `v0.2.0` is released and `package.json` still says `0.2.0`, or the history holds any release of a higher version. No build of `0.2.0` could sort above it, so the run fails and releases nothing: `package.json is at 0.2.0 but v0.2.0 is already released: move package.json to the next version`. Do that through a pull request.
- **Edge case.** A commit subject names no pull request. The build omits `.gh<PR>`.
- **Edge case.** The workflow's own token creates the dev tag, through `gh release create --target`, and GitHub starts no workflow from an event that token made, so a dev tag starts no `release.yml` run. `release.yml` leaves out tags of both dev forms too, so one pushed by hand starts none either. In a run, `release-rules.ts channel` would refuse the tag, which is neither `vX.Y.Z` nor `vX.Y.Z-rc.N`; `release-rules.ts` and `dev-version.ts` ignore dev tags everywhere else too.
- **Edge case.** A run for a version whose prerelease already exists fails at `gh release create`: a released version is never replaced.

## 3. Tags: `vX.Y.Z-rc.N` and `vX.Y.Z`

**`release.yml` runs on every pushed tag but a dev build's (section 2). The tag names the version, without its `v`; package.json is set from it in the job, and nothing reads the version package.json had. A tag runs no check: it inherits the result and the packages of the run by hand that passed on its commit. Started by hand, `release.yml` runs every check and build and releases nothing.**

| Job | Runs on | What it does |
|---|---|---|
| `version` | both | On a tag alone: `bun scripts/release-rules.ts channel <tag>` reads the version and the channel, and fails on any other tag; `check-stable` holds a stable tag to its rc (section 5); `inherit` finds what the tag inherits (below). A failure stops the release. |
| `test` | a run by hand | The whole suite on the run's commit: typecheck, boundary lint, `bun test`, link check. |
| `native` | a run by hand | The Rust core's tests on `ubuntu-latest` (`native-tests.yml`): formatting, clippy, every crate's tests, and the addon's. |
| `native-macos` | a run by hand | The same tests on `macos-latest`. Their result shows on the run, which passes without it, because GitHub often has no Apple Silicon machine free. |
| `install-windows` | a run by hand | The tests of `install.ps1` on `windows-latest` (section 3b). |
| `windows` | a run by hand | The language tools on `windows-latest` (`windows-tests.yml`): each one of type-based resolution (the TypeScript compiler, Pyrefly, ty, Go, javac, rust-analyzer, and clangd for C and C++) indexes a small repo and must resolve a call into another file (`tests/unit/native/language-tools.test.ts`); then the cargo tests of `rust/tools`. A step that fails stops no other, so one run shows every tool's result, with the layer's notes. The rest of the suite does not run on Windows. |
| `build` | a run by hand; a tag only when no passed run's packages are left | The six platform packages, one job per target, every one but `darwin-arm64` smoke-tested (section 3a). They are kept 90 days, the repo's maximum. A failure on a tag stops the release. |
| `publish` | a tag | Takes the packages of the run `inherit` found, or `build`'s when it ran. Sets the tag's version on all seven packages and packs the assets (section 3b), asks `check-stable` and `inherit` again (section 4), then creates the tag's GitHub release on this repo holding them, with notes made by `release-rules.ts notes` (section 5): a prerelease for an rc. |
| `move-main` | a stable tag | Fast-forwards `main` to the tag's commit, once `publish` succeeded. |

**What a tag inherits.** `inherit` looks for the newest run by hand of `release.yml` that passed on exactly the tag's commit.

- **A run passed** when each of its jobs succeeded. Only `native-macos` may have failed, been cancelled or still wait; `publish` and `move-main` are skipped in it. The run's own conclusion does not count, and a job that is missing is no pass.
- **An rc tag** without a passed run is refused, unless an admin bypasses the checks (section 4 says what a bypass needs). A bypassed tag's packages are always built on the tag.
- **A stable tag** needs its rc (section 5) and proof on its own commit: a passed run by hand, or a run of `release.yml` that the push of an rc tag of its version started there and whose `publish` job succeeded. That run was itself held to the checks or to an admin's bypass, so a bypassed rc counts. With neither, the tag is refused.
- **The packages** hold no version, so one build serves the rc and the stable release. When the passed run's packages expired, `build` makes them again.
- **An answer of GitHub** that fails or cannot be read refuses the tag. Re-run the tag's run once GitHub answers.

- **Example 1.** The tag `v0.2.0-rc.1` is pushed. Its commit has a passed run by hand, so only `version` and `publish` run. GitHub gets the prerelease `v0.2.0-rc.1`, holding `trustmybot-code-graph-0.2.0-rc.1.tgz`, the six platform tarballs, the six archives, `install.sh`, `install.ps1` and `SHA256SUMS`.
- **Example 2.** A tag is neither `vX.Y.Z` nor `vX.Y.Z-rc.N`, such as `v0.2` or `release-1`. The `version` job fails and nothing is released.
- **Example 3.** The same tag is pushed again. Its release already exists, so the run fails at `gh release create` and the release keeps its assets.
- **Edge case.** A run is started by hand on a tag's ref instead of a branch. It releases nothing and moves nothing either.

## 3a. The platform packages

**The main package holds no native code: each platform's addon (`code-graph.<target>.node`), `code-graph` binary and `typescript-process.js` with its wasm files ship in a platform package, `@trustmybot/code-graph-<target>`, which the main package names as an optional dependency.** The package manager installs only the one whose `os`, `cpu` and `libc` match the machine. The six builds live in one reusable workflow, `build-packages.yml`, which `dev-release.yml` and `release.yml` call, and they release all six with the same `publish` steps. A pull request builds no package, so a target that does not build shows first on the dev release after the merge.

**A dev release and a run of `release.yml` by hand build all six packages, and run only some of them. A tag normally builds none (section 3).** To run a package is to run its binary's `--help`, then `bun scripts/smoke-package.ts <target>`.

| Package | Built on | Run on a dev release | Run when `release.yml` builds it |
|---|---|---|---|
| `darwin-arm64` | `macos-15-intel`, compiled for `aarch64-apple-darwin` | no | no |
| `darwin-x64` | `macos-15-intel` | no | yes |
| `linux-x64-gnu` | `ubuntu-latest` | yes | yes |
| `linux-arm64-gnu` | `ubuntu-24.04-arm` | yes | yes |
| `linux-x64-musl` | an `alpine` container on `ubuntu-latest` | no | yes |
| `win32-x64-msvc` | `windows-latest` | no | yes |

`darwin-arm64` is built with `bun scripts/build-package.ts darwin-arm64 --cross-macos`, so no release waits for an Apple Silicon machine. The flag lets a Mac build the macOS target of the other cpu; any other foreign target is refused with it too. An Intel Mac cannot run the result, so the script signs the addon and the binary ad hoc, then checks that each is Mach-O for the one architecture (`lipo -archs`) and that its signature is valid (`codesign -v`): Apple Silicon refuses an unsigned program. The Rust core's tests in `native-macos` are the only ones that run on Apple Silicon.

| Job | What it does |
|---|---|
| `build` | `build-packages.yml`: one job per target, on the machine the table above names. It installs the Rust toolchain `rust/rust-toolchain.toml` pins and runs `bun scripts/build-package.ts <target>` (the addon, the binary and the script into `npm/<target>`). Where the package is run, it runs the binary's `--help`, then `bun scripts/smoke-package.ts <target>`: the binary indexes a one-file git repo it makes, and Node loads the package's addon and finds a function in that graph. It then uploads `npm/<target>` as an artifact, kept one day for `dev-release.yml` and 90 days for `release.yml`. |
| `publish` | Needs every `build`, or in `release.yml` the packages of a passed run (section 3). Downloads the six folders into `npm/`, runs `bun scripts/set-version.ts <version>` (the version of the main package, of each `npm/<target>/package.json` and of each optional dependency, there and in `bun.lock`), checks with `bun scripts/build-package.ts verify` that each folder holds its addon, binary and script, builds `dist/` with `bun scripts/build-package.ts dist`, then makes the assets and the GitHub release (section 3b). |

The workflows use only GitHub-owned actions (`actions/*`), `oven-sh/setup-bun` and the repo's own reusable workflows (`build-packages.yml`, `native-tests.yml`, `windows-tests.yml`) and composite actions (`test-tools`, `cargo-cache`), which the repo's Actions policy allows; Rust is installed with the runner's own `rustup`, and in the Alpine container with Alpine's.

- **Example.** A push to `dev` builds `0.2.0-dev.7.gh41`. The prerelease `v0.2.0-dev.7.gh41` gets `trustmybot-code-graph-darwin-arm64-0.2.0-dev.7.gh41.tgz` and the five other platform tarballs, and `trustmybot-code-graph-0.2.0-dev.7.gh41.tgz`, whose optional dependencies are those six tarballs' URLs in the same release.
- **Edge case.** One target fails to build. No release is made, so no main tarball names a platform tarball that is missing.

## 3b. The release assets

**Every release, of every channel, holds the same sixteen assets: the `npm pack` tarball of each of the six platform packages, `trustmybot-code-graph-<target>-<version>.tgz`; the tarball of the main package, `trustmybot-code-graph-<version>.tgz`; an archive of each platform package's files, `code-graph-<target>.tar.gz`, or `code-graph-<target>.zip` for `win32-x64-msvc`; `install.sh`, the installer for macOS and Linux below; `install.ps1`, its Windows twin; and `SHA256SUMS`, the SHA-256 of the seven tarballs, the six archives, `install.sh` and `install.ps1` in `sha256sum` format, the name trustmybot/tmb's releases use.** No npm registry holds the platform packages, so before the main package is packed, `bun scripts/release-assets.ts point <version>` sets each of its optional dependencies to that platform tarball's URL in the same release:

```
https://github.com/trustmybot/code-graph/releases/download/v<version>/trustmybot-code-graph-<target>-<version>.tgz
```

The checked-in `package.json` keeps npm-style versions (`"@trustmybot/code-graph-darwin-arm64": "0.2.0"`); only the release job rewrites it.

The archives install the `code-graph` command without npm or Node. Their names carry no version, so each release's archive of a target is at `https://github.com/trustmybot/code-graph/releases/download/<tag>/code-graph-<target>.tar.gz` (`.zip` for Windows). Each holds one top folder, `code-graph-<target>/`, with every file of the platform package `npm/<target>/`:

```
code-graph-<target>/
  code-graph                  the binary; code-graph.exe on Windows, executable in the tar
  code-graph.<target>.node    the native addon, which tmb loads by path through CODE_GRAPH_ADDON
  typescript-process.js       the TypeScript compiler's process
  *.wasm                      the wasm files typescript-process.js loads
  package.json                the platform package's, at the release's version
```

The binary holds no release version, so that one build serves an rc and the stable release. `code-graph --version` and the binary's MCP server (`serverInfo.version`) read it from the `package.json` in the binary's own folder, which `scripts/set-version.ts` sets, so the archives hold that file as the npm packages do. Without it, the binary prints its crate's version, marked `(local build)`, and its MCP server reports that version without the mark. The package's own server (`createServer`, `serveTools`) runs in the host's process and reports the version of the package's `package.json`.

After `npm pack` writes the seven tarballs into one folder, `bun scripts/release-assets.ts archive <folder>` packs each verified `npm/<target>/` into it with `tar` or `zip`, keeping each file's mode, and `install/install.sh` and `install/install.ps1` are copied in beside them. Then `sha256sum` writes `SHA256SUMS` over the tarballs, the archives and both installers, `bun scripts/release-assets.ts check <version> <folder>` fails unless the folder holds exactly the sixteen assets, and `gh release create` attaches them all.

- **Example.** For `0.2.0-rc.1`, `package.json` in the packed main tarball names `@trustmybot/code-graph-linux-x64-musl` at `https://github.com/trustmybot/code-graph/releases/download/v0.2.0-rc.1/trustmybot-code-graph-linux-x64-musl-0.2.0-rc.1.tgz`.
- **Example.** To check a download: fetch `SHA256SUMS` from the same release and run `sha256sum --check --ignore-missing SHA256SUMS` in the folder of the tarballs or archives.
- **Example.** On Linux x64 with glibc, `code-graph-linux-x64-gnu.tar.gz` unpacks to `code-graph-linux-x64-gnu/code-graph`, which runs as it is.
- **Edge case.** npm names a tarball differently from the release's asset list. `release-assets.ts check` fails, naming what is missing and what is extra, and no release is made.

`install.sh` installs the `code-graph` command on macOS or Linux from a release, with no npm or Node; it lives in this repo as `install/install.sh` and is plain POSIX `sh`, clean under `shellcheck -s sh`:

```
curl -fsSL https://github.com/trustmybot/code-graph/releases/latest/download/install.sh | sh
curl -fsSL https://github.com/trustmybot/code-graph/releases/latest/download/install.sh | sh -s -- --dev
curl -fsSL https://github.com/trustmybot/code-graph/releases/latest/download/install.sh | sh -s -- --version 0.1.0-dev.18.gh52
```

| Step | What it does |
|---|---|
| Target | `uname` picks `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`, `linux-arm64-gnu` or `linux-x64-musl` (musl when `ldd --version` mentions musl or `/etc/alpine-release` exists); any other machine is refused, naming the five. |
| Tag | `--version X` installs `vX`; `--dev` the newest prerelease the GitHub API lists at `repos/trustmybot/code-graph/releases`; neither, the API's `releases/latest`, which fails naming `--dev` when it finds no stable release. |
| Download | `code-graph-<target>.tar.gz` and `SHA256SUMS` from `<base-url>/<tag>/`, with `curl`, or `wget` when `curl` is missing. |
| Check | The archive's line in `SHA256SUMS`, with `sha256sum -c` or `shasum -a 256 -c`; a mismatch or a missing line stops it with nothing installed. |
| Install | Unpacks into `<prefix>/lib/code-graph/<version>/`, replacing that folder whole, points `<prefix>/lib/code-graph/current` at it and links `<prefix>/bin/code-graph` to `current/code-graph`. Earlier version folders stay. |
| PATH | Prints where it installed and, when `<prefix>/bin` is not on `PATH`, the line to add; it never edits a shell profile. |

Its options: `--prefix DIR` (default `$HOME/.local`), `--base-url URL` in place of `https://github.com/trustmybot/code-graph/releases/download` and `--api-url URL` in place of `https://api.github.com/repos/trustmybot/code-graph`, for a mirror and for `tests/unit/release/install-sh.test.ts`, which serves fixture releases locally, and `--help`.

`install.ps1` is `install.sh`'s twin for Windows, `win32-x64-msvc`, in Windows PowerShell 5.1 and PowerShell 7; it lives in this repo as `install/install.ps1`:

```
irm https://github.com/trustmybot/code-graph/releases/latest/download/install.ps1 | iex
& ([scriptblock]::Create((irm https://github.com/trustmybot/code-graph/releases/latest/download/install.ps1))) -Dev
& ([scriptblock]::Create((irm https://github.com/trustmybot/code-graph/releases/latest/download/install.ps1))) -Version 0.1.0-dev.18.gh52
```

| Step | What it does |
|---|---|
| Target | Only `win32-x64-msvc`: a machine whose processor is not `AMD64` is refused, naming it. |
| Tag | As `install.sh`: `-Version X`, `-Dev`, or the API's `releases/latest`, which fails naming `-Dev` when it finds no stable release. |
| Download | `code-graph-win32-x64-msvc.zip` and `SHA256SUMS` from `<BaseUrl>/<tag>/`; a `file:///` URL is read from disk. |
| Check | The zip's line in `SHA256SUMS` against `Get-FileHash -Algorithm SHA256`; a mismatch or a missing line stops it with nothing installed. |
| Install | Unpacks into `<InstallDir>\<version>\`, replacing that folder whole, points the directory junction `<InstallDir>\current` at it and writes `<InstallDir>\bin\code-graph.cmd`, which runs `current\code-graph.exe` with all its arguments. A junction and a cmd shim need no administrator or symbolic-link right. |
| PATH | Adds `<InstallDir>\bin` to the user's `PATH` (HKCU) when it is not there, and says so; with `-NoModifyPath` it prints the folder to add instead. |

Its options: `-InstallDir DIR` (default `$env:LOCALAPPDATA\code-graph`), `-BaseUrl URL` and `-ApiUrl URL` as `install.sh`'s `--base-url` and `--api-url`, `-NoModifyPath` and `-Help`. A failure prints one line and, run as a file, exits 1; run with `irm | iex`, it leaves the PowerShell session open. `tests/install/install-ps1.tests.ps1` installs fixture releases from disk with it, and the `install-windows` job of `release.yml`'s run by hand runs that test on `windows-latest` in PowerShell 7 and Windows PowerShell 5.1, after PSScriptAnalyzer when the runner image has it.

## 4. Cut an rc, then stable

**There is no rc branch: an rc is the tag `vX.Y.Z-rc.N` on a `dev` commit, and stable is the tag `vX.Y.Z` on a released rc's commit.** Before the first rc of a version, run `bun scripts/set-version.ts X.Y.Z` on `dev` and merge the change through a pull request, so dev builds carry the version being prepared. The script sets every file that names the version, `bun.lock` included; nothing is edited by hand. After a stable release, dev builds fail until it names a later version (section 2).

**Before an rc tag, run the release checks by hand on `dev`, wait for them to pass, and tag the commit they ran on, not a later one.** The tag is refused when no run passed on its commit (section 3).

```sh
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh workflow run release.yml --ref dev   # every check and build, no release
# the new run's id and commit; repeat until GitHub lists it, an earlier run is left out:
gh run list --workflow release.yml --event workflow_dispatch --created ">=$since" --json databaseId,headSha
# the jobs without a success so far; repeat until only publish, move-main and perhaps native-macos are left:
gh run view <databaseId> --json jobs --jq '.jobs[] | select(.conclusion != "success") | "\(.name): \(.status) \(.conclusion)"'
git fetch origin
git tag v0.2.0-rc.1 <headSha>        # the commit the checks passed on
git push origin v0.2.0-rc.1          # release.yml makes the prerelease v0.2.0-rc.1
# after the rc was released and tried:
git tag v0.2.0 v0.2.0-rc.1^{commit}  # the same commit
git push origin v0.2.0               # release.yml makes the release v0.2.0
```

`gh run watch` is no help here: it waits on while `native-macos` is queued, although the run already counts as passed.

**An admin of the repo can release an rc without a passed run, by an annotated tag whose message has a line `Bypass-checks: <reason>`:**

```sh
git tag -a v0.2.0-rc.1 <commit> -m "v0.2.0-rc.1" -m "Bypass-checks: GitHub has no Windows machine today"
git push origin v0.2.0-rc.1
```

The packages are built and smoke-tested on the tag, and the run's summary and the release's notes say who bypassed the checks and why. A stable tag takes no bypass: such a line in its message changes nothing.

A bypass needs all of these, and without one the tag is refused, even if a run passed:

- **A reason** after `Bypass-checks:`.
- **The tag as it was pushed.** The tag object GitHub holds is the very one the push that started the run delivered (`github.event.after`). When the tag was replaced since, push it again under a new rc number, or delete it and push it again.
- **An admin on both sides.** The account that pushed the tag and the account that started this attempt of the run (`github.triggering_actor`) are both admins, so a re-run by anyone else is refused.

**`publish` asks `check-stable` and `inherit` again right before it creates the release, for every tag**, because a re-run of the failed jobs alone keeps the `version` job's answer. It creates none when either refuses, or when the bypass or the run whose packages it took is no longer the one the `version` job named; re-run all jobs then. Packages that only expired after the download refuse nothing.

The rule keeps an untested commit from being released by mistake or by a re-run. It is no barrier against an account with write access that means to go around it: a tag's run uses the `release.yml` of the tag's own commit, and such an account can also make a GitHub release by hand. Restricting who may push `v*` tags is the job of the repo's rulesets, not of this workflow.

- **Edge case.** `native-macos` is the only job of the run by hand that failed, was cancelled or still waits. The run counts as passed (section 3).
- **Edge case.** An rc tag was pushed before its checks passed, and is refused. Run them on the tag, `gh workflow run release.yml --ref v0.2.0-rc.1`, and once they pass, re-run the tag's run; no new tag is needed. The re-run does not wait for a `native-macos` still queued: a run by hand and a tag's own run never hold each other up, while two pushes of one tag run one after the other.
- **Edge case.** The run by hand fails in any other job. Fix it on `dev` and start a new run; no tag is spent.
- **Edge case.** `dev` moves on while the checks run. Tag the run's commit all the same; to ship the later one, run the checks on it first.
- **Edge case.** The rc is broken. Fix on `dev` and cut `v0.2.0-rc.2`; a released version is never replaced.
- **Edge case.** A stable release is broken. It is already public, so ship a fix in a new release.

## 5. What a stable release must hold

**A stable tag sits on a released rc's commit, and `main` moves to it. `scripts/release-rules.ts` holds each rule, and `release.yml` runs it.**

- **Example 1.** `v0.2.0-rc.2` passed. The maintainer tags `v0.2.0` on that same commit. `check-stable` finds `v0.2.0-rc.2` on the commit, with its GitHub prerelease, and `inherit` finds the proof section 3 asks for. After the release, `move-main` fast-forwards `main` to the commit.
- **Example 2.** A release's notes are the ones GitHub generates from its pull requests, since the newest earlier tag of the same kind: `v0.2.0` since `v0.1.0`, `v0.2.0-rc.2` since `v0.2.0-rc.1`. Dev tags are of neither kind. code-graph keeps no changelog file.
- **Edge case.** A stable tag is pushed on a commit no rc was released from. The run refuses it before any build or release, and names what is missing: no rc tag of that version, an rc tag of that version on another commit only, or an rc tag on the commit with no published prerelease. An rc tag needs a passed run instead (section 3).
- **Edge case.** The released tag `v0.2.0-rc.2` is moved to a later commit, or its prerelease was made by hand. `check-stable` passes, but `inherit` finds no proof on the commit and refuses `v0.2.0`. Run the checks on the tag, `gh workflow run release.yml --ref v0.2.0`, and once they pass, re-run the tag's run; or tag the commit the rc was released from.
- **Edge case.** The generate-notes API fails. The release gets the one-line note instead: `code-graph X.Y.Z (stable) from trustmybot/code-graph@<sha>.`
- **Edge case.** `main` has commits the stable tag does not, or `main`'s ruleset refuses the workflow's push. `move-main` fails with that message and pushes nothing; the release stays published, and the maintainer settles `main` by hand.
