# Repo map and agent instruction files

Moved from `AGENTS.md`.

## Repo map

| Path                             | What it is                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Graphql/`                       | GraphQL SDL — the API source of truth                                                                                                                  |
| `protobufs/`                     | Protobuf event schemas (pubsub topics = message type names)                                                                                            |
| `firebase/functions/`            | Backend: `src/Data` → `src/Services` → `src/Graphql` → `src/CloudFunctions`                                                                            |
| `firebase/functions/migrations/` | SQL-first migrations (ordered, forward-only)                                                                                                           |
| `firebase/functions/test/`       | Blackbox test harness (GraphQL in-process, transaction-per-test)                                                                                       |
| `web/core/`                      | Client runtime: Apollo client, auth, store                                                                                                             |
| `web/design-system/`             | Tokens, Radix primitives, components, SchemaForm renderer, Storybook                                                                                   |
| `web/app/`                       | The product app: routes, pages, GraphQL operations                                                                                                     |
| `ios/`                           | Native iOS app (SwiftUI + Apollo) sharing the same GraphQL API; on a simulator run `npm run ios:resolve`, `ios:config`, `ios:signin` (docs/ios-app.md) |
| `android/`                       | Native Android app (Compose + Apollo Kotlin) sharing the same GraphQL API                                                                              |
| `packs/`                         | The `blank` and `auth` starters; `packs/active.json` names the one owning `/`                                                                          |
| `scripts/`                       | All operational scripts (invoke via root `npm run`)                                                                                                    |
| `env.manifest.json`              | Source of truth for every environment variable                                                                                                         |
| `repobot.brief.json`             | What the user asked for at setup: facts, seed content, promise ledger                                                                                  |
| `docs/`                          | Per-layer recipe guides (start with `docs/adding-a-domain.md`)                                                                                         |

## Agent instruction files

One source of truth, read by every coding agent:

| Agent       | Loads                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `CLAUDE.md` (imports this file), `.claude/rules/*.md` (always-on or by path), `.claude/settings.json` (permissions) |
| Codex       | `AGENTS.md` (from the repo root down to the folder it runs in; 32 KiB by default, so the essentials are at the top) |
| Cursor      | this file and `.cursor/rules/*.mdc`                                                                                 |

- `.cursor/rules/*.mdc` is the source for the coding rules.
  `.claude/rules/` is generated from it: edit the `.mdc`, then run
  `npm run sync:agent-rules`. `npm run check:agent-rules` (a kernel publish
  gate) fails when they drift.
- `.claude/settings.json` pre-approves only commands that read or check and
  change nothing outside this folder: the repo's typecheck, test and check
  scripts, and the read-only `spaceboy` commands (`whoami`, `projects
list|show`, `deploys`, `logs`, `cicd`, `db tables|migrations`,
  `secrets list`, `billing show`). Everything that ships, deletes, changes
  data or secrets, or can charge money always asks a person first:
  `spaceboy push`, `deploy`, `undeploy`, `projects delete`,
  `secrets set|delete`, `db query` (a permission rule cannot reliably
  exclude `--write`, so every query asks), `billing buy|publish|capacity`,
  `topup`, `build`, and `git push`. `npm run test:claude-permissions` checks
  these defaults. Change them in your own `.claude/settings.local.json`,
  not here.
- These files are yours to edit; a kernel refresh never overwrites them.

## What not to touch (moved from AGENTS.md)

- Generated code: anything under a `generated/` directory, and the `<ia:…>`
  blocks in `App.tsx`, `Router.ts` and `shellNavSections.tsx`
  (`npm run scaffold:ia` owns them).
- Kernel code: a directory with a `.pristine-manifest.json` is shipped by
  the starter and updated by the platform. `check:all` fails if you edit
  `web/design-system/`, `web/app/src/View/Landing/` or
  `web/app/src/View/Site/`; restyle through `repobot.theme.json`. In the
  other such directories add your own files and domains; do not rewrite the
  shipped ones. `scripts/` and the tests in
  `web/app/tests/.pinned-tests.json` are kernel too.
- `packs/` and the unrelated example backend domains (Cfo, Credit, Songs,
  Pitch, Drive, Shop, …): not part of your app. Leave them, do not delete
  them (`check:all` fails), and do not read them to learn the patterns:
  Identity, Project and the worked example are the reference.
- After a kernel update that retires starter files, run
  `node scripts/prune-retired-kernel-paths.mjs` (`--apply` deletes;
  `docs/kernel-changelog.md`).

## Good to know (moved from AGENTS.md)

- Spaceboy used to be called Repobot: `repobot.*.json`, `.repobot-*` files,
  `repobot-base` and a `repobot` command (the same program as `spaceboy`)
  are the old name for the same product. Do not rename them.
- A signed-in caller always has an application user (`principal.userId`,
  `principal.accountId`); each sign-up gets its own account, and people
  share data by joining one (`docs/authorization.md`, "Shared data").
- Agent files: this file is the source of truth; `CLAUDE.md` imports it;
  `.claude/rules/` is generated from `.cursor/rules/`
  (`npm run sync:agent-rules`); `.claude/settings.json` pre-allows only
  commands that read or check (`docs/agent-files.md`).
