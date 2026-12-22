<!-- Generated from repobot.deploy.json by scripts/agents-md.mjs: edit those, not this. -->

# Agent guide

One backend (Postgres, TypeScript in `firebase/functions/`, no Firebase) for web `web/app/`. Declared in `repobot.deploy.json`: nothing.

<!-- AGENT_MAP:v1 -->
## Pack map

Active pack: **blank** (`packs/active.json`), **Spaceboy starter**, base family `app`, client-only. The home
surface at `/` is `web/app/src/View/Blank/` — recipe:
`packs/blank/PACK.md`. When the user asks to change, restyle, or redesign
"the page" or "the app", they mean that view. Do NOT edit
`web/app/src/View/Blank/` unless the blank pack is the active pack.

### View files (`web/app/src/View/Blank/`)

- `web/app/src/View/Blank/BlankPage.styles.css.ts`
- `web/app/src/View/Blank/BlankPage.tsx`

### User-editable surfaces

- Theme: `repobot.theme.json` — brand colors, radius, density, font, mode;
  edit it first for restyles (this pack keeps the kernel defaults)

### Pages

Site pages and app dashboards are declared, not hand-written:
`marketing.pages[]` and `dashboard.destinations[]` in `repobot.project.json`,
then `npm run scaffold:ia`. Section types and variants:
`node scripts/generate-agent-map.mjs --recipes`.
<!-- /AGENT_MAP -->

## Build loop

```bash
spaceboy add table runs --columns "title:text, km:integer" --domain Runs
spaceboy add endpoint runs --path "/api/**"
spaceboy add job remind --every 1d --at 03:00 --domain Runs
npm run check && git add -A && git commit -m "..."
spaceboy push --no-wait --json
spaceboy deploys wait <id> --json  # 0 = live
spaceboy app verify; spaceboy logs
```

GraphQL: `spaceboy api data graphql`.

## Phones

Off: `spaceboy platforms enable ios` (or `android`); `ios/` and `android/` exist.

## Files you own

- `src/Services/<Domain>/`, `src/CloudFunctions/`, `web/app/src/View/<Area>/`; pages: `web/app/src/Config/Router.ts`.
- `src/` is `firebase/functions/src/`. The rest is the starter's: read its card.

## Capabilities: `spaceboy api <card> [section]`

- `data`: `runsDb.insert(runsTable).values({ id: newRowIdForTable(runsTable), ... })` in `src/Services/Runs/`.
- `routing`: `add endpoint`: Express in `src/CloudFunctions/`; `add page`: a web page in `Router.ts`.
- `errors`: `throw new RpcError("NOT_FOUND", "No such run.")`, never `Error`; HTTP: `httpStatusFromRpcStatus`.
- `app-config`: call /api via `authenticatedFetch` (web) or `api.get/post` (phones); never hand-roll HTTP

## Rules

- Services own the database; deny by default. Column change or rename: two pushes (`spaceboy api data migrations`).
- Never hand-build what a kernel provides or put secrets in git or `VITE_` variables.
- Never edit generated code, `<ia:...>` blocks, `.pristine-manifest.json` folders or `packs/`. Spaceboy was Repobot: keep `repobot.*` names.
- Production: `npm run check:all`, `npm test`, `spaceboy deploy --target production`. Stuck: `spaceboy feedback`.
- Browser workspace: write for the app's owner, not for an engineer, never internal mechanics; you have an image generation tool; sign-in methods: propose the card and stop.
