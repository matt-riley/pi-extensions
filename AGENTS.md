# pi-extensions: AGENTS.md

`npm run check` is the gate, and it has to pass before you push. CI runs it plus `npm run tlc`.
Its failure messages name the fix, so this file keeps only what a check can't catch.

## Layout

Each extension is `packages/<name>/` with `index.ts` as the pi entrypoint. The root
`package.json` `pi.extensions` list is the only registration point. `shared/` holds helpers used
by more than one package. `prompts/` and `.agents/skills/` hold the bundled prompt templates and
skills. `scripts/` is repository tooling that never loads at runtime, `types/` holds the ambient
stubs `tsc` uses, and `.pi/verify/` holds the real-host verification recipe.

## Judgement calls

- Put nontrivial logic (policies, parsers, state machines) in a plain `.mjs` module, with tests
  beside it in `test/*.test.mjs`. `tsc` types every `.mjs` import as `any`
  (`types/mjs-modules.d.ts`), so the module's contract is its `node --test` suite.
- The minimum supported pi is in the README's "Requirements". Check `event.messageType` when a
  `before_agent_start` handler should only act on user prompts.
- Prompt prose is product text. Assert the sentence a rule states (`/Do not edit files\./`), not
  a keyword other sentences also contain (`/plan/i` passes a prompt that says to skip the plan).
- `fallow fix` can remove unused exports, but it once edited re-exports without their imports, so
  run the tests after any auto-fix.
- For one package's tests, run `node --test packages/<name>`.

## Verification

`docs/verification.md` says what each check proves and misses. `.pi/verify/SKILL.md` has the
runnable setup, fixtures and cleanup. The default order is `npm run check`, then `npm run verify`,
then `npm run smoke`. UI or native terminal changes also need the real-terminal drives
(`.pi/verify/workbench.mjs`, `.pi/verify/jobs.mjs`).

## Skills

Read `docs/skill-diet.md` before you add to or edit a `SKILL.md`.

## Commits

Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, …) with imperative subjects
and focused diffs.
