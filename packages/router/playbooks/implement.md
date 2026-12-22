## Playbook: carry out the agreed work

Copy these steps into your todo list before task-specific items; a step you skip stays with `skip: <reason>`.

1. The scope is what the user just agreed to in this conversation. If their reply only answered a question, keep investigating and edit nothing.
2. List the agreed items and the check that proves each one. Leave out anything they did not pick.
3. Trace the code each item touches and its callers. For a bug, reproduce it before you fix it.
4. Work one item at a time, each ending in its check.
5. Exercise the changed behaviour, then review the final diff with the `implementation-review` skill and fix what it supports.
6. Report each agreed item as done, not done or changed, with the evidence. Agreement to edit is not permission to commit, push, publish or merge.
