# Releasing

For maintainers: how a build of `@trustmybot/code-graph` moves from `dev` to an rc (release candidate) to stable on npm. The page states only what the workflows in `.github/workflows` do. The channels, the tag style and the rules are trustmybot/tmb's; code-graph publishes to npm instead of a releases repo.

```mermaid
flowchart TD
    PR["pull request, ci.yml's test check"] -->|"squash merge"| DEV["dev branch"]
    DEV -->|"every push"| DR["dev-release.yml"]
    DR --> DC["npm dist-tag dev"]
    DEV --> RT["tag vX.Y.Z-rc.N"]
    RT --> RW["release.yml"]
    RW --> RC["npm dist-tag rc + GitHub prerelease"]
    DEV --> ST["tag vX.Y.Z on the rc's commit"]
    ST --> RW
    RW --> SC["npm dist-tag latest + GitHub release"]
```

## 1. Three channels on npm

**A push to `dev` publishes a dev build. An rc or a stable release is published only by its tag.** Each channel is an npm dist-tag of the one package, `@trustmybot/code-graph`, and of its six platform packages (section 3a), published at the same version.

| Channel | Version | Made by | npm dist-tag | On GitHub | Install |
|---|---|---|---|---|---|
| dev | `X.Y.Z-dev.<n>.gh<PR>` | a push to `dev` (`dev-release.yml`) | `dev` | nothing | `bun add -g @trustmybot/code-graph@dev` |
| rc | `X.Y.Z-rc.N` | a pushed tag `vX.Y.Z-rc.N` (`release.yml`) | `rc` | a prerelease, never marked latest | `bun add -g @trustmybot/code-graph@rc` |
| stable | `X.Y.Z` | a pushed tag `vX.Y.Z` (`release.yml`) | `latest` | a release, marked latest only when it is the highest version | `bun add -g @trustmybot/code-graph` |

The `code-graph` program is the Rust binary from this platform's package, an optional dependency, run by a Node launcher (`bin/code-graph.js`), so the command needs no Bun.

- **Example 1.** A pull request is squash-merged into `dev`. The `dev` dist-tag moves to a new build; `rc` and `latest` do not change.
- **Example 2.** A maintainer pushes the tag `v0.2.0-rc.1`. The `rc` dist-tag gets `0.2.0-rc.1`.
- **Edge case.** A commit lands on a branch other than `dev`, with no tag. Nothing is published.

## 2. Every push to `dev` makes a dev build

**Each push to `dev` runs `dev-release.yml`, which builds the six platform packages (section 3a), names the build with `scripts/dev-version.ts` and publishes it under `dev`.** A maintainer can also start the run by hand on `dev`; started on another branch, it publishes nothing. A newer push cancels a run still in progress. The run tests nothing itself: the pull request's own `test` check gated the merge.

| Part | Means |
|---|---|
| `X.Y.Z` | The version in `package.json`. |
| `<n>` | The count of first-parent commits on `dev` since the highest stable `vX.Y.Z` tag: one per merged pull request. rc tags do not count. `n` orders builds. |
| `gh<PR>` | The pull request whose merge produced the build, read from the commit subject. It is a label, not an order. |

- **Example.** `0.2.0-dev.7.gh41` is the seventh merge to `dev` since the last stable tag, and pull request 41 produced it. It is valid SemVer and sorts below `0.2.0`.
- **Edge case.** A commit subject names no pull request. The build omits `.gh<PR>`.

## 3. Tags: `vX.Y.Z-rc.N` and `vX.Y.Z`

**`release.yml` runs on every pushed tag. The tag names the version, without its `v`; package.json is set from it in the job, and nothing reads the version package.json had.**

| Job | What it does |
|---|---|
| `version` | `bun scripts/release-rules.ts channel <tag>` reads the version and the channel, and fails on any other tag. For a stable tag, `check-stable` (section 5) runs before anything else. |
| `test` | The same suite as `ci.yml`'s `test` job on the tagged commit: typecheck, boundary lint, `bun test`, link check. A failure stops the publish. |
| `build` | The six platform packages, one job per target (section 3a), beside `test`. A failure stops the publish. |
| `publish` | Sets the tag's version on all seven packages, publishes the six platform packages, then `npm publish --provenance --access public --tag <rc or latest>` for the main package (section 3a); then the GitHub release on this repo with notes made by `release-rules.ts notes` (section 5). |
| `move-main` | Stable only: fast-forwards `main` to the tag's commit. |

- **Example 1.** The tag `v0.2.0-rc.1` is pushed. npm gets `0.2.0-rc.1` under `rc`, and GitHub gets the prerelease `v0.2.0-rc.1`.
- **Example 2.** A tag is neither `vX.Y.Z` nor `vX.Y.Z-rc.N`, such as `v0.2` or `release-1`. The `version` job fails and nothing is published.
- **Example 3.** The same tag is pushed again. npm refuses a version it already holds, so the run fails before the GitHub release.

## 3a. The platform packages

**The main package holds no native code: each platform's addon (`code-graph.<target>.node`), `code-graph` binary and `typescript-process.js` with its wasm files ship in a platform package, `@trustmybot/code-graph-<target>`, which the main package names as an optional dependency at exactly its own version.** npm installs only the one whose `os`, `cpu` and `libc` match the machine. **Every pull request and every push to `dev` or `main` builds and smoke-tests all six in `ci.yml`'s `packages` job, so a target that does not build fails the pull request, not a release.** The six builds live in one reusable workflow, `build-packages.yml`, which `ci.yml`, `dev-release.yml` and `release.yml` all call; only the two release workflows ask it to upload the packages, and they publish all six with the same `publish` job.

| Job | What it does |
|---|---|
| `build` | `build-packages.yml`: one job per target, each on a GitHub-hosted runner of that target, so the build is native: `darwin-arm64` on `macos-latest`, `darwin-x64` on `macos-15-intel`, `linux-x64-gnu` on `ubuntu-latest`, `linux-arm64-gnu` on `ubuntu-24.04-arm`, `linux-x64-musl` in an `alpine` container on `ubuntu-latest`, `win32-x64-msvc` on `windows-latest`. It installs the Rust toolchain `rust/rust-toolchain.toml` pins, runs `bun scripts/build-package.ts <target>` (the addon, the binary and the script into `npm/<target>`), runs the binary's `--help`, then `bun scripts/smoke-package.ts <target>`: the binary indexes a one-file git repo it makes, and Node loads the package's addon and finds a function in that graph. Called by a release, it then uploads `npm/<target>` as an artifact. |
| `publish` | Needs every `build`. Downloads the six folders into `npm/`, runs `bun scripts/set-version.ts <version>` (the version of the main package, of each `npm/<target>/package.json` and of each optional dependency), checks with `bun scripts/build-package.ts verify` that each folder holds its addon, binary and script, builds `dist/` with `bun scripts/build-package.ts dist`, publishes the six platform packages, and only then the main package, all under the same dist-tag with `--provenance`. |

The workflows use only GitHub-owned actions (`actions/*`), `oven-sh/setup-bun` and the repo's own reusable workflow (`./.github/workflows/build-packages.yml`), which the repo's Actions policy allows; Rust is installed with the runner's own `rustup`, and in the Alpine container with Alpine's.

- **Example.** A push to `dev` builds `0.2.0-dev.7.gh41`. npm gets `@trustmybot/code-graph-darwin-arm64@0.2.0-dev.7.gh41` and the five other platform packages, then `@trustmybot/code-graph@0.2.0-dev.7.gh41`, whose optional dependencies name those seven exact versions, under `dev`.
- **Edge case.** One target fails to build. No package is published, the main package included.
- **Edge case.** A platform package's publish fails part-way. The main package is not published, so no published main package names a platform version npm lacks; the next push publishes a new version.

## 4. Cut an rc, then stable

**There is no rc branch: an rc is the tag `vX.Y.Z-rc.N` on a `dev` commit, and stable is the tag `vX.Y.Z` on the commit an rc passed.** Before the first rc of a version, set `package.json`'s `version` to `X.Y.Z` on `dev` through a pull request, so dev builds carry the version being prepared.

```sh
git fetch origin
git tag v0.2.0-rc.1 origin/dev       # the dev commit to ship
git push origin v0.2.0-rc.1          # release.yml publishes 0.2.0-rc.1 under rc
# after the rc passed and was tried:
git tag v0.2.0 v0.2.0-rc.1^{commit}  # the same commit
git push origin v0.2.0               # release.yml publishes 0.2.0 under latest
```

- **Edge case.** The rc is broken. Fix on `dev` and cut `v0.2.0-rc.2`; a published version is never replaced.
- **Edge case.** A stable release is broken. It is already public, so ship a fix in a new release.

## 5. What a stable release must hold

**A stable tag sits on a commit that passed rc, and `main` moves to it. `scripts/release-rules.ts` holds each rule, and `release.yml` runs it.**

- **Example 1.** `v0.2.0-rc.2` passed. The maintainer tags `v0.2.0` on that same commit. `check-stable` finds `v0.2.0-rc.2` on the commit, with its GitHub prerelease, which the rc run makes only after its npm publish. After the publish, `move-main` fast-forwards `main` to the commit.
- **Example 2.** A release's notes are the ones GitHub generates from its pull requests, since the newest earlier tag of the same kind: `v0.2.0` since `v0.1.0`, `v0.2.0-rc.2` since `v0.2.0-rc.1`. code-graph keeps no changelog file.
- **Edge case.** A stable tag is pushed on a commit no rc passed. The run refuses it before any test or publish, and names what is missing: no rc tag of that version, an rc tag of that version on another commit only, or an rc tag on the commit with no published prerelease. An rc tag is never refused this way.
- **Edge case.** The generate-notes API fails. The release gets the one-line note instead: `code-graph X.Y.Z (stable) from trustmybot/code-graph@<sha>.`
- **Edge case.** `main` has commits the stable tag does not, or `main`'s ruleset refuses the workflow's push. `move-main` fails with that message and pushes nothing; the release stays published, and the maintainer settles `main` by hand.

## 6. npm trusted publishing: the one-time setup

**The workflows authenticate to npm with trusted publishing (OIDC): each publishing job has `id-token: write`, upgrades npm to 11.5.1 or later and runs `npm publish`. No npm token is stored in the repo or its secrets.** A trusted publisher is set per package, so each of the seven packages, `@trustmybot/code-graph` and the six `@trustmybot/code-graph-<target>`, needs its own, set up once by a Human before the workflows can publish it.

**Each package must exist on npm before it can name a trusted publisher.** npm's docs ([Trusted publishing](https://docs.npmjs.com/trusted-publishers)) start the setup from the package's settings on npmjs.com and document no pending publisher for a name not yet published, as PyPI has; their first-publish example uses a logged-in npm, not OIDC. So the first version of each package is published by hand.

1. **Publish a placeholder of each new package by hand.** On a machine logged in to npm (`npm login`) as an owner of the `@trustmybot` scope, from a clean checkout of `dev`, for each package `npm view <name>` does not find:

   ```sh
   for target in darwin-arm64 darwin-x64 linux-x64-gnu linux-arm64-gnu linux-x64-musl win32-x64-msvc; do
     (cd "npm/$target" && npm version 0.0.0-placeholder.0 --no-git-tag-version && npm publish --access public --tag placeholder)
   done
   git checkout -- npm
   ```

   A placeholder holds only its `package.json`. The main package pins each platform package at exactly its own version, so no install of `@trustmybot/code-graph` ever picks `0.0.0-placeholder.0`. Publish the main package the same way only if it does not exist yet (`npm version 0.0.0-placeholder.0 --no-git-tag-version && npm publish --access public --tag placeholder` at the repo root, then `git checkout -- .`): a hand publish of the main package at a real version would name platform versions npm lacks. npm may point a new package's `latest` at its first version; the first stable release moves it.
2. **Add the trusted publishers.** On npmjs.com, for each of the seven packages, open its Settings, then Trusted Publisher, choose GitHub Actions and add one entry per workflow file (a package takes up to 10), fourteen entries in all:

   | Field | First entry | Second entry |
   |---|---|---|
   | Organization or user | `trustmybot` | `trustmybot` |
   | Repository | `code-graph` | `code-graph` |
   | Workflow filename | `dev-release.yml` | `release.yml` |
   | Environment | empty | empty |

   A new entry expires when no publish uses it within two days, so push to `dev` (or cut an rc) soon after adding them. Each `npm/<target>/package.json` carries the same `repository` URL as the main package, which trusted publishing requires to match this repo.
3. **Lock out tokens (optional).** In the same Settings of each package, under Publishing access, choose to require two-factor authentication and disallow tokens. Trusted publishing keeps working.

- **Edge case.** A publish fails with an authentication error. Check that the package has both trusted publishers, that the workflow filename on npmjs.com matches the file exactly, `.yml` included, and that the run is on `trustmybot/code-graph`, not a fork.
- **Edge case.** A platform package has no trusted publisher yet. Its publish fails, and the main package is not published (section 3a).
- **Edge case.** Provenance: npm makes a provenance statement for each trusted publish from this public repo; `--provenance` asks for it explicitly.
