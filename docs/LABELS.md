# Labels

The issue labels on trustmybot/code-graph, as [`.github/labels.toml`](../.github/labels.toml) holds them, and how a contributor uses them. The groups and their rules are trustmybot/tmb's; the area group is code-graph's own.

Neither type nor priority is a label: type is GitHub's issue type and priority is GitHub's Priority field.

## Rule: one area label, the Priority field and the issue type

Every issue carries exactly **one area label**, a value in **the Priority field** and **one issue type**. Themes are optional. An issue that misses one of them keeps `status/needs-triage` until it is fixed.

```mermaid
flowchart LR
    F["issue form"] --> L["issue type + status/needs-triage"]
    L --> M["maintainer sets the Priority field and area/"]
    M --> D["removes status/needs-triage, sets the milestone"]
```

To add, rename or remove a label, change [`.github/labels.toml`](../.github/labels.toml), run `bun scripts/labels.ts --write` to remake this page's tables, and after the pull request merges run `bun scripts/labels.ts --sync` to make GitHub's labels match (`--prune` also deletes the ones the file lacks).

## Canonical list

### Type — exactly one

Type is GitHub's issue type, set on the issue, not a label.

| Issue type | Means |
|---|---|
| Bug | Something isn't working |
| Feature | New feature or request |
| Improvement | Refactor / polish / quality work |
| Docs | Documentation-only changes |
| Test | Test-only changes |
| Chore | Tooling, deps, release mechanics |
| Research | Papers, experiments and open design questions |
| Task | Work that fits none of the types above |

### Priority — exactly one

Priority is GitHub's built-in Priority field. The board has no priority label.

| Value | Means |
|---|---|
| Urgent | Critical — broken-in-prod class |
| High | Blocks meaningful workflows |
| Medium | Quality / UX |
| Low | Polish / nice-to-have |

<!-- labels.toml group=area -->
### Area — exactly one

| Label | Means |
|---|---|
| `area/build` | Indexing and extraction: reading a repo's files into the graph |
| `area/resolution` | Resolving references: calls, imports and data access linked on proof |
| `area/languages` | A language's support, its parser and its language tool |
| `area/lookups` | Find, symbol, scope, map and stats: the answers read from the graph |
| `area/cli` | The code-graph command line |
| `area/mcp` | The MCP server and its tools |
<!-- /labels.toml -->

<!-- labels.toml group=theme -->
### Theme — optional

| Label | Means |
|---|---|
| `theme/design-gap` | The docs are silent on something the work needs |
| `theme/docs-drift` | Code, an issue or a request disagrees with the docs |
| `theme/false-block` | A guard or gate blocked something it should have allowed |
| `theme/prompt` | Agent prompts, roles or skills |
| `theme/regression` | Something that worked before stopped working |
| `theme/tech-debt` | Shortcut or leftover that should be cleaned up |
| `theme/token-burn` | Cost/perf cleanup to reduce LLM/API token consumption |
<!-- /labels.toml -->

<!-- labels.toml group=status -->
### Status — at most one

Set by the form, removed by a maintainer.

| Label | Means |
|---|---|
| `status/needs-triage` | Missing a type, a priority or an area; stays until all three are set |
<!-- /labels.toml -->

<!-- labels.toml group=decision -->
### Decision — at most one

What the planner decided for the Human.

| Label | Means |
|---|---|
| `decision/needs-human` | bro decided something on the Human's behalf; the body lists those decisions in one section |
| `decision/human-reviewed` | The Human answered the decisions bro listed |
<!-- /labels.toml -->

## Checks

| Piece | What it does |
|---|---|
| `.github/ISSUE_TEMPLATE/` | Bug, Improvement, Feature and Research forms. Each sets its issue type and `status/needs-triage`; the Task type has no form. Blank issues are disabled; a security problem goes to a private security advisory, never an issue. |
| The forms' Area answer | Optional, and a guess: Indexing, Resolving references, A language, Lookups, Command line, MCP server. The file's `[mapping]` names the `area/` label each answer means; the maintainer sets the label. |
| [`.github/labels.toml`](../.github/labels.toml) | The one labels file: each group with its count rule, each label with its description and GitHub color, and the forms' Area answers mapped to `area/` labels. This page's canonical tables and the board's labels are both made from it. |
| `scripts/labels.ts` | `--write` remakes this page's canonical tables from the file, between their `labels.toml` comment markers. `--check` exits non-zero when the page differs from the file. `--sync` creates and edits GitHub's labels with `gh label create --force` to match the file, and lists the labels GitHub has that the file lacks; it deletes them only with `--prune`. |
| `tests/unit/release/labels.test.ts` | Fail when this page differs from the file, when a form under `.github/ISSUE_TEMPLATE/` sets a label the file lacks or misses its issue type, or when a form's Area option maps to no area label; and run `--sync` against a stubbed GitHub CLI. |

## Filing with labels

Whoever files an issue, a contributor or an agent, applies one issue type, one area label and the Priority field from the list above.

- **No label fits.** Propose a new one in a pull request to this page; never make up a label on the spot.
- **Edge case.** No label marks an issue as stale: it would only repeat the issue's last-update time. Search by that time instead (`gh issue list --state open --search 'updated:<YYYY-MM-DD>'`).
