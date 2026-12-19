# Moving zpdf, zfreight and Alder onto the console kit

zpdf, zfreight and Alder each carry their own copy of the Z design system in
their `Theme/overrides/Z/` folder (`kit.tsx`, `shell.tsx`, `docs.tsx`,
`markdown.ts`, `z.css`, plus `d6.css` in zpdf and zfreight). The console
kit (`web/design-system/src/console/`, imported as `@ui/console`) is those
copies consolidated, converted to theme tokens, and kept once in the
starter. This note says how each product switches; it changes nothing in
them by itself. Do it after the product takes the kernel update that brings
the kit.

## Where the three copies differed, and what the kit took

| Piece                                    | zpdf                      | zfreight                                 | Alder (`github/main`, 29 Nov)                                                                       | Kit                                                                                                               |
| ---------------------------------------- | ------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Shell                                    | base                      | same as zpdf                             | whole wordmark folds the rail, nested rows (`railNest`), group order (`railOrder`), published brand | Alder's behaviour; groups and nesting come from the kernel nav sections (`title`, `children`), aliases are a prop |
| DataTable                                | stack under 900 px, pager | same                                     | adds `scroll`, `frozen`, `fill`, `density`, `footer`                                                | Alder's, plus `mono`, `quiet` and `actions` columns                                                               |
| Site header                              | D6, Menu button           | D6, focus trap, no hairline until scroll | light Z header                                                                                      | zfreight's behaviour (trap, Escape, scroll lock), drawn light or dark by the theme                                |
| Site footer                              | D6 one row                | D6 one row                               | three columns                                                                                       | one row and one sentence                                                                                          |
| Docs                                     | frame and article         | adds `answers`                           | adds `DocsFrame`/`DocsArticle` for server pages, `find` filter, phone tables                        | Alder's, with the article taking markdown or children                                                             |
| `markdown.ts`                            | identical                 | identical                                | identical                                                                                           | copied as is                                                                                                      |
| Field errors, `FormGroup`, `wide` dialog | yes                       | yes                                      | yes                                                                                                 | kept; the error replaces the hint                                                                                 |
| Tokens                                   | `d6.css` dark             | `d6.css` dark                            | light                                                                                               | `repobot.theme.json` decides; light and dark both                                                                 |

From Timbereye's console the kit took `ListToolbar` (search, filter chips,
Reset), `ChoicePicker`, `Sheet`, `HelpTip`, stat tiles, the row "⋯" menu,
`SecretField` and its 16 px icon grid; from the Spaceboy console the
empty-state shape (status, purpose, one action, the same from an agent, a
dimmed example).

## The switch, per product

1. Take the kernel update that brings the kit (kernel contract v11).
2. Theme: move the look from CSS into `repobot.theme.json`. zpdf and
   zfreight: the D6 palette (`d6.css` `:root` values) into `palette`,
   `fontFamily: "plex-mono"`, `radius: "sharp"`, `mode: "dark"`,
   `brand.primary` = the product accent. Alder: `brand.primary` ink,
   `fontFamily: "inter"`, light (its theme already says most of this).
3. Shell: in `Theme/ui.ts` drop the `AppShell` re-export from
   `overrides/Z/shell` and set `shell.variant: "console"`. Feed the rail
   from `shellNavSections.tsx`: each `zProduct.rail` group becomes a section
   with a `title`; `railLabels` become item labels; `railNest` becomes item
   `children`; `railAliases` move to the shell's `aliases` (render
   `ConsoleShell` from `AppLayout.tsx` to pass them, with `support`).
   Pages that published the organisation call `usePublishOrganisation`
   instead of `usePublishRailOrganisation`.
4. Pages: replace `from "../../Theme/overrides/Z/kit"` with
   `from "@ui/console"` (28 files in zpdf, 29 in zfreight, 95 in Alder). The
   names are the same (`Button`, `DataTable`, `Pager`, `RowActions`,
   `FormDialog`, `Field`, `FormGroup`, `State`, `Loading`, `Facts`, `Rows`,
   `Card`, `PageHead`, `Status`, `Tag`, `Tabs`, `Filters`, `Timeline`,
   `CodeBox`, `Samples`, `PromptCard`, `CallCard`, `Once`, `Dialog`).
   Differences: `Status` tones gain `info`; `Badge` is not in the kit (use
   `Status`); `Section`, `SiteHeader`, `SiteFooter` and `Brand` take the
   name, mark and links as props instead of reading `zProduct`, so keep a
   ~40-line adapter that passes `zProduct` to them.
5. Raw class names: the pages use `z-` classes directly (109 uses in zpdf,
   195 in zfreight, 314 in Alder; most are `z-mono`, `z-dim`, `z-p`,
   `z-stack`, `z-row`, `z-label`, `z-form`, `z-dialog__actions`). Replace
   them with `consoleClasses.mono` / `.dim` / `.label`, `Text`, `Stack`,
   `Row`, `Form` and `Dialog`'s `actions`. To move in two steps, keep a
   small `z-compat.css` with those few rules first.
6. Docs: keep the product's loader (which pages exist, `public/docs/*.md`,
   the docs home) and render it in `DocsLayout` + `DocsArticle`.
7. Delete the Z copy and run `npm run check:all`; compare `/theme/console`
   and the product's own screens at 1440 and 390 before and after.

## What stays product-specific

- `Theme/overrides/zProduct.tsx` (name, mark, navigation groups, docs
  list, footer links), `zMark.tsx`, `zEmbeds.tsx`, and the accent in
  `zProduct.css`, now one `brand.primary`.
- Each product's own element: zpdf's rendered page on its stage, zfreight's
  agent session and timeline, Alder's yard and trading views.
- Marketing: the home pages (`View/<Product>/home/`), `landing.tsx`, the
  `site` part of `z.css` (hero, strips, numbered rows, about 550 lines), and
  the sign-in frame (`auth.tsx` and its CSS, about 170 lines).
- zpdf and zfreight: Bricolage Grotesque for page titles (D6) is not a theme
  key today; keep it as ~30 lines of product CSS over `consoleClasses`.

## Lines each product would delete (estimate)

| Product  | Deleted     | From                                                                                                                                                                         |
| -------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| zpdf     | about 6,100 | `kit.tsx` (~1,440 of 1,517), `shell.tsx` (~465 of 494), `docs.tsx` (~385 of 496), `markdown.ts` (297), `z.css` (~3,020 of 3,673), `d6.css` (~400 of 469), `DESIGN.md` (~100) |
| zfreight | about 6,200 | `kit.tsx` (~1,490 of 1,573), `shell.tsx` (~465), `docs.tsx` (~420 of 536), `markdown.ts` (297), `z.css` (~3,045 of 3,689), `d6.css` (~390 of 458), `DESIGN.md` (~100)        |
| Alder    | about 6,200 | `kit.tsx` (~1,560 of 1,678), `shell.tsx` (~430 of 527), `docs.tsx` (~480 of 687), `markdown.ts` (297), `z.css` (~3,330 of 3,966), `DESIGN.md` (~95)                          |

The import edits (step 4) and class replacements (step 5) change lines
rather than remove them. A product that keeps `z-compat.css` for a while
deletes about 120 lines fewer until the call sites move.
