# Look, design and the home page

When the task is about how the app looks. Moved from `AGENTS.md`.

## Theming and restyling

`repobot.theme.json` (repo root) is the project's theme contract: brand accent
colors, corner radius, density, font, and default light/dark mode. The design
system derives all its tokens from it, so **edit that file first** for any
"change the colors / make it feel more X" request — the whole app (and the
`/theme` style-guide page) re-skins from one edit. Escalate only when tokens
can't express the ask: component props/slots next, then eject the component —
copy it into `web/app/src/Theme/overrides/` and re-point its export in
`web/app/src/Theme/ui.ts` (the `@ui` registry every page imports from).
**Never edit `web/design-system/` itself** — it must stay pristine
(`scripts/verify-ds-pristine.mjs` enforces this) so platform design-system
updates can land without clobbering your work. Full recipes:
`docs/design-system.md`.

The chosen design direction reaches every surface the starter owns:
`design:choose` writes its tokens into `repobot.theme.json` `direction`
(ground, surface, ink, accent, accent ink, fonts, outline, shadow, radius;
per-surface overrides in `surfaces.auth|console|checkout|email`), and the
sign-in screens, console kit, checkout pages and emails read them
(`docs/design-system.md`, "Direction tokens"). Sign-in words are
`repobot.project.json` `auth.copy`; `LoginPage` is kernel-owned
(`docs/auth.md`). Do not restyle those surfaces by hand-overriding kernel
pages; set the tokens, then use the documented `data-*` hooks.

The project's logo is a contract too: `repobot.project.json`
`marketing.brand` names the committed marks under `web/app/public/brand/`,
and the kernel renders each on its own surfaces — `logo` (the full wordmark,
transparent background) replaces the text wordmark in every manifest-driven
marketing nav and the blog masthead; `logoMark` (the square mark alone)
covers icon-sized shell surfaces; `icon` is the app icon/favicon; `social`
(the 1200×630 share card) becomes every page's
default `og:image`. Set `logo` and `social` together: without a social card
the SEO kernel falls back to the raw logo, which makes a poor share image.
`BrandMark` handles the sign-in surface and app shell. Keep that wiring;
when you build a custom nav or header by hand, use those exact files (never
a redrawn approximation) and keep the logo a link home. Stamping
`marketing.brand` never breaks kernel tests — they pin their own manifest
fixtures — so never remove brand entries to get a gate green.

The kernel's widget components (`StatCard`, `ChartCard`, `ActivityFeed`,
`DataTable`, `SettingsGroups`, `FiltersToolbar`, `ListDetailLayout`, toasts
via `useToast`) are there when they fit; they are not required. Charts in app
code go through `ChartCard`: **never import recharts directly** (it ships as
a lazy chunk behind `ChartCard`, and raw usage breaks theming).

## Design

When the user asks for a look, a brand, a landing page or a public product,
or asks to change how the app looks, follow the design process in
`docs/design/process.md`. Do it in order, and do not ask the user anything:
decide, record, continue. A small tool built for its owner (a family list,
a staff rota) skips it and uses the kernel shell and components as they
are, unless the user asks for more.

**The bar.** A one-line prompt should end as a product a person would take
for a real one from a company with a designer: complete (every screen the
category needs, a landing page, empty, loading and error states, an original
name and mark), believable (one invented world whose names, prices and ids
agree on every screen), and readable on a phone.

**Layout, type, colour and composition are your call.** Nothing in this
starter sets a house look: no default palette, font or component styling is
expected of you. `docs/design/reference.md` collects patterns that have
worked; it is optional reference, not rules. The exemplars in
`docs/design/exemplars/` show the standard; learn their structure and
restraint, never copy their look, name or palette.

For a console or dashboard there is a ready kit: the shell, tables, forms,
states, code samples and docs layout from our own consoles, themed by
`repobot.theme.json` (`@ui/console`; see it at `/theme/console`). Start
from it, restyle it, or build your own; nothing checks that you use it.

1. **Brief.** Write `design/brief.md` (every screen, the flows, the tone, one
   invented world), then `npm run design:plan`.
2. **Directions.** Draw the directions as self-contained HTML mockups in
   `design/directions/<id>/` (`design/plan.json` suggests how many; more or
   fewer is your call, with a one-line `--reason` at the choice). Then
   `npm run design:shoot -- directions` and
   `npm run design:check -- --stage directions`.
3. **Choice.** A fresh-context reviewer (a subagent or new session given
   only `npm run design:review-pack -- choice`) scores them with prompt (a)
   in `docs/design/review-prompts.md`; then `npm run design:choose`. Tell the
   user the choice in your final message (`design/choice.md`); never ask.
4. **Build to match.** Mock the remaining screens in `design/spec/`, run
   `npm run brand:generate` (one spec: `repobot.theme.json` `brand.kit` plus
   the direction; content-hashed files), build each route to its spec and keep the spec's
   `data-region` names. Wire `?__state=empty|loading|error` in development.
5. **Review.** `npm run design:shoot`, `npm run design:check`, then the
   fresh-context reviewer on each screen `npm run design:review-pack -- --changed`
   packs (prompt (b)); mark things that move on their own (clocks, live lists)
   `data-design-volatile` so a reshoot keeps their review. Fix scripted failures,
   then `must` defects, then `should`; three rounds at most. If anything is
   left, write `design/review/report.md` and say so in your final message.
   `design:shoot` also renders every email the app sends (light, dark, plain
   text) and `design:check` runs E1-E8 on them.

Look at your own screenshots before calling the reviewer. Never edit a
check, a spec or a screenshot to get a pass. The objective checks (overflow,
contrast, placeholder text, missing screens, landing page or states, page
errors, starter branding, a stale review) block a production deploy; the
rest only advise (`docs/design/rubric.md`). Finish by reporting the chosen
direction (`design/choice.md`), the check result and anything left failing.

## Packs and the home page

The home route (`/`) is owned by whichever pack `packs/active.json` names:
`App.tsx` maps the active pack key to its view (see `homePageByPack`). Before
changing "the page" or "the app" the user is looking at, read
`packs/active.json` and `packs/<key>/PACK.md` to find the view that actually
renders — `web/app/src/View/Blank/` is only the home surface when the blank
pack is active.
