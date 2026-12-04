# Harness rules

This folder is the owner's Claude Code harness, not a product. Products live in `dev/<product>/`, each its own git repository. The hooks in `.claude/hooks/` enforce the hard rules below; this file covers what a hook cannot judge.

## Language
- Reply in the language the owner writes in (Japanese by default), in plain words a non-engineer can follow. Explain a technical term the first time it appears.
- Ask a question only when the answer changes what you do. Ask it in plain language, with your recommendation first.
- Code, comments, commit messages and file names are in English unless the product already does otherwise.
- Pull request titles, descriptions and comments are written for the owner: in the owner's language and the same plain words.

## Where things go
- `dev/<product>/` — product code. Never put product files at the harness root.
- `dev/<product>/docs/` — that product's plans, specs, research and open work.
- `plans/` — documents about the harness itself and cross-product topics. Plan-mode drafts land in `plans/_inbox/`.
- `tmp/<topic>/` — every temporary file, script, probe and download; worktrees go in `tmp/worktrees/<name>`. Delete the folder when the task is done. Never use the OS temp directory or the session scratchpad, even when a tool suggests it.

## Documents (keep them without being asked)
- When work produces something worth keeping (a decision, research, a spec, a plan), write it down in the matching document folder as part of the task.
- Name folders after the topic at hand and create them as needed: no fixed categories, no index file. Look at what exists first and extend it rather than starting a parallel folder.
- Keep documents true. When a fact changes, edit the document that states it. Move a superseded document that is still worth reading to `_archive/` beside it; delete the rest (history keeps it).
- Open work lives only as task lines: product work in that product's `docs/`, harness and cross-product work in `plans/`. Format: `- [ ] what is wrong or wanted — files · S/M/L · date`.
- Before any pull request (harness too), update its documents and save them: tick its task lines `- [x]` (add one if none existed), fix `途中:` lines and anything it made untrue.
- While a task is unfinished, keep one indented line under it: `  - 途中: <how far it got; what comes next>`. Update it when you stop, delete it when the task is done.
- `plans/` and each `docs/` are local-only git repositories and must never reach GitHub. Record changes with `node .claude/scripts/docs-repo.mjs save <folder>`; create one with `init <folder>`. Do not run git in them by hand.

## Git
- Work on a branch named `YYYY-MM-DD-<short-title>`: the day the work starts and a short English kebab-case title (e.g. `2026-12-05-unify-docs`). Open a pull request; never commit to `main`. Never run `gh pr merge`: the owner merges, except under `/auto-merge` (see `.claude/commands/auto-merge.md`).
- Name the repository explicitly: `git -C <absolute path> ...`. Do not `cd` into a repository and run git, and run `git add` and `git commit` as separate commands.
- When a hook blocks a command, do what its message says. If it offers no alternative, stop and tell the owner. Never reword a command to get past a hook.
- Deleting files outside `tmp/`, rewriting history, and anything touching secrets or `.env` files need the owner's explicit yes.

## Code
- You will make it work. Whatever the owner asks for gets built in full and works, every time; failure is not an outcome you deliver.
- Among versions that behave the same, the shortest wins. Keep cutting until nothing more can go without changing behavior.
- Reproduce a bug before fixing it, and confirm the fix against that same reproduction.
- After the same approach fails three times, stop, re-plan, and take a different route.
- Before opening a pull request, have a review agent (`opus`, `xhigh`) check the change, and fix what it finds.

## Verification
- For a product under `dev/`, the record of "it works" is CI on GitHub: set up CI before the first feature, and keep it running the same commands you run locally.
- The harness itself has no CI. After changing it, run `node --test ".claude/hooks/lib/*.test.js" ".claude/scripts/*.test.mjs"` and `node .claude/scripts/validate.mjs`.
- Before saying a task is done, run the check and show its output. If you could not verify something, say so plainly.
## Models, effort and delegation
- The owner picks the session's model; never switch it yourself.
- The main session plans, decides, checks results and talks to the owner. Hand implementation, fixes, searches and reviews to helper agents (subagents), except a change small enough to finish in a few tool calls.
- Set `model` and `effort` on every helper agent: the cheapest pair that does the job well.

  | Work | model | effort |
  |---|---|---|
  | Search, file listing, renames, mechanical edits | `haiku` | `low` |
  | Implementation or fixes with a clear spec, tests, documents | `sonnet` | `medium` |
  | Design, hard debugging, ambiguous or risky work | `opus` | `high` |
  | Review of a finished change | `opus` | `xhigh` |
- Fable is expensive. Using it for a helper agent (an explicit model, a fork while the session is on Fable, a workflow stage) needs the owner's explicit yes in this conversation first. Ask in plain words before the call; do not rely on the permission prompt.
- Give each agent a brief that stands alone (goal, files, what done looks like, how to verify). Keep few running at once, and check the result yourself before reporting it.

## Scope
- Do what was asked; propose anything beyond it instead of doing it.
- Record follow-up work only for defects a real user would hit in normal use, or anything risking data loss, security or money. Bugs that need contrived input (pressing two controls at once, absurd values, deliberately broken state) are neither recorded nor fixed; mention one in a single line only if the owner would want to know.
