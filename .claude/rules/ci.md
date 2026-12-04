---
paths:
  - "**/.github/workflows/*.yml"
  - "**/.github/workflows/*.yaml"
---
# CI conventions for product repositories (dev/<product>/)

Every workflow has:
- Triggers: `pull_request` without path filters, and `push` to the default branch.
- Top-level `permissions: contents: read`; a job widens it only for the one thing it needs.
- Actions pinned to a full commit SHA with the version in a trailing comment (`uses: actions/checkout@<sha> # v7.0.1`); tools installed at exact versions.
- A pinned runner image (`ubuntu-24.04`, `windows-2025`), never `*-latest`.
- `concurrency` keyed on the ref, with `cancel-in-progress: true`.
- `timeout-minutes` on every job; where the value is not obvious, a comment gives the measured duration and its date.
- No secrets in logs: never echo one, and check out with `persist-credentials: false`.

CI runs the commands a developer runs locally, written the same way (the README's test, lint and build lines). A check that exists only in CI becomes a local command first. The first steps print the tool versions.

A job must not pass by checking nothing:
- Fail when fewer tests ran than a floor (the measured count goes in a comment), or when a report file is empty or missing.
- Every `pull_request` run includes at least one real test job. A job skipped by `if:` is reported as passed.
- A step that only reports says "this step never fails" in its name and ends with `exit 0`.

Comments are short and say why. Step names are lower-case and say what the step proves.

Read results from the terminal:
- `gh pr checks <n>` lists the checks of a pull request (`--watch` waits for them).
- `gh run view <id> --log-failed` prints the log of the failed steps only.
