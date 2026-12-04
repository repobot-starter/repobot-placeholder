# The design process

How a one-line prompt becomes an attractive, complete product with no human
input. The starter supplies the order of work, the scripts and the checks;
your coding agent does the design, the choice and the reviews. Nothing here
runs a model on the platform, and nothing here sets a look: layout, type,
colour and composition are the agent's call.

Two kinds of check, kept apart:

- **Scripted checks** (`npm run design:check`, no model) measure what can be
  measured. The objective ones **block** a production deploy; the ones that
  encode a design preference only **warn** (table in `docs/design/rubric.md`).
- **Model review** (your own fresh-context reviewer, `docs/design/rubric.md`,
  `docs/design/review-prompts.md`) judges what cannot be measured. It drives
  fixes for a bounded number of rounds and never blocks by score; the scripts
  only require that it was done on the current screenshots (D14).

Everything lives in `design/` at the project root and is committed, except
screenshots.

```
design/
  brief.md                      stage 1
  plan.json                     stage 1 (written by design:plan)
  directions/<a|b|c>/           stage 2
    direction.json              name, one-line idea, tokens, character, layout archetype
    <screen>.html               self-contained mockups (inline CSS and SVG; no network)
    shots/                      written by design:shoot (git-ignored)
  directions/check.json         stage 2 result (design:check --stage directions)
  directions/index.html         the directions side by side (design:shoot directions)
  directions/review-<n>.json    stage 3 reviewer output
  choice.json, choice.md        stage 3 (design:choose)
  notice/                       what the owner is shown (design:choose, design:check)
  spec/                         stage 4: the chosen direction plus every remaining screen
    tokens.json
    <screen-id>.html
  review/<screen-id>.json       stage 5, one per screen
  review/report.md              stage 5, only if failures remain after the last round
  check.json                    last design:check result
  accepted.json                 optional: owner acceptances
.dev/design/                    screenshots, measurements, review packs (git-ignored)
```

## Stage 0: Size the work

`npm run design:plan` reads the front matter of `design/brief.md` and writes
`design/plan.json` with a tier computed from facts the brief states.

| Tier  | When                                                                           | Directions (default) | Mocked per direction                    | Review rounds |
| ----- | ------------------------------------------------------------------------------ | -------------------- | --------------------------------------- | ------------- |
| **S** | at most 3 routes, one surface, kind `tool` or `internal`                       | 1                    | the primary screen                      | 1             |
| **M** | 4 to 8 routes, one surface                                                     | 3                    | landing hero and the primary screen     | up to 3       |
| **L** | 9 or more routes, or two or more surfaces, or kind `consumer` or `marketplace` | 3                    | landing hero and each surface's primary | up to 3       |

Overrides: a look the user gave (`user_direction: "navy and gold"`) means one
direction that follows it; a partial look
(`user_direction: { said: "soft greens", scope: partial }`) keeps the tier's
count and every direction honours it; `options: true` (the user asked for
options) means tier L; an existing `design/choice.json` means a change: new
screens are mocked in `design/spec/` in the chosen direction.

**The number of directions is a default.** Draw more or fewer when the work
calls for it, and record one line of why: `npm run design:choose -- --reason "…"`
writes it into `design/choice.json`.

A small app still gets a brief, an original name and mark, a landing page
(unless `landing: none`, kind `internal` only), all its states and the full
scripted checks. Proportion reduces exploration, never the finish.

## Stage 1: Brief

Write `design/brief.md` before any code: front matter (machine-read), then at
most 60 lines of prose.

```yaml
---
prompt: "build a rideshare app" # the user's line, verbatim
name: Wend # original; not an existing company in the category
kind: consumer # console | consumer | marketplace | tool | docs | internal
surfaces:
    - { id: rider, form: phone, primary: rider-home } # form: phone | console | page
    - { id: dispatch, form: console, primary: console-live }
landing: required # required | none (internal only)
screens: # every route a serious product in this category has
    - { id: landing, name: Front page, route: /, surface: site, widths: [390, 1440] }
    - { id: rider-home, route: /ride, surface: rider, states: [empty, loading, error] }
    - { id: trip, route: "/trips/:id", url: /trips/WN-4821, surface: rider }
flows: # each is a list of screen ids, start to finish
    - { id: book-a-ride, steps: [rider-home, trip] }
user_direction: null # or what the user said about the look
---
```

Per screen: `widths` defaults to `[390, 1440]`; `states` lists the data
states it renders under `?__state=`; `url` gives a real address for a route
with parameters; `auth: signed-out` shoots a product screen without signing
in (screens on the `site` surface are signed out by default); `recipe:` names
a recipe for tier S screens that need no mockup.

Prose sections, in this order: **Audience**, **What this category must
have**, **Tone**, **Invented world** (one set of facts every screen draws on),
**Done means**.

**Gate (`design:plan`):** front matter parses; `name` is not a starter
default; every flow step and surface primary is a listed screen; `landing` is
`required` unless kind is `internal`, and then a screen sits at `/`; the
category minimum of screens besides the landing page (console 6, consumer 5
per surface, marketplace 7, docs 4, tool 2, internal 2). The script prints
what is missing; fix the brief and re-run.

## Stage 2: Directions

Each direction is `design/directions/<id>/direction.json` plus real HTML
mockups of the screens `plan.json` lists under `mock`.

```json
{
    "id": "a",
    "name": "Daybreak",
    "idea": "Warm paper, ultramarine route, one coral pin, a heavy grotesque.",
    "character": "consumer",
    "archetype": "split-hero",
    "tokens": {
        "ground": "#f6f1e7",
        "ink": "#14152a",
        "accent": "#2a39f5",
        "signal": "#ff5a3c",
        "display": "Bricolage Grotesque",
        "text": "Inter",
        "mono": "JetBrains Mono",
        "radius": 16,
        "density": "comfortable"
    }
}
```

Optional token names `surface`, `muted`, `hairline` reach the theme palette;
`radii` and `scale` (font sizes) tell the advisory token check what the
direction uses. For the starter's own surfaces (sign-in, console, checkout,
email) a direction may also say `accentInk` (text on the accent), `outline`
(px), `outlineColor`, `shadow` (`"none"`, `"soft"`, `"hard"`, with
`shadowX`/`shadowY`/`shadowColor`), `radiusSm`, `radiusLg` and
`radiusControl` (px; 999 for pills); adopt writes them, with `display` and
`text`, into `repobot.theme.json` `direction` (docs/design-system.md,
"Direction tokens").

Mockups: one file per screen, self-contained, drawn at the real viewport,
with real invented content. Mark each major block `data-region="<name>"` and
the primary action `data-primary`; region names are what the build is later
compared against. Mark maps and illustrations `data-art`.

```
npm run design:shoot -- directions
npm run design:check -- --stage directions
```

**Blocking:** every direction has every planned screen (DX1), the mockups
pass D2, D4, D5 and D9, and no direction is the starter's default look or an
exemplar's (DX3: it must differ on at least three of ground lightness, accent
hue, display type, character, archetype). **Advisory:** D10 on the mockups,
and distinctness between directions (DX2, the same three-of-five test).
Revise a failing direction at most twice, then drop it.

## Stage 3: Choice (the user is informed, never asked)

Have a fresh-context reviewer score the directions with prompt (a) in
`docs/design/review-prompts.md`, twice, in opposite orders
(`npm run design:review-pack -- choice` assembles what it gets). Save the
outputs as `design/directions/review-1.json` and `review-2.json`; if they
rank a different direction first, a third pass becomes `review-3.json`. Then
`npm run design:choose` resolves them (rules in the prompts file), writes
`design/choice.json` and `design/choice.md`, adopts the choice (stage 4,
step 1) and writes the owner notice into `design/notice/`.

One direction: no review; `"by": "single"`.

A direction a reviewer ranked first but that failed the directions check is
never chosen and never hidden: `design/choice.json` `ineligible_top` names
it with the failing check, `rule` says how the choice was really made (it
says "both passes agree" only when both passes ranked the chosen direction
first), and `why` is quoted only from a pass that argued for the chosen
direction.

The owner may switch later (`npm run design:choose -- --pick <name>`); a
choice the owner made is never overridden by a later review (`--auto`
returns to the reviewed one). Tell the user what was chosen in your final
message (`design/choice.md` has it in plain words).

## Stage 4: Build to match

1. `npm run design:adopt` (run by `design:choose`) copies the chosen
   direction into `design/spec/`, writes `design/spec/tokens.json`, and
   stamps `repobot.theme.json` from the tokens.
2. Mock every remaining screen in `design/spec/<screen-id>.html` in the
   chosen direction. A mockup drawn for one width only says so with
   `<meta name="design-widths" content="390">` (adopted mockups take their
   widths from `plan.json`); the other width is then reviewed against the
   brief, never against a stretched copy.
3. `npm run brand:generate` makes the whole brand set from one spec
   (`repobot.theme.json` `brand.kit`: your SVG mark, or the lettermark, set
   in the direction's display font) with content-hashed file names, and
   stamps `marketing.brand` and `email.mark`; then `npm run codegen:emails`.
   The sign-in card, console, checkout and emails pick the direction up from
   the theme; set `auth.copy` for the sign-in words. Do not hand-override
   kernel pages.
4. Build each route to match its spec. Keep the spec's `data-region` names on
   the built blocks. Wire `?__state=empty|loading|error` in development for
   every screen that declares states. A `<nav>` or `<aside>` the spec draws
   (a landing header, a phone tab bar) stays a `<nav>`: give it
   `data-shell-exempt="<why>"` so the shell check (D13) knows it is not a
   second app shell. Mockups under `design/` are never checked for this.

## Stage 5: Review

One round:

1. `npm run design:shoot`: every screen at each width plus each declared
   state, on the running dev stack (signed in as the local dev user where the
   screen is signed in), into `.dev/design/shots/`; the spec mockups into
   `.dev/design/spec-shots/`. `--only id,id` re-shoots changed screens. Each
   shot waits until the screen is ready (below).
   Every email the app can send is rendered there too (`email-*`, light and
   dark, plus the plain-text part; `--only emails`); look at them, and
   `npm run design:review-pack -- emails` gives a reviewer prompt (e).
   The starter's own surfaces (sign-in, code entry, console kit, checkout)
   are shot into `.dev/design/shots/surfaces/` (`--only surfaces`); look at
   them too. `--fold` also writes `<name>.fold.png`, the first screenful.
2. `npm run design:check` writes `design/check.json`.
3. `npm run design:review-pack -- --changed` packs every screen whose review
   is missing or stale, and only those (round and `previous.json` follow the
   screen's last review). The fresh-context reviewer with prompt (b) writes
   `design/review/<screen-id>.json` for each.
4. Fix scripted failures, then `must` defects, then `should` while rounds remain.

**Ready, and what counts as changed.** A shot is taken when the network has
been quiet for half a second (event streams and websockets do not count),
fonts have loaded, no loading state shows (`aria-busy="true"`,
`data-design-loading`, a skeleton; the kit's loaders carry these), no element
says `data-design-ready="false"`, `window.__designReady` (a promise or a list
of them) has settled, and any MapLibre, Mapbox or Leaflet map has drawn. A
screen that is not ready after 20 seconds is shot anyway and named in a
warning (`--ready-cap-ms` changes the cap). A review stays current while the
screen's stable hash holds: the screenshot with its volatile regions painted
over. Maps are volatile on their own; mark anything else that moves by
itself (a clock, a live list, a countdown) `data-design-volatile`. A change
anywhere else makes that screen, and only that screen, need a new review.
Map markers that announce themselves as buttons (MapLibre's do) are tap
targets for D9: make them 24 px or more, or drop the role when they are not
meant to be tapped.

Three rounds at most (tier S: scripted checks until green, one review round).
If failures remain, write `design/review/report.md` (screen, width, failing
checks, review total, the three worst defects, screenshot path) and say so in
your final message.

**What blocks.** `check:all` runs `design:check --gate`: it reads
`design/check.json` and never opens a browser. For a production deploy
(`--target production`, or `REPOBOT_DEPLOY_TARGET=prod`) it fails on a
blocking failure, a missing result, or a result older than the tree; for
development it prints the same problems and passes. The owner may accept one
failing check (`design/accepted.json`:
`[{ "check": "D11", "route": "rider-trip", "at": "2026-12-01" }]`). A tree
with no `design/brief.md` is not checked.

## By product kind

Starting points, not rules:

| Kind          | Usually mocked per direction                 | Watch for                                                        |
| ------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `console`     | landing hero; the main list or live view     | the rail, the signed-in person in view, one primary per page     |
| `consumer`    | landing hero; the primary phone screen       | thumb reach at 390; phone routes at 1440 are not stretched       |
| `marketplace` | browse; listing detail; the seller's table   | both sides of the market have a complete flow                    |
| `tool`        | the tool working, with real input and output | the tool is the landing page's picture                           |
| `docs`        | docs home; one article                       | the sidebar stays put while the article scrolls; a short measure |
| `internal`    | the primary screen                           | landing may be `none`; sign-in is the first screen               |

A product with two surfaces is one direction across both: same accent, name
and mark; each surface takes its own character.
