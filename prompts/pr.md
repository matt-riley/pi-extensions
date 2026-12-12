---
description: Review a GitHub PR including CI status and review comments
argument-hint: "<PR-URL-or-number>"
---
Review PR $1 with the `implementation-review` skill (find it with `skill_select`). Fetch the diff first with `gh pr diff $1`. Use read-only GitHub commands. Do not change branches. Do not edit files.

Check CI with `gh pr checks $1` and inspect failures with `gh run view`. Read the conversation with `gh pr view $1 --comments`. Read all pages of GitHub GraphQL `reviewThreads` and check `isResolved` and `isOutdated`. Report missing thread data as unknown.

Report findings as path:line with severity. Distinguish current unresolved comments from outdated ones.
