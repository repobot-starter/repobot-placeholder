# Quality gates, databases and operations

Moved from `AGENTS.md`.

## Quality gates

Run before declaring any task done (`check:all` passes on the untouched
starter; a failure is about your change):

```bash
npm run check       # seconds: codegen + migration names + backend and web typecheck; before every commit and push
npm run check -- --fast   # the same for the backend and web/app only (what `spaceboy push` runs)
npm run check:all   # everything this project is built for: codegen + lint + build + web tests (+ native builds where shipped) + prettier
npm test            # backend blackbox tests (needs a migrated database in the DB_* / DATABASE_URL variables)
npm run test:file -- test/<Domain>/<Name>Test.ts   # one backend test file (`npx mocha <file>` would run the whole suite: it appends to .mocharc spec)
npm run test:web    # web component tests (vitest; no database needed)
npm run design:shoot && npm run design:check   # after a design change (see "Design"); check:all reads its result
```

`--fast` skips what a development deploy does not need: the separate
typechecks of `web/core` and `web/design-system` (kernel-owned; the
`web/app` typecheck already checks every use of them), the typed client in
`client/` (scripts and bots, not deployed) and the kernel wiring warnings.
`check:all` and CI check all of it.

`check:all` re-runs codegen and the SEO generator, so it can rewrite
tracked files (`generated/`, `web/app/public/robots.txt`): commit them.

**Cadence: `check` often, the rest once at the end.** The full gates verify the
FINAL state of a task; running them per-edit multiplies minutes-long
builds across every intermediate state and verifies nothing the final
run won't. Sequence all the edits for a work unit first, then run the
gates one time. While iterating on a specific failure, run only the
failing test file — not `check:all`, not the full suite. Skip gates a
change cannot have touched (a web-only edit doesn't need `npm test`; a
copy edit doesn't need a rebuild). Deploys are never a verification
step — `spaceboy push` (or a deploy script) runs when shipping is the task,
not to check that code compiles.

Backend tests are not optional: the promotion gate runs the full backend
suite (`scripts/verify-backend-tests.mjs` — starts the embedded test
database, migrates, runs mocha) before any task merges, so a suite you never
executed will fail you at the finish line. Run it yourself first. New domain
logic — anything with business rules a user described (pricing, state
transitions, permissions, money) — ships WITH blackbox tests for those
rules, written against the GraphQL API like `test/Identity/` and
`test/Project/` (note: the Mocha context field is `this.apolloServer`).
Test files are compiled by `tsc` like all other backend code — narrow
`unknown`-typed GraphQL results (e.g. `executeOperation` data) instead of
leaving strict-mode errors that pass mocha but fail the build.

Template-shipped test files under `web/app/tests/` are pinned (hash manifest
at `web/app/tests/.pinned-tests.json`, verified by every check run): they
encode the kernel's promises — the seed contract, SEO defaults, brand wiring.
When one fails after your change, fix the code so the promise still holds;
weakening or deleting the test (or editing the manifest) is never the fix.
New behavior gets new test files, which are welcome and not pinned.

CI (`.github/workflows/ci.yml`) runs only the checks that apply to this kind
of project. A client-only project skips the backend job. A project that
builds its own web app (its `web/app` build script runs no `vite build`)
skips the starter's performance budget. In any project made from the
starter, checks of the starter's own brand and untouched pages pass as "not
applicable". `npm run project:shape` shows which kind this checkout is, and
`docs/project-checks.md` has the full table. To add a project-specific check,
define a root `ci:project` script; for a system tool your tests need, list it
in `.github/ci-apt-packages.txt` (new). Do not edit the workflow to skip a
starter check: if one fails on code this project no longer has, the shape
predicate is wrong. Fix the predicate in `scripts/lib/kernel-only.mjs`.

## Databases: scripts refuse to guess

Scripts refuse to guess a database. `migrate`, `migrate:test`, `drift-check`, the tests and the dev
scripts print the host, port and database they will use (and where each value came from)
and stop if it would come from a built-in default. Never point them at a port you did not start:
on a shared machine 5432 and 5433 belong to someone else's long-lived containers.

Recipe: scratch Postgres on a free port, explicit variables, migrate, test.

```bash
PORT=55980   # any free port; check with: lsof -i :$PORT
docker run -d --name myscratch-pg -e POSTGRES_PASSWORD=scratch -p $PORT:5432 pgvector/pgvector:pg16
export DB_HOST=127.0.0.1 DB_PORT=$PORT DB_NAME=postgres DB_USER=postgres DB_PASSWORD=scratch
# or one variable: export DATABASE_URL=postgres://postgres:scratch@127.0.0.1:$PORT/postgres
npm --workspace firebase/functions run migrate     # --test (migrate:test) reads the same variables
npm test                                           # the same variables
docker rm -f myscratch-pg                          # when done
```

Without Docker: `DB_MODE=embedded DB_TEST_PORT=$PORT npm run dev:db:test` starts this checkout's own
embedded Postgres on that port (user and password `postgres`).

All of `DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD`, or a full `DATABASE_URL`, runs without anything
else; a partial set is refused. `ALLOW_DEFAULT_DB=1` (or `--use-default-db`) opts in to the built-in
default; use it only for your own database. `npm run dev:db` creates your own local database on the
conventional ports and needs `DB_PORT` / `DB_TEST_PORT` (or the opt-in) when not run in a terminal.
The helper is `firebase/functions/src/Utils/DbTarget.ts`.

## Operations (always via npm scripts)

`npm run dev:up` (full local stack; returns once it answers) · `dev:status` · `dev:down` (stops only what this checkout started) · `dev:db` / `dev:db:test` / `dev:db:reset` · `migrate` / `migrate:test` · `codegen` (after editing `.gql`/`.proto`) · `bootstrap:env` · `dev:token` (a local-only auth token for a native app or curl) · `storybook`.

Shipping a Spaceboy project is `spaceboy push` (development) and `spaceboy deploy --target production`. `npm run deploy:dev` / `deploy:prod` are a manual Firebase deploy for a self-hosted copy of this repo; do not use them for a Spaceboy project.
