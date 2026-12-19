# Design reference (optional)

Patterns that have worked in finished products of ours. They are a starting
point, not rules: the scripted checks (`docs/design/rubric.md`) and the
safety rules in `AGENTS.md` are the only requirements. Depart from anything
here when the product is better for it.

## Recipes

**Landing page.** A header with the mark and name, three or four links and
one small action. A hero: a short kicker, a headline of a few words that
says what the user gets, one supporting sentence, the one primary action
(for an app, the first step of the main flow) and, beside it, the product
itself: a real screen in a device frame, or the real console. A strip of
three or four numbers from the invented world. How it works in three steps,
each showing the real interface. A block per audience. One block of
substance specific to the category (prices, cities, safety, the API call).
The action again, then the footer. Every nav link has a real page. At 390
the hero stacks: words, action, picture.

**Console home.** A page head (title, one line, at most one primary button),
a strip of three to five numbers with a line of context each, then the work:
the table people came for, or queue, stage and drawer for live operations.

**Console list.** Title, one line, one primary button. One card: toolbar
(search, then filters), the table, a pager with the row range. Ids in mono;
numbers right-aligned and tabular; status as a dot and a word; actions at
the row's right edge. Create and edit in a dialog. Empty: a sentence and the
button that makes the first one.

**Console detail.** Breadcrumb, title, the id in mono, status beside the
title; one primary action, the rest in a menu. The four or five values that
matter, then sections in one column and a timeline for history.

**Phone primary screen.** One job per screen; the primary action full width
in the lower third, saying what happens and, where money is involved, the
amount. Place-based screens: the map takes most of the height and one bottom
sheet carries the state. At 1440 a phone route is a centred column or the
screen in a frame beside a short explanation, never stretched.

**Empty, loading, error.** Empty: what the thing is and the action that
fills it, in the filled state's footprint. Loading: the frame and page head
at once, quiet bars where content will be. Error: what went wrong in plain
words, what to do, a retry. Each renders under `?__state=` in development.

## Type, spacing, colour

- One text face, an optional display face, one mono: three families at most.
- A scale such as 12, 13, 14, 16, 19, 24, 32, 44, 60 px; spacing such as 4,
  8, 12, 16, 24, 32, 48, 64, 96 px. Hierarchy from size and weight.
- Body text at most about 44 em wide.
- Contrast at least 4.5:1 for text, 3:1 for large text and control edges
  (this part is checked: D4).
- Phone targets at least 44 px (24 px is checked: D9); no hover-only controls.
- Status colours carry status.

## Words and data

- Present tense, what exists. No "coming soon", no filler, no internal words
  (simulation, seed, tenant, payload).
- Invented data agrees across screens: one city, names from the brief's
  world, ids in one format, sums that add up. Seed the development database
  from the same world.
- Original name, mark and palette; never an existing company's, a real
  person's name or a real address.

## The console kit

**What you get.** The console look we iterated in our own products, as one
copy in the design system (`@ui/console`, and the `console` shell layout,
which is the starter's default). Each recipe above has its pieces:

- `ConsoleShell`: a rail that folds by tapping the mark (no other control;
  nothing moves), section labels, the organisation in view with a Test tag,
  the account at the foot, a 56 px trail bar, a drawer on phones. A row
  without an icon gets one from its label (`navIconName`; the set is `Icon`,
  16 px line drawings).
- `Page`, `PageHead`, `StatTiles`, `Facts`, `Rows`, `Card`, `Timeline`,
  `Status` (a dot and a word), `Tag`, `Tabs`, `Filters`, `HelpTip`.
- `ListToolbar` (search, filter chips, Reset), `DataTable` (sortable, a
  pager with the row range, labelled blocks under 900 px, or frozen columns
  with `scroll`), `RowActions`, `RowMenu`.
- `FormDialog` (mounted fresh, closes on save), `Field` (the error under the
  field), `FormGroup`, `ChoicePicker`, `SettingRow`, `ConfirmDialog`,
  `Sheet`, and `Once` and `SecretField` for keys.
- `State` (empty: what it is, the one action, the same from an agent, a
  dimmed example; or failed), `Loading`, one full-screen `PageLoader`.
- `CodeBox` and `Samples` (CLI, TypeScript, curl, the choice kept site-wide,
  what came back under it), `PromptCard`, `CallCard`.
- `DocsLayout` and `DocsArticle` (sections fixed on the left, an 860 px
  article from markdown, "On this page"), `SiteHeader`, `SiteFooter`.

**When it helps.** Consoles, dashboards, admin and developer surfaces: you
get working navigation, tables and forms on the first screen and spend the
time on the product. It reads every colour, the font, the radius and the
mode from `repobot.theme.json`, so a chosen direction carries through it.
Every screen is at `/theme/console` (add `?mode=dark`) and in
`exemplars/console/console-kit/`. Use as much or as little as helps; replace
a piece by re-pointing its export in `web/app/src/Theme/console.ts`; build
your own where the product wants something else, or pick another shell
layout. Nothing checks for it. Consumer, landing and brand screens are yours.

**The direction in the console.** With a `direction` in `repobot.theme.json`
(docs/design-system.md, "Direction tokens"), every kit root (the shell,
`ConsoleScope`, `DocsLayout`, `SitePage`, portaled menus and dialogs) carries
`data-direction="console"` and the `--sb-*` tokens, and re-points the theme
variables: the rail is the ground, text the ink, the accent marks the current
row, tabs and focus, the body font is the text and the display font the page
title; framed cards, facts, stat tiles and tables take the outline width,
shadow and radius. `surfaces.console` overrides any direction key, and
`surfaces.console.palette` picks the variant: `"calm"` (default: the ground
tinted toward the surface, 1 px hairlines, hard offsets at most 2 px, corners
at most 16 px) or `"direction"` (as declared). No direction: nothing is added.
`useConsoleSurface()` gives your own console roots the same props.

**Hooks.** Stable names for your CSS (`[data-direction] [data-console="card"]`)
and tests; each piece also takes `className`.

- `ConsoleShell`: `data-console="shell"` (`data-folded` when folded), `rail`, `rail-brand` (the fold button), `nav-item` (`aria-current="page"` when active), `top-bar`; props `className`, `topBarClassName`, `brand` (a logo in place of the mark and wordmark), `topBarLeftSlot`, `topBarRightSlot`.
- `PageHead`: `data-console="page-head"`, `page-title` (the `h1`); `className`.
- `Card`: `data-console="card"`, `data-variant="plain|flush|bare"`; `className`.
- `Facts`: `data-console="facts"`; each fact `data-fact` (its `id`, else the label), its value `data-console="fact-value"`; item `className` goes on the value.
- `StatTiles`: `data-console="stat-tiles"`; each tile `data-console="stat-tile"`, `data-stat` (`id` or label), `data-tone` (tile `tone`), tile `className`; the number `data-console="stat-value"`.
- `Status`: `data-console="status"`, `data-tone="ok|bad|run|info|muted|ink"`; `className`.
- `Timeline`: `data-console="timeline"`; each step `data-console="timeline-step"`, `data-state="done|now|todo|bad"` (`now` also `aria-current="step"`); item `className`.

## Kit and bespoke work

Behaviour that has safety or accessibility built in comes from the kernel:
sign-in (`AuthCard`, `AuthScreen`, `ProtectedRoutes`), the signed-in shell
(`AppShell`), dialogs, menus, selects, tabs, toasts, checkout, uploads, mail,
jobs, AI chat. Everything else, including the landing page and the product's
own elements, is yours to design. Put bespoke views in your view folder
under `web/app/src/View/`, read colours, radii and fonts from the theme, and
wrap a kernel primitive when something must open, close, trap focus or lock
scrolling. Map views, bottom sheets, phone shells and device frames are not
kernel components yet: build them in your view folder.
