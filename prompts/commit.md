---
description: Commit this task locally without pushing
argument-hint: "[message]"
---
Commit only the changes authorised for this task. Do not push. Use `/ship` for verification, push and hosted CI.

Inspect `git status --short`, `git diff` and `git diff --cached`. Leave unrelated changes intact, including staged hunks. If `git diff --cached` includes unrelated changes, stop and ask before staging or committing. If nothing is in scope, say "nothing to commit" and stop.

Stage specific paths or hunks, never `git add -A`. Make one Conventional Commit per logical change, in dependency order. Use `type(scope): subject` (imperative, lowercase, no trailing period). Use the supplied message for the main change if given: $@

Report the branch and each local commit's hash and subject.
