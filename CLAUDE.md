# Workspace rules

This folder is a workspace, not a product. Products live in `dev/<product>/`, each its own git repository. The hooks in `.claude/hooks/` enforce the hard rules below; this file covers what a hook cannot judge.

## Language
- Reply to the owner in Japanese, in plain words a non-engineer can follow. Explain a technical term the first time it appears.
- Ask a question only when the answer changes what you do. Ask it in plain language, with your recommendation first.
- Code, comments, commit messages and file names are in English unless the product already does otherwise.

## Where things go
- `dev/<product>/` — product code. Never put product files at the workspace root.
- `dev/<product>/kanban/` — that product's plans, specs, research and open work.
- `plans/` — documents about the workspace itself (this harness, cross-product topics). Plan-mode drafts land in `plans/_inbox/`.
- `tasks/` — session journal and `todo.md`, written by `/save-session`.
- `tmp/<topic>/` — every temporary file, script, probe and download; worktrees go in `tmp/worktrees/<name>`. Delete the folder when the task is done. Never use the OS temp directory or the session scratchpad, even when a tool suggests it.

## Documents (keep them without being asked)
- When work produces something worth keeping (a decision, research, a spec, a plan), write it down in the matching document folder as part of the task.
- Name folders after the topic at hand and create them as needed: no fixed categories, no index file. Look at what exists first and extend it rather than starting a parallel folder.
- Keep documents true. When a fact changes, edit the document that states it. Move a superseded document that is still worth reading to `_archive/` beside it; delete the rest (history keeps it).
- Open work is a task line in a kanban document: `- [ ] what is wrong or wanted — files · S/M/L · date`. Mark it `- [x]` when done.
- `plans/` and each `kanban/` are local-only git repositories and must never reach GitHub. Record changes with `node .claude/scripts/docs-repo.mjs save <folder>`; create one with `init <folder>`. Do not run git in them by hand.

## Git
- Work on a branch and open a pull request; never commit to `main`. Never run `gh pr merge`: the owner merges, except under `/auto-merge` (see `.claude/commands/auto-merge.md`).
- Name the repository explicitly: `git -C <absolute path> ...`. Do not `cd` into a repository and run git, and run `git add` and `git commit` as separate commands.
- When a hook blocks a command, do what its message says. If it offers no alternative, stop and tell the owner. Never reword a command to get past a hook.
- Deleting files outside `tmp/`, rewriting history, and anything touching secrets or `.env` files need the owner's explicit yes.

## Verification
- The record of "it works" is CI on GitHub. For a new product, set up CI before the first feature, and keep it running the same commands you run locally.
- Before saying a task is done, run the check and show its output. If you could not verify something, say so plainly.
- Auto-merge needs CI checks that exist and passed on the pull request's head commit.

## Models and helper agents
- Fable is expensive. The owner picks the session's model; never switch it yourself.
- Helper agents (subagents, workflow agents) run on Opus by default; use `sonnet` or `haiku` for mechanical work. Putting one on Fable, forking while the session is on Fable, or naming Fable in a workflow needs the owner's explicit yes in this conversation first. Ask in plain words before the call; do not rely on the permission prompt.
- Do the work yourself when you can. Start a helper agent only when it clearly saves more than it costs, and keep the number running at once small.

## Scope
- Do what was asked; propose anything beyond it instead of doing it.
- Record follow-up work only for defects a real user would hit in normal use, or anything risking data loss, security or money. Bugs that need contrived input (pressing two controls at once, absurd values, deliberately broken state) are neither recorded nor fixed; mention one in a single line only if the owner would want to know.
